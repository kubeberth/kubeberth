package k8s

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/google/go-containerregistry/pkg/name"
	"github.com/kubeberth/kubeberth/cmd/kubeberth/version"
	"github.com/kubeberth/kubeberth/internal/provider"
	"github.com/kubeberth/kubeberth/internal/store"
	appsv1 "k8s.io/api/apps/v1"
	autoscalingv2 "k8s.io/api/autoscaling/v2"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	policyv1 "k8s.io/api/policy/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/client-go/dynamic"
	"sigs.k8s.io/yaml"
)

// CapturedRelease holds the immutable, de-noised YAML snapshot of a Dev Space ready for promotion.
type CapturedRelease struct {
	ManifestYAML string
	Images       []string
	Resources    []string
	HasMigration bool
}

// ReleaseDiffItem describes a single Kubernetes resource change between the live target Space and an incoming Release.
type ReleaseDiffItem struct {
	Resource   string `json:"resource"` // e.g. Deployment/order-web
	Kind       string `json:"kind"`
	Name       string `json:"name"`
	Action     string `json:"action"` // create | update | retain | unchanged
	Summary    string `json:"summary"`
	BeforeYAML string `json:"beforeYaml,omitempty"`
	AfterYAML  string `json:"afterYaml,omitempty"`
}

