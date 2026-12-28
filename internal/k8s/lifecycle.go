package k8s

import (
	"context"
	"fmt"
	"os"
	"strings"

	"github.com/kubeberth/kubeberth/internal/store"
	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/yaml"
)

// CaptureSpaceSnapshot serializes Deployments, StatefulSets, Services, and ConfigMaps
// in a Space into clean, re-applicable multi-document YAML for 1-click rollback.
func (m *Manager) CaptureSpaceSnapshot(ctx context.Context, c *store.Cluster, namespace string) (string, int, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return "", 0, err
	}
	var docs []string

	if deps, err := cc.Clientset.AppsV1().Deployments(namespace).List(ctx, metav1.ListOptions{}); err != nil {
		return "", 0, fmt.Errorf("cannot capture complete space snapshot: %w", err)
	} else {
		for _, d := range deps.Items {
			clean := d.DeepCopy()
			clean.TypeMeta = metav1.TypeMeta{APIVersion: "apps/v1", Kind: "Deployment"}
			stripMeta(&clean.ObjectMeta)
			clean.Status = appsv1.DeploymentStatus{}
			if b, err := yaml.Marshal(clean); err != nil {
				return "", 0, err
			} else {
				docs = append(docs, string(b))
			}
		}
	}
	if sts, err := cc.Clientset.AppsV1().StatefulSets(namespace).List(ctx, metav1.ListOptions{}); err != nil {
		return "", 0, fmt.Errorf("cannot capture complete space snapshot: %w", err)
	} else {
		for _, s := range sts.Items {
			clean := s.DeepCopy()
			clean.TypeMeta = metav1.TypeMeta{APIVersion: "apps/v1", Kind: "StatefulSet"}
			stripMeta(&clean.ObjectMeta)
			clean.Status = appsv1.StatefulSetStatus{}
			if b, err := yaml.Marshal(clean); err != nil {
				return "", 0, err
			} else {
				docs = append(docs, string(b))
			}
		}
	}
	if svcs, err := cc.Clientset.CoreV1().Services(namespace).List(ctx, metav1.ListOptions{}); err != nil {
		return "", 0, fmt.Errorf("cannot capture complete space snapshot: %w", err)
	} else {
		for _, s := range svcs.Items {
			clean := s.DeepCopy()
			clean.TypeMeta = metav1.TypeMeta{APIVersion: "v1", Kind: "Service"}
			stripMeta(&clean.ObjectMeta)
			clean.Spec.ClusterIP = ""
			clean.Spec.ClusterIPs = nil
			clean.Status = corev1.ServiceStatus{}
			if b, err := yaml.Marshal(clean); err != nil {
				return "", 0, err
			} else {
				docs = append(docs, string(b))
			}
		}
	}
	if cms, err := cc.Clientset.CoreV1().ConfigMaps(namespace).List(ctx, metav1.ListOptions{}); err != nil {
		return "", 0, fmt.Errorf("cannot capture complete space snapshot: %w", err)
	} else {
		for _, cm := range cms.Items {
			if cm.Name == "kube-root-ca.crt" {
				continue
			}
			clean := cm.DeepCopy()
			clean.TypeMeta = metav1.TypeMeta{APIVersion: "v1", Kind: "ConfigMap"}
			stripMeta(&clean.ObjectMeta)
			if b, err := yaml.Marshal(clean); err != nil {
				return "", 0, err
			} else {
				docs = append(docs, string(b))
			}
		}
	}

	return strings.Join(docs, "\n---\n"), len(docs), nil
}