// CaptureImmutableRelease captures ConfigMaps, Services, Deployments, StatefulSets, pre-upgrade Jobs,
// and Gateway API HTTPRoutes/TCPRoutes from a Space into a clean, immutable multi-document YAML artifact.
func (m *Manager) CaptureImmutableRelease(ctx context.Context, c *store.Cluster, namespace string) (*CapturedRelease, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return nil, err
	}

	var docs []string
	var resources []string
	imageSet := map[string]struct{}{}
	referencedPVCs := map[string]struct{}{}
	hasMigration := false

	// Only pin pullable references supplied by the runtime. Local image IDs are not manifest digests.
	imageDigests := resolveRunningImageDigests(ctx, cc, namespace)

	// 0. Non-default ServiceAccounts (captured first so workloads referencing serviceAccountName start cleanly in Test/Prod)
	if sas, err := cc.Clientset.CoreV1().ServiceAccounts(namespace).List(ctx, metav1.ListOptions{}); err == nil {
		sort.Slice(sas.Items, func(i, j int) bool { return sas.Items[i].Name < sas.Items[j].Name })
		for _, sa := range sas.Items {
			if sa.Name == "default" || strings.HasPrefix(sa.Name, "kubeberth-") {
				continue
			}
			clean := sa.DeepCopy()
			clean.TypeMeta = metav1.TypeMeta{APIVersion: "v1", Kind: "ServiceAccount"}
			stripMeta(&clean.ObjectMeta)
			clean.Secrets = nil
			if b, err := yaml.Marshal(clean); err == nil {
				docs = append(docs, strings.TrimSpace(string(b)))
				resources = append(resources, "ServiceAccount/"+sa.Name)
			}
		}
	}

	// 1. ConfigMaps (excluding system kube-root-ca.crt)
	cms, err := cc.Clientset.CoreV1().ConfigMaps(namespace).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, fmt.Errorf("list configmaps in %s: %w", namespace, err)
	}
	sort.Slice(cms.Items, func(i, j int) bool { return cms.Items[i].Name < cms.Items[j].Name })
	for _, cm := range cms.Items {
		if cm.Name == "kube-root-ca.crt" || strings.HasPrefix(cm.Name, "kube-") {
			continue
		}
		clean := cm.DeepCopy()
		clean.TypeMeta = metav1.TypeMeta{APIVersion: "v1", Kind: "ConfigMap"}
		stripMeta(&clean.ObjectMeta)
		if b, err := yaml.Marshal(clean); err == nil {
			docs = append(docs, strings.TrimSpace(string(b)))
			resources = append(resources, "ConfigMap/"+cm.Name)
		}
	}

	// 2. Services (excluding KubeBerth emergency NodePort wrapper services if unwanted, keep app services)
	svcs, err := cc.Clientset.CoreV1().Services(namespace).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, fmt.Errorf("list services in %s: %w", namespace, err)
	}
	sort.Slice(svcs.Items, func(i, j int) bool { return svcs.Items[i].Name < svcs.Items[j].Name })
	for _, s := range svcs.Items {
		clean := s.DeepCopy()
		clean.TypeMeta = metav1.TypeMeta{APIVersion: "v1", Kind: "Service"}
		stripMeta(&clean.ObjectMeta)
		clean.Spec.ClusterIP = ""
		clean.Spec.ClusterIPs = nil
		clean.Spec.ExternalIPs = nil
		clean.Status = corev1.ServiceStatus{}
		if b, err := yaml.Marshal(clean); err == nil {
			docs = append(docs, strings.TrimSpace(string(b)))
			resources = append(resources, "Service/"+s.Name)
		}
	}

	// 3. Pre-upgrade migration Jobs (explicitly annotated with kubeberth.io/hook: pre-upgrade)
	jobs, err := cc.Clientset.BatchV1().Jobs(namespace).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, fmt.Errorf("list jobs in %s: %w", namespace, err)
	}
	sort.Slice(jobs.Items, func(i, j int) bool { return jobs.Items[i].Name < jobs.Items[j].Name })
	for _, j := range jobs.Items {
		hook := ""
		if j.Annotations != nil {
			hook = strings.TrimSpace(j.Annotations["kubeberth.io/hook"])
			if hook == "" {
				hook = strings.TrimSpace(j.Annotations["helm.sh/hook"])
			}
		}
		if !strings.Contains(hook, "pre-upgrade") && !strings.Contains(hook, "pre-install") {
			continue
		}
		hasMigration = true
		clean := j.DeepCopy()
		clean.TypeMeta = metav1.TypeMeta{APIVersion: "batch/v1", Kind: "Job"}
		stripMeta(&clean.ObjectMeta)
		clean.Spec.Selector = nil
		if clean.Spec.Template.Labels != nil {
			delete(clean.Spec.Template.Labels, "controller-uid")
			delete(clean.Spec.Template.Labels, "batch.kubernetes.io/controller-uid")
			delete(clean.Spec.Template.Labels, "job-name")
			delete(clean.Spec.Template.Labels, "batch.kubernetes.io/job-name")
		}
		clean.Status = batchv1.JobStatus{}
		pinPodSpecImageDigests(&clean.Spec.Template.Spec, imageDigests)
		collectPodSpecImages(&clean.Spec.Template.Spec, imageSet)
		collectPodSpecPVCs(&clean.Spec.Template.Spec, referencedPVCs)
		if b, err := yaml.Marshal(clean); err == nil {
			docs = append(docs, strings.TrimSpace(string(b)))
			resources = append(resources, "Job/"+j.Name)
		}
	}

	// 4. Deployments
	deps, err := cc.Clientset.AppsV1().Deployments(namespace).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, fmt.Errorf("list deployments in %s: %w", namespace, err)
	}
	sort.Slice(deps.Items, func(i, j int) bool { return deps.Items[i].Name < deps.Items[j].Name })
	for _, d := range deps.Items {
		clean := d.DeepCopy()
		clean.TypeMeta = metav1.TypeMeta{APIVersion: "apps/v1", Kind: "Deployment"}
		stripMeta(&clean.ObjectMeta)
		clean.Status = appsv1.DeploymentStatus{}
		pinPodSpecImageDigests(&clean.Spec.Template.Spec, imageDigests)
		collectPodSpecImages(&clean.Spec.Template.Spec, imageSet)
		collectPodSpecPVCs(&clean.Spec.Template.Spec, referencedPVCs)
		if hasMigrationInitContainer(&clean.Spec.Template.Spec) {
			hasMigration = true
		}
		if b, err := yaml.Marshal(clean); err == nil {
			docs = append(docs, strings.TrimSpace(string(b)))
			resources = append(resources, "Deployment/"+d.Name)
		}
	}

	// 5. StatefulSets
	sts, err := cc.Clientset.AppsV1().StatefulSets(namespace).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, fmt.Errorf("list statefulsets in %s: %w", namespace, err)
	}
	sort.Slice(sts.Items, func(i, j int) bool { return sts.Items[i].Name < sts.Items[j].Name })
	for _, s := range sts.Items {
		clean := s.DeepCopy()
		clean.TypeMeta = metav1.TypeMeta{APIVersion: "apps/v1", Kind: "StatefulSet"}
		stripMeta(&clean.ObjectMeta)
		clean.Status = appsv1.StatefulSetStatus{}
		pinPodSpecImageDigests(&clean.Spec.Template.Spec, imageDigests)
		collectPodSpecImages(&clean.Spec.Template.Spec, imageSet)
		collectPodSpecPVCs(&clean.Spec.Template.Spec, referencedPVCs)
		if hasMigrationInitContainer(&clean.Spec.Template.Spec) {
			hasMigration = true
		}
		if b, err := yaml.Marshal(clean); err == nil {
			docs = append(docs, strings.TrimSpace(string(b)))
			resources = append(resources, "StatefulSet/"+s.Name)
		}
	}

	// 5b. Referenced PersistentVolumeClaims (stripped of cluster-bound volumeName/annotations so
	// exported Helm Charts and target-environment promotions install cleanly into new namespaces).
	if len(referencedPVCs) > 0 {
		pvcList, err := cc.Clientset.CoreV1().PersistentVolumeClaims(namespace).List(ctx, metav1.ListOptions{})
		if err != nil {
			return nil, fmt.Errorf("list pvcs in %s: %w", namespace, err)
		}
		sort.Slice(pvcList.Items, func(i, j int) bool { return pvcList.Items[i].Name < pvcList.Items[j].Name })
		for _, pvc := range pvcList.Items {
			if _, used := referencedPVCs[pvc.Name]; !used {
				continue
			}
			clean := cleanPVCForRelease(&pvc)
			if b, err := yaml.Marshal(clean); err == nil {
				docs = append(docs, strings.TrimSpace(string(b)))
				resources = append(resources, "PersistentVolumeClaim/"+pvc.Name)
			}
		}
	}

	// 5c. CronJobs (scheduled batch workloads)
	if cjs, err := cc.Clientset.BatchV1().CronJobs(namespace).List(ctx, metav1.ListOptions{}); err == nil {
		sort.Slice(cjs.Items, func(i, j int) bool { return cjs.Items[i].Name < cjs.Items[j].Name })
		for _, cj := range cjs.Items {
			clean := cj.DeepCopy()
			clean.TypeMeta = metav1.TypeMeta{APIVersion: "batch/v1", Kind: "CronJob"}
			stripMeta(&clean.ObjectMeta)
			clean.Status = batchv1.CronJobStatus{}
			pinPodSpecImageDigests(&clean.Spec.JobTemplate.Spec.Template.Spec, imageDigests)
			collectPodSpecImages(&clean.Spec.JobTemplate.Spec.Template.Spec, imageSet)
			if b, err := yaml.Marshal(clean); err == nil {
				docs = append(docs, strings.TrimSpace(string(b)))
				resources = append(resources, "CronJob/"+cj.Name)
			}
		}
	}

	// 5d. HorizontalPodAutoscalers (autoscaling/v2)
	if hpas, err := cc.Clientset.AutoscalingV2().HorizontalPodAutoscalers(namespace).List(ctx, metav1.ListOptions{}); err == nil {
		sort.Slice(hpas.Items, func(i, j int) bool { return hpas.Items[i].Name < hpas.Items[j].Name })
		for _, h := range hpas.Items {
			clean := h.DeepCopy()
			clean.TypeMeta = metav1.TypeMeta{APIVersion: "autoscaling/v2", Kind: "HorizontalPodAutoscaler"}
			stripMeta(&clean.ObjectMeta)
			clean.Status = autoscalingv2.HorizontalPodAutoscalerStatus{}
			if b, err := yaml.Marshal(clean); err == nil {
				docs = append(docs, strings.TrimSpace(string(b)))
				resources = append(resources, "HorizontalPodAutoscaler/"+h.Name)
			}
		}
	}

	// 5e. PodDisruptionBudgets (policy/v1)
	if pdbs, err := cc.Clientset.PolicyV1().PodDisruptionBudgets(namespace).List(ctx, metav1.ListOptions{}); err == nil {
		sort.Slice(pdbs.Items, func(i, j int) bool { return pdbs.Items[i].Name < pdbs.Items[j].Name })
		for _, p := range pdbs.Items {
			clean := p.DeepCopy()
			clean.TypeMeta = metav1.TypeMeta{APIVersion: "policy/v1", Kind: "PodDisruptionBudget"}
			stripMeta(&clean.ObjectMeta)
			clean.Status = policyv1.PodDisruptionBudgetStatus{}
			if b, err := yaml.Marshal(clean); err == nil {
				docs = append(docs, strings.TrimSpace(string(b)))
				resources = append(resources, "PodDisruptionBudget/"+p.Name)
			}
		}
	}

	// 5f. Ingresses (networking.k8s.io/v1)
	if ings, err := cc.Clientset.NetworkingV1().Ingresses(namespace).List(ctx, metav1.ListOptions{}); err == nil {
		sort.Slice(ings.Items, func(i, j int) bool { return ings.Items[i].Name < ings.Items[j].Name })
		for _, ig := range ings.Items {
			clean := ig.DeepCopy()
			clean.TypeMeta = metav1.TypeMeta{APIVersion: "networking.k8s.io/v1", Kind: "Ingress"}
			stripMeta(&clean.ObjectMeta)
			clean.Status = networkingv1.IngressStatus{}
			if b, err := yaml.Marshal(clean); err == nil {
				docs = append(docs, strings.TrimSpace(string(b)))
				resources = append(resources, "Ingress/"+ig.Name)
			}
		}
	}

	// 5g. NetworkPolicies (networking.k8s.io/v1)
	if nps, err := cc.Clientset.NetworkingV1().NetworkPolicies(namespace).List(ctx, metav1.ListOptions{}); err == nil {
		sort.Slice(nps.Items, func(i, j int) bool { return nps.Items[i].Name < nps.Items[j].Name })
		for _, np := range nps.Items {
			clean := np.DeepCopy()
			clean.TypeMeta = metav1.TypeMeta{APIVersion: "networking.k8s.io/v1", Kind: "NetworkPolicy"}
			stripMeta(&clean.ObjectMeta)
			if b, err := yaml.Marshal(clean); err == nil {
				docs = append(docs, strings.TrimSpace(string(b)))
				resources = append(resources, "NetworkPolicy/"+np.Name)
			}
		}
	}

	// 6. Gateway API HTTPRoutes (best-effort; skipped if Gateway API CRDs not installed).
	// Temporary Yellow-tier / TTL preview routes are intentionally excluded from Release artifacts!
	// Environment-local TCPRoutes bind cluster-unique TCP listener ports and are also excluded.
	if dyn, err := dynamic.NewForConfig(cc.RestConfig); err == nil {
		if httpList, err := dyn.Resource(provider.GVRHTTPRoute).Namespace(namespace).List(ctx, metav1.ListOptions{}); err == nil {
			for _, item := range httpList.Items {
				if isTemporaryPreviewRoute(&item) {
					continue
				}
				clean := cleanUnstructuredRoute(item.DeepCopy())
				if b, err := yaml.Marshal(clean.Object); err == nil {
					docs = append(docs, strings.TrimSpace(string(b)))
					resources = append(resources, "HTTPRoute/"+item.GetName())
				}
			}
		}
	}

	images := make([]string, 0, len(imageSet))
	for img := range imageSet {
		images = append(images, img)
	}
	sort.Strings(images)

	return &CapturedRelease{
		ManifestYAML: strings.Join(docs, "\n---\n"),
		Images:       images,
		Resources:    resources,
		HasMigration: hasMigration,
	}, nil
}

// ApplyReleaseOverlay transforms an immutable AppRelease manifest for a target Space (Test or Prod)
// by applying replicas, CPU/Memory limits, Gateway hostname, Registry prefix, and Vault Secret remapping.
func ApplyReleaseOverlay(manifestYAML string, overlay store.EnvOverlay, targetNamespace string) (string, error) {
	parts := splitYAMLDocs(manifestYAML)
	outDocs := make([]string, 0, len(parts))

	for _, raw := range parts {
		var hdr struct {
			APIVersion string `json:"apiVersion"`
			Kind       string `json:"kind"`
		}
		if err := yaml.Unmarshal([]byte(raw), &hdr); err != nil || hdr.Kind == "" {
			continue
		}

		switch hdr.Kind {
		case "Deployment":
			var obj appsv1.Deployment
			if err := yaml.Unmarshal([]byte(raw), &obj); err != nil {
				return "", fmt.Errorf("parse Deployment: %w", err)
			}
			obj.Namespace = targetNamespace
			if overlay.Replicas > 0 {
				r := int32(overlay.Replicas)
				obj.Spec.Replicas = &r
			}
			applyPodSpecOverlay(&obj.Spec.Template.Spec, overlay)
			b, err := yaml.Marshal(&obj)
			if err != nil {
				return "", err
			}
			outDocs = append(outDocs, strings.TrimSpace(string(b)))

		case "StatefulSet":
			var obj appsv1.StatefulSet
			if err := yaml.Unmarshal([]byte(raw), &obj); err != nil {
				return "", fmt.Errorf("parse StatefulSet: %w", err)
			}
			obj.Namespace = targetNamespace
			if overlay.Replicas > 0 {
				r := int32(overlay.Replicas)
				obj.Spec.Replicas = &r
			}
			applyPodSpecOverlay(&obj.Spec.Template.Spec, overlay)
			b, err := yaml.Marshal(&obj)
			if err != nil {
				return "", err
			}
			outDocs = append(outDocs, strings.TrimSpace(string(b)))

		case "Job":
			var obj batchv1.Job
			if err := yaml.Unmarshal([]byte(raw), &obj); err != nil {
				return "", fmt.Errorf("parse Job: %w", err)
			}
			obj.Namespace = targetNamespace
			applyPodSpecOverlay(&obj.Spec.Template.Spec, overlay)
			b, err := yaml.Marshal(&obj)
			if err != nil {
				return "", err
			}
			outDocs = append(outDocs, strings.TrimSpace(string(b)))

		case "Service":
			var obj corev1.Service
			if err := yaml.Unmarshal([]byte(raw), &obj); err != nil {
				return "", fmt.Errorf("parse Service: %w", err)
			}
			obj.Namespace = targetNamespace
			obj.Spec.ClusterIP = ""
			obj.Spec.ClusterIPs = nil
			b, err := yaml.Marshal(&obj)
			if err != nil {
				return "", err
			}
			outDocs = append(outDocs, strings.TrimSpace(string(b)))

		case "ConfigMap":
			var obj corev1.ConfigMap
			if err := yaml.Unmarshal([]byte(raw), &obj); err != nil {
				return "", fmt.Errorf("parse ConfigMap: %w", err)
			}
			obj.Namespace = targetNamespace
			b, err := yaml.Marshal(&obj)
			if err != nil {
				return "", err
			}
			outDocs = append(outDocs, strings.TrimSpace(string(b)))

		case "PersistentVolumeClaim":
			var obj corev1.PersistentVolumeClaim
			if err := yaml.Unmarshal([]byte(raw), &obj); err != nil {
				return "", fmt.Errorf("parse PersistentVolumeClaim: %w", err)
			}
			obj.Namespace = targetNamespace
			obj.Spec.VolumeName = ""
			b, err := yaml.Marshal(&obj)
			if err != nil {
				return "", err
			}
			outDocs = append(outDocs, strings.TrimSpace(string(b)))

		case "CronJob":
			var obj batchv1.CronJob
			if err := yaml.Unmarshal([]byte(raw), &obj); err != nil {
				return "", fmt.Errorf("parse CronJob: %w", err)
			}
			obj.Namespace = targetNamespace
			applyPodSpecOverlay(&obj.Spec.JobTemplate.Spec.Template.Spec, overlay)
			b, err := yaml.Marshal(&obj)
			if err != nil {
				return "", err
			}
			outDocs = append(outDocs, strings.TrimSpace(string(b)))

		case "HTTPRoute", "TCPRoute":
			var u unstructured.Unstructured
			if err := yaml.Unmarshal([]byte(raw), &u.Object); err != nil {
				return "", fmt.Errorf("parse %s: %w", hdr.Kind, err)
			}
			u.SetNamespace(targetNamespace)
			if hdr.Kind == "HTTPRoute" && strings.TrimSpace(overlay.GatewayHost) != "" {
				_ = unstructured.SetNestedStringSlice(u.Object, []string{strings.TrimSpace(overlay.GatewayHost)}, "spec", "hostnames")
			}
			b, err := yaml.Marshal(u.Object)
			if err != nil {
				return "", err
			}
			outDocs = append(outDocs, strings.TrimSpace(string(b)))

		default:
			var u unstructured.Unstructured
			if err := yaml.Unmarshal([]byte(raw), &u.Object); err == nil && u.Object != nil {
				u.SetNamespace(targetNamespace)
				if b, err := yaml.Marshal(u.Object); err == nil {
					outDocs = append(outDocs, strings.TrimSpace(string(b)))
				}
			}
		}
	}

	return strings.Join(outDocs, "\n---\n"), nil
}

// DiffReleaseAgainstSpace compares rendered incoming release manifests against the live state of targetNS.
func (m *Manager) DiffReleaseAgainstSpace(ctx context.Context, c *store.Cluster, targetNS, renderedYAML string) ([]ReleaseDiffItem, error) {
	liveCap, err := m.CaptureImmutableRelease(ctx, c, targetNS)
	if err != nil {
		return nil, err
	}
	return diffReleaseYAML(targetNS, liveCap.ManifestYAML, renderedYAML), nil
}