// SnapshotObjects validates every entry before any write and returns only object
// identities. Never put ConfigMap data or the raw snapshot in a preview or audit.
func SnapshotObjects(namespace, manifest string) ([]string, error) {
	var objects []string
	seen := map[string]bool{}
	for _, raw := range strings.Split(manifest, "\n---\n") {
		if strings.TrimSpace(raw) == "" {
			continue
		}
		var header struct {
			Kind     string            `json:"kind"`
			Metadata metav1.ObjectMeta `json:"metadata"`
		}
		if yaml.Unmarshal([]byte(raw), &header) != nil || header.Metadata.Name == "" ||
			(header.Metadata.Namespace != "" && header.Metadata.Namespace != namespace) {
			return nil, fmt.Errorf("invalid object or namespace in snapshot")
		}
		var obj any
		switch header.Kind {
		case "Deployment":
			obj = &appsv1.Deployment{}
		case "StatefulSet":
			obj = &appsv1.StatefulSet{}
		case "ConfigMap":
			obj = &corev1.ConfigMap{}
		case "Service":
			obj = &corev1.Service{}
		default:
			if isIngressObjectKind(header.Kind) {
				return nil, fmt.Errorf("%w: %s", ErrYAMLForbidden, ErrIngressProhibitedMessage)
			}
			return nil, fmt.Errorf("unsupported snapshot resource")
		}
		name := header.Kind + "/" + header.Metadata.Name
		if seen[name] || yaml.Unmarshal([]byte(raw), obj) != nil {
			return nil, fmt.Errorf("invalid or duplicate snapshot object %s", name)
		}
		seen[name] = true
		objects = append(objects, name)
	}
	if len(objects) == 0 {
		return nil, fmt.Errorf("snapshot contains no restorable resources")
	}
	return objects, nil
}

// RollbackSpaceSnapshot re-applies every saved manifest from a snapshot back into the Space.
func (m *Manager) RollbackSpaceSnapshot(ctx context.Context, c *store.Cluster, namespace, manifestYAML string) (int, error) {
	return m.RestoreReviewedSnapshot(ctx, c, namespace, manifestYAML, nil)
}

// RestoreReviewedSnapshot rejects object drift between preview and execution.
func (m *Manager) RestoreReviewedSnapshot(ctx context.Context, c *store.Cluster, namespace, manifestYAML string, versions map[string]string) (int, error) {
	objects, err := SnapshotObjects(namespace, manifestYAML)
	if err != nil {
		return 0, err
	}
	cc, err := m.GetClient(c)
	if err != nil {
		return 0, err
	}
	parts := strings.Split(manifestYAML, "\n---\n")
	applied := 0
	for _, raw := range parts {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		var hdr struct {
			Kind string `json:"kind"`
		}
		if err := yaml.Unmarshal([]byte(raw), &hdr); err != nil || hdr.Kind == "" {
			continue
		}
		switch hdr.Kind {
		case "Deployment":
			var obj appsv1.Deployment
			if err := yaml.Unmarshal([]byte(raw), &obj); err != nil {
				return applied, err
			}
			obj.Namespace = namespace
			if prev, err := cc.Clientset.AppsV1().Deployments(namespace).Get(ctx, obj.Name, metav1.GetOptions{}); apierrors.IsNotFound(err) {
				if versions != nil && versions[objects[applied]] != "" {
					return applied, fmt.Errorf("restore target disappeared, review again")
				}
				if _, err := cc.Clientset.AppsV1().Deployments(namespace).Create(ctx, &obj, metav1.CreateOptions{}); err != nil {
					return applied, err
				}
			} else if err == nil {
				if versions != nil && versions[objects[applied]] != workload(prev).ReviewVersion() {
					return applied, fmt.Errorf("restore target changed, review again")
				}
				obj.ResourceVersion = prev.ResourceVersion
				if _, err := cc.Clientset.AppsV1().Deployments(namespace).Update(ctx, &obj, metav1.UpdateOptions{}); err != nil {
					return applied, err
				}
			} else {
				return applied, err
			}
			applied++
		case "StatefulSet":
			var obj appsv1.StatefulSet
			if err := yaml.Unmarshal([]byte(raw), &obj); err != nil {
				return applied, err
			}
			obj.Namespace = namespace
			if prev, err := cc.Clientset.AppsV1().StatefulSets(namespace).Get(ctx, obj.Name, metav1.GetOptions{}); apierrors.IsNotFound(err) {
				if versions != nil && versions[objects[applied]] != "" {
					return applied, fmt.Errorf("restore target disappeared, review again")
				}
				if _, err := cc.Clientset.AppsV1().StatefulSets(namespace).Create(ctx, &obj, metav1.CreateOptions{}); err != nil {
					return applied, err
				}
			} else if err == nil {
				if versions != nil && versions[objects[applied]] != workload(prev).ReviewVersion() {
					return applied, fmt.Errorf("restore target changed, review again")
				}
				obj.ResourceVersion = prev.ResourceVersion
				if _, err := cc.Clientset.AppsV1().StatefulSets(namespace).Update(ctx, &obj, metav1.UpdateOptions{}); err != nil {
					return applied, err
				}
			} else {
				return applied, err
			}
			applied++
		case "Service":
			var obj corev1.Service
			if err := yaml.Unmarshal([]byte(raw), &obj); err != nil {
				return applied, err
			}
			obj.Namespace = namespace
			if prev, err := cc.Clientset.CoreV1().Services(namespace).Get(ctx, obj.Name, metav1.GetOptions{}); apierrors.IsNotFound(err) {
				if versions != nil && versions[objects[applied]] != "" {
					return applied, fmt.Errorf("restore target disappeared, review again")
				}
				if _, err := cc.Clientset.CoreV1().Services(namespace).Create(ctx, &obj, metav1.CreateOptions{}); err != nil {
					return applied, err
				}
			} else if err == nil {
				if versions != nil && versions[objects[applied]] != prev.ResourceVersion {
					return applied, fmt.Errorf("restore target changed, review again")
				}
				obj.ResourceVersion = prev.ResourceVersion
				obj.Spec.ClusterIP = prev.Spec.ClusterIP
				obj.Spec.ClusterIPs = prev.Spec.ClusterIPs
				if _, err := cc.Clientset.CoreV1().Services(namespace).Update(ctx, &obj, metav1.UpdateOptions{}); err != nil {
					return applied, err
				}
			} else {
				return applied, err
			}
			applied++
		case "ConfigMap":
			var obj corev1.ConfigMap
			if err := yaml.Unmarshal([]byte(raw), &obj); err != nil {
				return applied, err
			}
			obj.Namespace = namespace
			if prev, err := cc.Clientset.CoreV1().ConfigMaps(namespace).Get(ctx, obj.Name, metav1.GetOptions{}); apierrors.IsNotFound(err) {
				if versions != nil && versions[objects[applied]] != "" {
					return applied, fmt.Errorf("restore target disappeared, review again")
				}
				if _, err := cc.Clientset.CoreV1().ConfigMaps(namespace).Create(ctx, &obj, metav1.CreateOptions{}); err != nil {
					return applied, err
				}
			} else if err == nil {
				if versions != nil && versions[objects[applied]] != prev.ResourceVersion {
					return applied, fmt.Errorf("restore target changed, review again")
				}
				obj.ResourceVersion = prev.ResourceVersion
				if _, err := cc.Clientset.CoreV1().ConfigMaps(namespace).Update(ctx, &obj, metav1.UpdateOptions{}); err != nil {
					return applied, err
				}
			} else {
				return applied, err
			}
			applied++
		}
	}
	if applied != len(objects) {
		return applied, fmt.Errorf("not all snapshot resources were applied")
	}
	return applied, nil
}

// SleepSpace scales all Deployments and StatefulSets in a Space to 0 replicas
// and returns the saved replica map so WakeSpace restores them identically.
func (m *Manager) SleepSpace(ctx context.Context, c *store.Cluster, namespace string) (map[string]int32, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return nil, err
	}
	saved := map[string]int32{}
	zero := int32(0)

	if deps, err := cc.Clientset.AppsV1().Deployments(namespace).List(ctx, metav1.ListOptions{}); err == nil {
		for _, d := range deps.Items {
			cur := int32(1)
			if d.Spec.Replicas != nil {
				cur = *d.Spec.Replicas
			}
			if cur > 0 {
				saved["Deployment/"+d.Name] = cur
				d.Spec.Replicas = &zero
				if _, err := cc.Clientset.AppsV1().Deployments(namespace).Update(ctx, &d, metav1.UpdateOptions{}); err != nil {
					return saved, err
				}
			}
		}
	}
	if sts, err := cc.Clientset.AppsV1().StatefulSets(namespace).List(ctx, metav1.ListOptions{}); err == nil {
		for _, s := range sts.Items {
			cur := int32(1)
			if s.Spec.Replicas != nil {
				cur = *s.Spec.Replicas
			}
			if cur > 0 {
				saved["StatefulSet/"+s.Name] = cur
				s.Spec.Replicas = &zero
				if _, err := cc.Clientset.AppsV1().StatefulSets(namespace).Update(ctx, &s, metav1.UpdateOptions{}); err != nil {
					return saved, err
				}
			}
		}
	}
	return saved, nil
}