func diffReleaseYAML(targetNS, liveYAML, renderedYAML string) []ReleaseDiffItem {
	liveDocs := map[string]string{}
	for _, doc := range splitYAMLDocs(liveYAML) {
		k, name := extractKindName(doc)
		if k != "" && name != "" {
			liveDocs[k+"/"+name] = doc
		}
	}

	var diffs []ReleaseDiffItem
	seenIncoming := map[string]bool{}
	for _, doc := range splitYAMLDocs(renderedYAML) {
		k, name := extractKindName(doc)
		if k == "" || name == "" {
			continue
		}
		key := k + "/" + name
		seenIncoming[key] = true
		prev, exists := liveDocs[key]
		if k == "Job" {
			diffs = append(diffs, ReleaseDiffItem{
				Resource:  key,
				Kind:      k,
				Name:      name,
				Action:    "create",
				Summary:   "Migration Job will run as a new timestamped Job in " + targetNS,
				AfterYAML: doc,
			})
			continue
		}
		if !exists {
			diffs = append(diffs, ReleaseDiffItem{
				Resource:  key,
				Kind:      k,
				Name:      name,
				Action:    "create",
				Summary:   "New resource will be created in " + targetNS,
				AfterYAML: doc,
			})
			continue
		}
		// DeployReleaseToSpace never updates an existing PVC; it preserves the existing claim and volume data.
		if k == "PersistentVolumeClaim" {
			diffs = append(diffs, ReleaseDiffItem{
				Resource:   key,
				Kind:       k,
				Name:       name,
				Action:     "retain",
				Summary:    "Existing PVC will be retained unchanged (volume data preserved)",
				BeforeYAML: prev,
				AfterYAML:  doc,
			})
			continue
		}
		if normalizeYAMLCompare(prev) == normalizeYAMLCompare(doc) {
			diffs = append(diffs, ReleaseDiffItem{
				Resource:   key,
				Kind:       k,
				Name:       name,
				Action:     "unchanged",
				Summary:    "No spec changes detected",
				BeforeYAML: prev,
				AfterYAML:  doc,
			})
		} else {
			diffs = append(diffs, ReleaseDiffItem{
				Resource:   key,
				Kind:       k,
				Name:       name,
				Action:     "update",
				Summary:    summarizeYAMLChange(prev, doc),
				BeforeYAML: prev,
				AfterYAML:  doc,
			})
		}
	}
	var extraKeys []string
	for key := range liveDocs {
		if !seenIncoming[key] {
			extraKeys = append(extraKeys, key)
		}
	}
	sort.Strings(extraKeys)
	for _, key := range extraKeys {
		k, name := extractKindName(liveDocs[key])
		diffs = append(diffs, ReleaseDiffItem{
			Resource:   key,
			Kind:       k,
			Name:       name,
			Action:     "retain",
			Summary:    "Exists in " + targetNS + " and is not in this release (kept untouched)",
			BeforeYAML: liveDocs[key],
		})
	}
	return diffs
}

// DeployReleaseToSpace applies a rendered AppRelease to targetNS:
// 1. Runs any pre-upgrade migration Jobs first and waits for completion.
// 2. Upserts ConfigMaps, Services, Deployments, StatefulSets, HTTPRoutes, and TCPRoutes.
func (m *Manager) DeployReleaseToSpace(ctx context.Context, c *store.Cluster, targetNS, renderedYAML string) (int, []string, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return 0, nil, err
	}
	dyn, err := dynamic.NewForConfig(cc.RestConfig)
	if err != nil {
		return 0, nil, err
	}

	var preSAs []string
	var preJobs []string
	var mainDocs []string
	for _, raw := range splitYAMLDocs(renderedYAML) {
		k, _ := extractKindName(raw)
		switch k {
		case "ServiceAccount":
			preSAs = append(preSAs, raw)
		case "Job":
			preJobs = append(preJobs, raw)
		default:
			if k != "" {
				mainDocs = append(mainDocs, raw)
			}
		}
	}

	applied := 0
	var appliedRes []string

	// Phase 0: Ensure non-default ServiceAccounts exist before any Job or Workload starts
	for _, raw := range preSAs {
		var sa corev1.ServiceAccount
		if err := yaml.Unmarshal([]byte(raw), &sa); err != nil {
			return applied, appliedRes, fmt.Errorf("parse ServiceAccount: %w", err)
		}
		if sa.Name == "" || sa.Name == "default" {
			continue
		}
		sa.Namespace = targetNS
		if prev, err := cc.Clientset.CoreV1().ServiceAccounts(targetNS).Get(ctx, sa.Name, metav1.GetOptions{}); apierrors.IsNotFound(err) {
			if _, err := cc.Clientset.CoreV1().ServiceAccounts(targetNS).Create(ctx, &sa, metav1.CreateOptions{}); err != nil {
				return applied, appliedRes, err
			}
		} else if err == nil {
			sa.ResourceVersion = prev.ResourceVersion
			if len(sa.Secrets) == 0 {
				sa.Secrets = prev.Secrets
			}
			if _, err := cc.Clientset.CoreV1().ServiceAccounts(targetNS).Update(ctx, &sa, metav1.UpdateOptions{}); err != nil {
				return applied, appliedRes, err
			}
		} else {
			return applied, appliedRes, err
		}
		applied++
		appliedRes = append(appliedRes, "ServiceAccount/"+sa.Name)
	}

	// Phase 1: Execute pre-upgrade migration Jobs sequentially before rolling workloads
	for _, raw := range preJobs {
		var job batchv1.Job
		if err := yaml.Unmarshal([]byte(raw), &job); err != nil {
			return applied, appliedRes, fmt.Errorf("parse migration Job: %w", err)
		}
		job.Namespace = targetNS
		baseName := job.Name
		job.Name = fmt.Sprintf("%s-%d", SanitizeName(baseName), time.Now().Unix()%100000)
		job.ResourceVersion = ""
		job.UID = ""
		job.Spec.Selector = nil
		if _, err := cc.Clientset.BatchV1().Jobs(targetNS).Create(ctx, &job, metav1.CreateOptions{}); err != nil {
			return applied, appliedRes, fmt.Errorf("create migration Job %s: %w", job.Name, err)
		}
		if err := waitJobComplete(ctx, cc, targetNS, job.Name, 90*time.Second); err != nil {
			return applied, appliedRes, fmt.Errorf("migration Job %s failed: %w", job.Name, err)
		}
		applied++
		appliedRes = append(appliedRes, "Job/"+job.Name)
	}

	// Phase 2: Apply ConfigMaps -> Services -> Workloads -> Gateway Routes
	for _, raw := range mainDocs {
		k, name := extractKindName(raw)
		switch k {
		case "ConfigMap":
			var obj corev1.ConfigMap
			if err := yaml.Unmarshal([]byte(raw), &obj); err != nil {
				return applied, appliedRes, err
			}
			obj.Namespace = targetNS
			if prev, err := cc.Clientset.CoreV1().ConfigMaps(targetNS).Get(ctx, obj.Name, metav1.GetOptions{}); apierrors.IsNotFound(err) {
				if _, err := cc.Clientset.CoreV1().ConfigMaps(targetNS).Create(ctx, &obj, metav1.CreateOptions{}); err != nil {
					return applied, appliedRes, err
				}
			} else if err == nil {
				obj.ResourceVersion = prev.ResourceVersion
				if _, err := cc.Clientset.CoreV1().ConfigMaps(targetNS).Update(ctx, &obj, metav1.UpdateOptions{}); err != nil {
					return applied, appliedRes, err
				}
			} else {
				return applied, appliedRes, err
			}
			applied++
			appliedRes = append(appliedRes, "ConfigMap/"+name)

		case "Service":
			var obj corev1.Service
			if err := yaml.Unmarshal([]byte(raw), &obj); err != nil {
				return applied, appliedRes, err
			}
			obj.Namespace = targetNS
			if prev, err := cc.Clientset.CoreV1().Services(targetNS).Get(ctx, obj.Name, metav1.GetOptions{}); apierrors.IsNotFound(err) {
				if _, err := cc.Clientset.CoreV1().Services(targetNS).Create(ctx, &obj, metav1.CreateOptions{}); err != nil {
					return applied, appliedRes, err
				}
			} else if err == nil {
				obj.ResourceVersion = prev.ResourceVersion
				obj.Spec.ClusterIP = prev.Spec.ClusterIP
				obj.Spec.ClusterIPs = prev.Spec.ClusterIPs
				if _, err := cc.Clientset.CoreV1().Services(targetNS).Update(ctx, &obj, metav1.UpdateOptions{}); err != nil {
					return applied, appliedRes, err
				}
			} else {
				return applied, appliedRes, err
			}
			applied++
			appliedRes = append(appliedRes, "Service/"+name)

		case "PersistentVolumeClaim":
			var obj corev1.PersistentVolumeClaim
			if err := yaml.Unmarshal([]byte(raw), &obj); err != nil {
				return applied, appliedRes, err
			}
			obj.Namespace = targetNS
			obj.Spec.VolumeName = ""
			if _, err := cc.Clientset.CoreV1().PersistentVolumeClaims(targetNS).Get(ctx, obj.Name, metav1.GetOptions{}); apierrors.IsNotFound(err) {
				if _, err := cc.Clientset.CoreV1().PersistentVolumeClaims(targetNS).Create(ctx, &obj, metav1.CreateOptions{}); err != nil {
					return applied, appliedRes, err
				}
				applied++
				appliedRes = append(appliedRes, "PersistentVolumeClaim/"+name)
			}

		case "Deployment":
			var obj appsv1.Deployment
			if err := yaml.Unmarshal([]byte(raw), &obj); err != nil {
				return applied, appliedRes, err
			}
			obj.Namespace = targetNS
			if prev, err := cc.Clientset.AppsV1().Deployments(targetNS).Get(ctx, obj.Name, metav1.GetOptions{}); apierrors.IsNotFound(err) {
				if _, err := cc.Clientset.AppsV1().Deployments(targetNS).Create(ctx, &obj, metav1.CreateOptions{}); err != nil {
					return applied, appliedRes, err
				}
			} else if err == nil {
				obj.ResourceVersion = prev.ResourceVersion
				if _, err := cc.Clientset.AppsV1().Deployments(targetNS).Update(ctx, &obj, metav1.UpdateOptions{}); err != nil {
					return applied, appliedRes, err
				}
			} else {
				return applied, appliedRes, err
			}
			applied++
			appliedRes = append(appliedRes, "Deployment/"+name)

		case "StatefulSet":
			var obj appsv1.StatefulSet
			if err := yaml.Unmarshal([]byte(raw), &obj); err != nil {
				return applied, appliedRes, err
			}
			obj.Namespace = targetNS
			if prev, err := cc.Clientset.AppsV1().StatefulSets(targetNS).Get(ctx, obj.Name, metav1.GetOptions{}); apierrors.IsNotFound(err) {
				if _, err := cc.Clientset.AppsV1().StatefulSets(targetNS).Create(ctx, &obj, metav1.CreateOptions{}); err != nil {
					return applied, appliedRes, err
				}
			} else if err == nil {
				obj.ResourceVersion = prev.ResourceVersion
				if _, err := cc.Clientset.AppsV1().StatefulSets(targetNS).Update(ctx, &obj, metav1.UpdateOptions{}); err != nil {
					return applied, appliedRes, err
				}
			} else {
				return applied, appliedRes, err
			}
			applied++
			appliedRes = append(appliedRes, "StatefulSet/"+name)

		case "CronJob":
			var obj batchv1.CronJob
			if err := yaml.Unmarshal([]byte(raw), &obj); err != nil {
				return applied, appliedRes, err
			}
			obj.Namespace = targetNS
			if prev, err := cc.Clientset.BatchV1().CronJobs(targetNS).Get(ctx, obj.Name, metav1.GetOptions{}); apierrors.IsNotFound(err) {
				if _, err := cc.Clientset.BatchV1().CronJobs(targetNS).Create(ctx, &obj, metav1.CreateOptions{}); err != nil {
					return applied, appliedRes, err
				}
			} else if err == nil {
				obj.ResourceVersion = prev.ResourceVersion
				if _, err := cc.Clientset.BatchV1().CronJobs(targetNS).Update(ctx, &obj, metav1.UpdateOptions{}); err != nil {
					return applied, appliedRes, err
				}
			} else {
				return applied, appliedRes, err
			}
			applied++
			appliedRes = append(appliedRes, "CronJob/"+name)

		case "HorizontalPodAutoscaler":
			var obj autoscalingv2.HorizontalPodAutoscaler
			if err := yaml.Unmarshal([]byte(raw), &obj); err != nil {
				return applied, appliedRes, err
			}
			obj.Namespace = targetNS
			if prev, err := cc.Clientset.AutoscalingV2().HorizontalPodAutoscalers(targetNS).Get(ctx, obj.Name, metav1.GetOptions{}); apierrors.IsNotFound(err) {
				if _, err := cc.Clientset.AutoscalingV2().HorizontalPodAutoscalers(targetNS).Create(ctx, &obj, metav1.CreateOptions{}); err != nil {
					return applied, appliedRes, err
				}
			} else if err == nil {
				obj.ResourceVersion = prev.ResourceVersion
				if _, err := cc.Clientset.AutoscalingV2().HorizontalPodAutoscalers(targetNS).Update(ctx, &obj, metav1.UpdateOptions{}); err != nil {
					return applied, appliedRes, err
				}
			} else {
				return applied, appliedRes, err
			}
			applied++
			appliedRes = append(appliedRes, "HorizontalPodAutoscaler/"+name)

		case "PodDisruptionBudget":
			var obj policyv1.PodDisruptionBudget
			if err := yaml.Unmarshal([]byte(raw), &obj); err != nil {
				return applied, appliedRes, err
			}
			obj.Namespace = targetNS
			if prev, err := cc.Clientset.PolicyV1().PodDisruptionBudgets(targetNS).Get(ctx, obj.Name, metav1.GetOptions{}); apierrors.IsNotFound(err) {
				if _, err := cc.Clientset.PolicyV1().PodDisruptionBudgets(targetNS).Create(ctx, &obj, metav1.CreateOptions{}); err != nil {
					return applied, appliedRes, err
				}
			} else if err == nil {
				obj.ResourceVersion = prev.ResourceVersion
				if _, err := cc.Clientset.PolicyV1().PodDisruptionBudgets(targetNS).Update(ctx, &obj, metav1.UpdateOptions{}); err != nil {
					return applied, appliedRes, err
				}
			} else {
				return applied, appliedRes, err
			}
			applied++
			appliedRes = append(appliedRes, "PodDisruptionBudget/"+name)

		case "Ingress":
			var obj networkingv1.Ingress
			if err := yaml.Unmarshal([]byte(raw), &obj); err != nil {
				return applied, appliedRes, err
			}
			obj.Namespace = targetNS
			if prev, err := cc.Clientset.NetworkingV1().Ingresses(targetNS).Get(ctx, obj.Name, metav1.GetOptions{}); apierrors.IsNotFound(err) {
				if _, err := cc.Clientset.NetworkingV1().Ingresses(targetNS).Create(ctx, &obj, metav1.CreateOptions{}); err != nil {
					return applied, appliedRes, err
				}
			} else if err == nil {
				obj.ResourceVersion = prev.ResourceVersion
				if _, err := cc.Clientset.NetworkingV1().Ingresses(targetNS).Update(ctx, &obj, metav1.UpdateOptions{}); err != nil {
					return applied, appliedRes, err
				}
			} else {
				return applied, appliedRes, err
			}
			applied++
			appliedRes = append(appliedRes, "Ingress/"+name)

		case "NetworkPolicy":
			var obj networkingv1.NetworkPolicy
			if err := yaml.Unmarshal([]byte(raw), &obj); err != nil {
				return applied, appliedRes, err
			}
			obj.Namespace = targetNS
			if prev, err := cc.Clientset.NetworkingV1().NetworkPolicies(targetNS).Get(ctx, obj.Name, metav1.GetOptions{}); apierrors.IsNotFound(err) {
				if _, err := cc.Clientset.NetworkingV1().NetworkPolicies(targetNS).Create(ctx, &obj, metav1.CreateOptions{}); err != nil {
					return applied, appliedRes, err
				}
			} else if err == nil {
				obj.ResourceVersion = prev.ResourceVersion
				if _, err := cc.Clientset.NetworkingV1().NetworkPolicies(targetNS).Update(ctx, &obj, metav1.UpdateOptions{}); err != nil {
					return applied, appliedRes, err
				}
			} else {
				return applied, appliedRes, err
			}
			applied++
			appliedRes = append(appliedRes, "NetworkPolicy/"+name)

		case "HTTPRoute":
			var u unstructured.Unstructured
			if err := yaml.Unmarshal([]byte(raw), &u.Object); err != nil {
				return applied, appliedRes, err
			}
			u.SetNamespace(targetNS)
			if prev, err := dyn.Resource(provider.GVRHTTPRoute).Namespace(targetNS).Get(ctx, u.GetName(), metav1.GetOptions{}); apierrors.IsNotFound(err) {
				if _, err := dyn.Resource(provider.GVRHTTPRoute).Namespace(targetNS).Create(ctx, &u, metav1.CreateOptions{}); err != nil {
					return applied, appliedRes, err
				}
			} else if err == nil {
				u.SetResourceVersion(prev.GetResourceVersion())
				if _, err := dyn.Resource(provider.GVRHTTPRoute).Namespace(targetNS).Update(ctx, &u, metav1.UpdateOptions{}); err != nil {
					return applied, appliedRes, err
				}
			} else {
				return applied, appliedRes, err
			}
			applied++
			appliedRes = append(appliedRes, "HTTPRoute/"+name)

		case "TCPRoute":
			var u unstructured.Unstructured
			if err := yaml.Unmarshal([]byte(raw), &u.Object); err != nil {
				return applied, appliedRes, err
			}
			u.SetNamespace(targetNS)
			if prev, err := dyn.Resource(provider.GVRTCPRoute).Namespace(targetNS).Get(ctx, u.GetName(), metav1.GetOptions{}); apierrors.IsNotFound(err) {
				if _, err := dyn.Resource(provider.GVRTCPRoute).Namespace(targetNS).Create(ctx, &u, metav1.CreateOptions{}); err != nil {
					return applied, appliedRes, err
				}
			} else if err == nil {
				u.SetResourceVersion(prev.GetResourceVersion())
				if _, err := dyn.Resource(provider.GVRTCPRoute).Namespace(targetNS).Update(ctx, &u, metav1.UpdateOptions{}); err != nil {
					return applied, appliedRes, err
				}
			} else {
				return applied, appliedRes, err
			}
			applied++
			appliedRes = append(appliedRes, "TCPRoute/"+name)
		}
	}

	return applied, appliedRes, nil
}