// WakeSpace restores ONLY previously saved replica counts (> 0) for Deployments and StatefulSets
// so workloads that were intentionally at 0 replicas before SleepSpace are never spuriously started.
func (m *Manager) WakeSpace(ctx context.Context, c *store.Cluster, namespace string, saved map[string]int32) error {
	cc, err := m.GetClient(c)
	if err != nil {
		return err
	}
	if len(saved) == 0 {
		return nil
	}
	if deps, err := cc.Clientset.AppsV1().Deployments(namespace).List(ctx, metav1.ListOptions{}); err == nil {
		for _, d := range deps.Items {
			target, ok := saved["Deployment/"+d.Name]
			if !ok || target <= 0 {
				continue
			}
			d.Spec.Replicas = &target
			_, _ = cc.Clientset.AppsV1().Deployments(namespace).Update(ctx, &d, metav1.UpdateOptions{})
		}
	}
	if sts, err := cc.Clientset.AppsV1().StatefulSets(namespace).List(ctx, metav1.ListOptions{}); err == nil {
		for _, s := range sts.Items {
			target, ok := saved["StatefulSet/"+s.Name]
			if !ok || target <= 0 {
				continue
			}
			s.Spec.Replicas = &target
			_, _ = cc.Clientset.AppsV1().StatefulSets(namespace).Update(ctx, &s, metav1.UpdateOptions{})
		}
	}
	return nil
}

// StartKanikoBuild creates a cluster-native Kaniko batch/v1 Job inside the Space so users/PMs
// can build amd64/arm64 images straight from Git or HTTP tarball without installing local Docker.
func (m *Manager) StartKanikoBuild(ctx context.Context, c *store.Cluster, sp *store.Space, reg *store.RegistryConfig, b *store.BuildRecord, executorImageOverride ...string) error {
	cc, err := m.GetClient(c)
	if err != nil {
		return err
	}
	// Ensure registry push/pull secret exists if registry has auth
	secretName := sp.RegistrySecret
	if reg != nil && reg.Username != "" && reg.Password != "" {
		if sn, err := m.EnsureRegistryPullSecret(ctx, c, sp.Namespace, reg.URL, reg.Username, reg.Password); err == nil {
			secretName = sn
		}
	}

	gitCtx := strings.TrimSpace(b.GitURL)
	isTarball := strings.HasSuffix(gitCtx, ".tar.gz") || strings.HasSuffix(gitCtx, ".tgz") || strings.HasSuffix(gitCtx, ".tar")
	isDir := strings.HasPrefix(gitCtx, "dir://")
	if !isTarball && !strings.HasPrefix(gitCtx, "git://") && !isDir {
		gitCtx = "git://" + strings.TrimPrefix(strings.TrimPrefix(gitCtx, "https://"), "http://")
	}
	if !isTarball && !isDir {
		if ref := strings.TrimSpace(b.GitRef); ref != "" {
			if strings.HasPrefix(ref, "refs/") {
				gitCtx += "#" + ref
			} else {
				gitCtx += "#refs/heads/" + ref
			}
		}
	}
	dockerfile := b.DockerfilePath
	if dockerfile == "" {
		dockerfile = "Dockerfile"
	}

	args := []string{
		"--context=" + gitCtx,
		"--dockerfile=" + dockerfile,
		"--destination=" + b.TargetImage,
		"--cache=false",
	}
	if mirror := strings.TrimSpace(os.Getenv("KUBEBERTH_KANIKO_REGISTRY_MIRROR")); mirror != "none" {
		if mirror == "" {
			mirror = "docker.m.daocloud.io"
		}
		args = append(args, "--registry-mirror="+mirror)
	}
	if b.ContextDir != "" && b.ContextDir != "." {
		args = append(args, "--context-sub-path="+strings.TrimPrefix(b.ContextDir, "/"))
	}
	if reg != nil && reg.Insecure {
		args = append(args, "--insecure", "--skip-tls-verify", "--insecure-pull", "--skip-tls-verify-pull")
	}

	kanikoImg := ""
	if len(executorImageOverride) > 0 {
		kanikoImg = strings.TrimSpace(executorImageOverride[0])
	}
	if kanikoImg == "" {
		kanikoImg = strings.TrimSpace(os.Getenv("KUBEBERTH_KANIKO_IMAGE"))
	}
	if kanikoImg == "" {
		kanikoImg = "m.daocloud.io/gcr.io/kaniko-project/executor:v1.23.2"
	}

	var volumes []corev1.Volume
	var mounts []corev1.VolumeMount
	if secretName != "" {
		volumes = append(volumes, corev1.Volume{
			Name: "docker-config",
			VolumeSource: corev1.VolumeSource{
				Secret: &corev1.SecretVolumeSource{
					SecretName: secretName,
					Items:      []corev1.KeyToPath{{Key: corev1.DockerConfigJsonKey, Path: "config.json"}},
				},
			},
		})
		mounts = append(mounts, corev1.VolumeMount{
			Name:      "docker-config",
			MountPath: "/kaniko/.docker",
		})
	}

	backoff := int32(0)
	ttl := int32(3600)
	job := &batchv1.Job{
		ObjectMeta: metav1.ObjectMeta{
			Name:      b.JobName,
			Namespace: sp.Namespace,
			Labels: map[string]string{
				"kubeberth.io/managed-by": "kubeberth",
				"kubeberth.io/build-id":   b.ID,
			},
		},
		Spec: batchv1.JobSpec{
			BackoffLimit:            &backoff,
			TTLSecondsAfterFinished: &ttl,
			Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{
					Labels: map[string]string{
						"kubeberth.io/build-id": b.ID,
					},
				},
				Spec: corev1.PodSpec{
					RestartPolicy: corev1.RestartPolicyNever,
					Containers: []corev1.Container{
						{
							Name:         "kaniko",
							Image:        kanikoImg,
							Args:         args,
							VolumeMounts: mounts,
							Resources: corev1.ResourceRequirements{
								Requests: corev1.ResourceList{
									corev1.ResourceCPU:    resource.MustParse("250m"),
									corev1.ResourceMemory: resource.MustParse("256Mi"),
								},
								Limits: corev1.ResourceList{
									corev1.ResourceCPU:    resource.MustParse("1"),
									corev1.ResourceMemory: resource.MustParse("1Gi"),
								},
							},
						},
					},
					Volumes: volumes,
				},
			},
		},
	}

	_, err = cc.Clientset.BatchV1().Jobs(sp.Namespace).Create(ctx, job, metav1.CreateOptions{})
	if err != nil {
		return fmt.Errorf("create kaniko build job: %w", err)
	}
	return nil
}