// ExportReleaseAsHelmChart packages any immutable AppRelease (with optional ProdOverlay applied)
// into a standard Helm v3 `.tgz` chart archive (`Chart.yaml`, `values.yaml`, `templates/*.yaml`, `NOTES.txt`).
func ExportReleaseAsHelmChart(trackName, relVersion, description, renderedYAML string, images []string) ([]byte, error) {
	chartName := SanitizeName(trackName)
	if chartName == "" {
		chartName = "kubeberth-app"
	}
	semVer := strings.TrimPrefix(strings.TrimSpace(relVersion), "v")
	if semVer == "" {
		semVer = "0.1.0"
	}
	if strings.Count(semVer, ".") == 0 {
		semVer += ".0.0"
	} else if strings.Count(semVer, ".") == 1 {
		semVer += ".0"
	}
	if description == "" {
		description = fmt.Sprintf("Standard Helm v3 Chart exported from KubeBerth Release %s (%s)", trackName, relVersion)
	}

	var buf bytes.Buffer
	gzw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gzw)

	addFile := func(relPath, content string) error {
		data := []byte(content)
		hdr := &tar.Header{
			Name:    chartName + "/" + relPath,
			Mode:    0644,
			Size:    int64(len(data)),
			ModTime: time.Now().UTC(),
		}
		if err := tw.WriteHeader(hdr); err != nil {
			return err
		}
		_, err := tw.Write(data)
		return err
	}

	chartYAML := fmt.Sprintf(`apiVersion: v2
name: %s
description: %q
type: application
version: %s
appVersion: %q
annotations:
  kubeberth.io/exported-from: %q
  kubeberth.io/release-version: %q
`, chartName, description, semVer, relVersion, trackName, relVersion)
	if err := addFile("Chart.yaml", chartYAML); err != nil {
		return nil, err
	}

	var imgLines []string
	for _, im := range images {
		imgLines = append(imgLines, fmt.Sprintf("  - %q", im))
	}
	if len(imgLines) == 0 {
		imgLines = append(imgLines, "  []")
	}
	valuesYAML := fmt.Sprintf(`# Default values generated by KubeBerth %s Release Engine
# You can install this chart on any standard Kubernetes cluster via:
#   helm upgrade --install %s ./%s-%s.tgz -n <target-namespace> --create-namespace
global:
  releaseVersion: %q
  managedBy: kubeberth
images:
%s
`, version.Version, chartName, chartName, semVer, relVersion, strings.Join(imgLines, "\n"))
	if err := addFile("values.yaml", valuesYAML); err != nil {
		return nil, err
	}

	docs := splitYAMLDocs(renderedYAML)
	for idx, doc := range docs {
		k, name := extractKindName(doc)
		if k == "" || name == "" {
			continue
		}
		// Remove hardcoded namespace so standard `helm install -n <ns>` targets the user's chosen namespace cleanly!
		cleaned := stripNamespaceForHelm(doc)
		fileName := fmt.Sprintf("templates/%02d-%s-%s.yaml", idx+1, strings.ToLower(k), SanitizeName(name))
		if err := addFile(fileName, cleaned+"\n"); err != nil {
			return nil, err
		}
	}

	notes := fmt.Sprintf(`KubeBerth Release %s (%s) installed successfully!
Namespace: {{ .Release.Namespace }}
Release:   {{ .Release.Name }}

Verify workloads:
  kubectl get deploy,sts,svc,httproute -n {{ .Release.Namespace }}
`, trackName, relVersion)
	if err := addFile("templates/NOTES.txt", notes); err != nil {
		return nil, err
	}

	if err := tw.Close(); err != nil {
		return nil, err
	}
	if err := gzw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// --- Internal helpers ---

// ExtractImagesFromYAML parses rendered Kubernetes manifests and returns sorted unique container images.
func ExtractImagesFromYAML(rendered string) []string {
	imageSet := map[string]struct{}{}
	for _, doc := range splitYAMLDocs(rendered) {
		k, _ := extractKindName(doc)
		switch k {
		case "Deployment":
			var d appsv1.Deployment
			if yaml.Unmarshal([]byte(doc), &d) == nil {
				collectPodSpecImages(&d.Spec.Template.Spec, imageSet)
			}
		case "StatefulSet":
			var s appsv1.StatefulSet
			if yaml.Unmarshal([]byte(doc), &s) == nil {
				collectPodSpecImages(&s.Spec.Template.Spec, imageSet)
			}
		case "Job":
			var j batchv1.Job
			if yaml.Unmarshal([]byte(doc), &j) == nil {
				collectPodSpecImages(&j.Spec.Template.Spec, imageSet)
			}
		}
	}
	images := make([]string, 0, len(imageSet))
	for img := range imageSet {
		images = append(images, img)
	}
	sort.Strings(images)
	return images
}

func collectPodSpecImages(ps *corev1.PodSpec, out map[string]struct{}) {
	for _, c := range ps.InitContainers {
		if strings.TrimSpace(c.Image) != "" {
			out[strings.TrimSpace(c.Image)] = struct{}{}
		}
	}
	for _, c := range ps.Containers {
		if strings.TrimSpace(c.Image) != "" {
			out[strings.TrimSpace(c.Image)] = struct{}{}
		}
	}
}

func hasMigrationInitContainer(ps *corev1.PodSpec) bool {
	for _, c := range ps.InitContainers {
		low := strings.ToLower(c.Name)
		if strings.Contains(low, "migrat") || strings.Contains(low, "schema") || strings.Contains(low, "init-db") {
			return true
		}
	}
	return false
}

func cleanUnstructuredRoute(u *unstructured.Unstructured) *unstructured.Unstructured {
	delete(u.Object, "status")
	u.SetUID("")
	u.SetResourceVersion("")
	u.SetGeneration(0)
	u.SetCreationTimestamp(metav1.Time{})
	u.SetManagedFields(nil)
	anns := u.GetAnnotations()
	if anns != nil {
		delete(anns, "kubectl.kubernetes.io/last-applied-configuration")
		u.SetAnnotations(anns)
	}
	return u
}

func applyPodSpecOverlay(ps *corev1.PodSpec, overlay store.EnvOverlay) {
	remapContainer := func(c *corev1.Container) {
		if strings.TrimSpace(overlay.RegistryPrefix) != "" && strings.TrimSpace(c.Image) != "" {
			c.Image = rewriteImageRegistry(c.Image, overlay.RegistryPrefix)
		}
		if overlay.CPULimit != "" || overlay.MemoryLimit != "" {
			if c.Resources.Limits == nil {
				c.Resources.Limits = corev1.ResourceList{}
			}
			if overlay.CPULimit != "" {
				if q, err := resource.ParseQuantity(overlay.CPULimit); err == nil {
					c.Resources.Limits[corev1.ResourceCPU] = q
					if c.Resources.Requests != nil {
						if reqQ, ok := c.Resources.Requests[corev1.ResourceCPU]; ok && reqQ.Cmp(q) > 0 {
							c.Resources.Requests[corev1.ResourceCPU] = q
						}
					}
				}
			}
			if overlay.MemoryLimit != "" {
				if q, err := resource.ParseQuantity(overlay.MemoryLimit); err == nil {
					c.Resources.Limits[corev1.ResourceMemory] = q
					if c.Resources.Requests != nil {
						if reqQ, ok := c.Resources.Requests[corev1.ResourceMemory]; ok && reqQ.Cmp(q) > 0 {
							c.Resources.Requests[corev1.ResourceMemory] = q
						}
					}
				}
			}
		}
		if len(overlay.VaultSecretMap) > 0 {
			for i := range c.Env {
				if c.Env[i].ValueFrom != nil && c.Env[i].ValueFrom.SecretKeyRef != nil {
					if mapped, ok := overlay.VaultSecretMap[c.Env[i].ValueFrom.SecretKeyRef.Name]; ok && mapped != "" {
						c.Env[i].ValueFrom.SecretKeyRef.Name = mapped
					}
				}
			}
			for i := range c.EnvFrom {
				if c.EnvFrom[i].SecretRef != nil {
					if mapped, ok := overlay.VaultSecretMap[c.EnvFrom[i].SecretRef.Name]; ok && mapped != "" {
						c.EnvFrom[i].SecretRef.Name = mapped
					}
				}
			}
		}
	}

	for i := range ps.InitContainers {
		remapContainer(&ps.InitContainers[i])
	}
	for i := range ps.Containers {
		remapContainer(&ps.Containers[i])
	}
	if len(overlay.VaultSecretMap) > 0 {
		for i := range ps.Volumes {
			if ps.Volumes[i].Secret != nil {
				if mapped, ok := overlay.VaultSecretMap[ps.Volumes[i].Secret.SecretName]; ok && mapped != "" {
					ps.Volumes[i].Secret.SecretName = mapped
				}
			}
		}
	}
}

func rewriteImageRegistry(image, prefix string) string {
	prefix = strings.TrimRight(strings.TrimSpace(prefix), "/")
	if prefix == "" {
		return image
	}
	parts := strings.Split(image, "/")
	if len(parts) > 1 && (strings.Contains(parts[0], ".") || strings.Contains(parts[0], ":") || parts[0] == "localhost") {
		return prefix + "/" + strings.Join(parts[1:], "/")
	}
	return prefix + "/" + image
}

func splitYAMLDocs(raw string) []string {
	raw = strings.ReplaceAll(raw, "\r\n", "\n")
	parts := strings.Split(raw, "\n---\n")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		p = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(p), "---"))
		if p != "" {
			out = append(out, p)
		}
	}
	return out
}

func extractKindName(doc string) (string, string) {
	var hdr struct {
		Kind     string `json:"kind"`
		Metadata struct {
			Name string `json:"name"`
		} `json:"metadata"`
	}
	if err := yaml.Unmarshal([]byte(doc), &hdr); err != nil {
		return "", ""
	}
	return hdr.Kind, hdr.Metadata.Name
}