func (m *Manager) SyncBuildStatus(ctx context.Context, c *store.Cluster, b *store.BuildRecord) string {
	cc, err := m.GetClient(c)
	if err != nil {
		return b.Status
	}
	job, err := cc.Clientset.BatchV1().Jobs(b.Namespace).Get(ctx, b.JobName, metav1.GetOptions{})
	if err != nil {
		return b.Status
	}
	if job.Status.Succeeded > 0 {
		return "succeeded"
	}
	if job.Status.Failed > 0 {
		return "failed"
	}
	if job.Status.Active > 0 {
		return "running"
	}
	return b.Status
}

func (m *Manager) GetBuildLogs(ctx context.Context, c *store.Cluster, b *store.BuildRecord) (string, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return "", err
	}
	pods, err := cc.Clientset.CoreV1().Pods(b.Namespace).List(ctx, metav1.ListOptions{
		LabelSelector: "kubeberth.io/build-id=" + b.ID,
	})
	if err != nil || len(pods.Items) == 0 {
		return "(build pod pending or cleaned up)", nil
	}
	return m.GetPodLogs(ctx, c, b.Namespace, pods.Items[0].Name, "kaniko", 500)
}

func stripMeta(m *metav1.ObjectMeta) {
	m.UID = ""
	m.ResourceVersion = ""
	m.Generation = 0
	m.CreationTimestamp = metav1.Time{}
	m.ManagedFields = nil
	if m.Annotations != nil {
		delete(m.Annotations, "kubectl.kubernetes.io/last-applied-configuration")
		delete(m.Annotations, "deployment.kubernetes.io/revision")
	}
}