func stripNamespaceForHelm(doc string) string {
	var obj map[string]any
	if err := yaml.Unmarshal([]byte(doc), &obj); err != nil || obj == nil {
		return doc
	}
	if meta, ok := obj["metadata"].(map[string]any); ok {
		delete(meta, "namespace")
	}
	b, err := yaml.Marshal(obj)
	if err != nil {
		return doc
	}
	return strings.TrimSpace(string(b))
}

// releasedImageReference accepts only an explicit, repository-qualified pull
// reference. CRI also reports local image/config IDs in ImageID, even when
// the same image was originally loaded as a tag in an offline cluster.
func releasedImageReference(specImage, imageID string) string {
	if specImage == "" || strings.Contains(specImage, "@") {
		return ""
	}
	imageID = strings.TrimPrefix(strings.TrimSpace(imageID), "docker-pullable://")
	repo, d, ok := strings.Cut(imageID, "@sha256:")
	if !ok || repo == "" || len(d) != 64 || strings.Trim(d, "0123456789abcdef") != "" {
		return ""
	}
	src, err := name.ParseReference(specImage)
	if err != nil {
		return ""
	}
	pinned, err := name.NewDigest(imageID)
	if err != nil || pinned.Context().Name() != src.Context().Name() {
		return ""
	}
	return stripImageTag(specImage) + "@sha256:" + d
}

func resolveRunningImageDigests(ctx context.Context, cc *ClusterClient, namespace string) map[string]string {
	pods, err := cc.Clientset.CoreV1().Pods(namespace).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil
	}
	return unambiguousImages(pods.Items)
}

func unambiguousImages(pods []corev1.Pod) map[string]string {
	result := map[string]string{}
	ambiguous := map[string]bool{}
	for i := range pods {
		p := &pods[i]
		if p.DeletionTimestamp != nil || p.Status.Phase != corev1.PodRunning {
			continue
		}
		specs := map[string]string{}
		for _, c := range p.Spec.Containers {
			specs[c.Name] = c.Image
		}
		for _, c := range p.Spec.InitContainers {
			specs[c.Name] = c.Image
		}
		record := func(cs corev1.ContainerStatus) {
			spec := specs[cs.Name]
			if spec == "" || ambiguous[spec] {
				return
			}
			pinned := releasedImageReference(spec, cs.ImageID)
			if previous, ok := result[spec]; pinned == "" || (ok && previous != pinned) {
				ambiguous[spec] = true
				delete(result, spec)
				return
			}
			result[spec] = pinned
		}
		for _, cs := range p.Status.ContainerStatuses {
			record(cs)
		}
		for _, cs := range p.Status.InitContainerStatuses {
			record(cs)
		}
	}
	return result
}

func stripImageTag(image string) string {
	if i := strings.Index(image, "@"); i >= 0 {
		return image[:i]
	}
	lastSlash := strings.LastIndex(image, "/")
	lastColon := strings.LastIndex(image, ":")
	if lastColon > lastSlash {
		return image[:lastColon]
	}
	return image
}

func pinPodSpecImageDigests(ps *corev1.PodSpec, digests map[string]string) {
	if len(digests) == 0 {
		return
	}
	for i := range ps.InitContainers {
		if pinned, ok := digests[ps.InitContainers[i].Image]; ok && pinned != "" {
			ps.InitContainers[i].Image = pinned
		}
	}
	for i := range ps.Containers {
		if pinned, ok := digests[ps.Containers[i].Image]; ok && pinned != "" {
			ps.Containers[i].Image = pinned
		}
	}
}

func collectPodSpecPVCs(ps *corev1.PodSpec, dst map[string]struct{}) {
	for _, v := range ps.Volumes {
		if v.PersistentVolumeClaim != nil && strings.TrimSpace(v.PersistentVolumeClaim.ClaimName) != "" {
			dst[strings.TrimSpace(v.PersistentVolumeClaim.ClaimName)] = struct{}{}
		}
	}
}

func cleanPVCForRelease(pvc *corev1.PersistentVolumeClaim) *corev1.PersistentVolumeClaim {
	clean := pvc.DeepCopy()
	clean.TypeMeta = metav1.TypeMeta{APIVersion: "v1", Kind: "PersistentVolumeClaim"}
	stripMeta(&clean.ObjectMeta)
	if clean.Annotations != nil {
		for k := range clean.Annotations {
			if strings.HasPrefix(k, "pv.kubernetes.io/") ||
				strings.HasPrefix(k, "volume.beta.kubernetes.io/") ||
				strings.HasPrefix(k, "volume.kubernetes.io/") {
				delete(clean.Annotations, k)
			}
		}
		if len(clean.Annotations) == 0 {
			clean.Annotations = nil
		}
	}
	clean.Spec.VolumeName = ""
	clean.Status = corev1.PersistentVolumeClaimStatus{}
	return clean
}

func isTemporaryPreviewRoute(u *unstructured.Unstructured) bool {
	if u == nil {
		return false
	}
	labels := u.GetLabels()
	if strings.EqualFold(labels["kubeberth.io/risk-tier"], "yellow") {
		return true
	}
	if labels["kubeberth.io/lease-ttl"] != "" || labels["kubeberth.io/expires-at"] != "" {
		return true
	}
	ann := u.GetAnnotations()
	if ann["kubeberth.io/expires-at"] != "" || ann["kubeberth.io/lease-ttl"] != "" {
		return true
	}
	return false
}

func normalizeYAMLCompare(doc string) string {
	var obj map[string]any
	if err := yaml.Unmarshal([]byte(doc), &obj); err != nil {
		return strings.TrimSpace(doc)
	}
	b, err := yaml.Marshal(obj)
	if err != nil {
		return strings.TrimSpace(doc)
	}
	return strings.TrimSpace(string(b))
}

func summarizeYAMLChange(before, after string) string {
	var bLines, aLines []string
	bSet := map[string]struct{}{}
	for _, l := range strings.Split(before, "\n") {
		t := strings.TrimSpace(l)
		if t != "" {
			bLines = append(bLines, t)
			bSet[t] = struct{}{}
		}
	}
	added := 0
	for _, l := range strings.Split(after, "\n") {
		t := strings.TrimSpace(l)
		if t != "" {
			aLines = append(aLines, t)
			if _, ok := bSet[t]; !ok {
				added++
			}
		}
	}
	aSet := map[string]struct{}{}
	for _, l := range aLines {
		aSet[l] = struct{}{}
	}
	removed := 0
	for _, l := range bLines {
		if _, ok := aSet[l]; !ok {
			removed++
		}
	}
	return fmt.Sprintf("+%d / -%d lines modified", added, removed)
}

func waitJobComplete(ctx context.Context, cc *ClusterClient, namespace, jobName string, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		job, err := cc.Clientset.BatchV1().Jobs(namespace).Get(ctx, jobName, metav1.GetOptions{})
		if err != nil {
			return err
		}
		if job.Status.Succeeded > 0 {
			return nil
		}
		if job.Status.Failed > 0 {
			return fmt.Errorf("job %s reported %d failed pods", jobName, job.Status.Failed)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(2 * time.Second):
		}
	}
	return fmt.Errorf("timed out waiting for migration job %s after %s", jobName, timeout)
}
