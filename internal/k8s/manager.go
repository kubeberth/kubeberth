package k8s

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"reflect"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/kubeberth/kubeberth/internal/provider"
	"github.com/kubeberth/kubeberth/internal/store"
	appsv1 "k8s.io/api/apps/v1"
	autoscalingv2 "k8s.io/api/autoscaling/v2"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	policyv1 "k8s.io/api/policy/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	"sigs.k8s.io/yaml"
)

type ClusterMeta struct {
	APIServerURL        string
	K8sVersion          string
	Arch                string
	DefaultStorageClass string
	DefaultIngressClass string
	HasMetricsServer    bool
}

type ResourceItem struct {
	ClusterID       string            `json:"clusterId"`
	Namespace       string            `json:"namespace"`
	APIGroup        string            `json:"apiGroup"`
	Resource        string            `json:"resource"`
	Kind            string            `json:"kind"`
	Name            string            `json:"name"`
	Status          string            `json:"status"`
	Ready           string            `json:"ready,omitempty"`
	Images          []string          `json:"images,omitempty"`
	Ports           []string          `json:"ports,omitempty"`
	Labels          map[string]string `json:"labels,omitempty"`
	CreatedAt       time.Time         `json:"createdAt"`
	CreatedByUserID string            `json:"createdByUserId,omitempty"`
	CreatedByUser   string            `json:"createdByUser,omitempty"`
	UpdatedByUserID string            `json:"updatedByUserId,omitempty"`
	UpdatedByUser   string            `json:"updatedByUser,omitempty"`
	UpdatedAt       *time.Time        `json:"updatedAt,omitempty"`
}

type ClusterClient struct {
	RestConfig *rest.Config
	Clientset  *kubernetes.Clientset
}

type Manager struct {
	mu      sync.RWMutex
	clients map[string]*ClusterClient
}

func NewManager() *Manager {
	return &Manager{clients: make(map[string]*ClusterClient)}
}

func BuildRestConfig(kubeconfigRaw string) (*rest.Config, error) {
	cfg, err := clientcmd.RESTConfigFromKubeConfig([]byte(kubeconfigRaw))
	if err != nil {
		return nil, fmt.Errorf("parse kubeconfig: %w", err)
	}
	cfg.QPS = 80
	cfg.Burst = 160
	cfg.Timeout = 30 * time.Second
	return cfg, nil
}

func (m *Manager) RegisterRestConfig(clusterID string, cfg *rest.Config) error {
	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		return fmt.Errorf("build kubernetes client: %w", err)
	}
	m.mu.Lock()
	m.clients[clusterID] = &ClusterClient{RestConfig: cfg, Clientset: cs}
	m.mu.Unlock()
	return nil
}

func (m *Manager) GetClient(c *store.Cluster) (*ClusterClient, error) {
	m.mu.RLock()
	if cc, ok := m.clients[c.ID]; ok {
		m.mu.RUnlock()
		return cc, nil
	}
	m.mu.RUnlock()

	cfg, err := BuildRestConfig(c.KubeconfigRaw)
	if err != nil {
		return nil, err
	}
	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		return nil, fmt.Errorf("build kubernetes client: %w", err)
	}
	cc := &ClusterClient{RestConfig: cfg, Clientset: cs}
	m.mu.Lock()
	m.clients[c.ID] = cc
	m.mu.Unlock()
	return cc, nil
}

func (m *Manager) Invalidate(clusterID string) {
	m.mu.Lock()
	delete(m.clients, clusterID)
	m.mu.Unlock()
}

func (m *Manager) InspectRestConfig(ctx context.Context, cfg *rest.Config) (*ClusterMeta, error) {
	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		return nil, fmt.Errorf("create clientset: %w", err)
	}
	return inspectClientset(ctx, cfg, cs)
}

func (m *Manager) InspectCluster(ctx context.Context, kubeconfigRaw string) (*ClusterMeta, error) {
	cfg, err := BuildRestConfig(kubeconfigRaw)
	if err != nil {
		return nil, err
	}
	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		return nil, fmt.Errorf("create clientset: %w", err)
	}
	return inspectClientset(ctx, cfg, cs)
}

func inspectClientset(ctx context.Context, cfg *rest.Config, cs *kubernetes.Clientset) (*ClusterMeta, error) {
	ver, err := cs.Discovery().ServerVersion()
	if err != nil {
		return nil, fmt.Errorf("connect api server: %w", err)
	}

	meta := &ClusterMeta{
		APIServerURL: cfg.Host,
		K8sVersion:   ver.GitVersion,
		Arch:         "amd64",
	}

	var wg sync.WaitGroup
	wg.Add(4)

	go func() {
		defer wg.Done()
		if nodes, err := cs.CoreV1().Nodes().List(ctx, metav1.ListOptions{Limit: 50}); err == nil && len(nodes.Items) > 0 {
			archSet := map[string]struct{}{}
			for _, n := range nodes.Items {
				if n.Status.NodeInfo.Architecture != "" {
					archSet[n.Status.NodeInfo.Architecture] = struct{}{}
				}
			}
			if len(archSet) == 1 {
				for a := range archSet {
					meta.Arch = a
				}
			} else if len(archSet) > 1 {
				meta.Arch = "multi"
			}
		}
	}()

	go func() {
		defer wg.Done()
		if scs, err := cs.StorageV1().StorageClasses().List(ctx, metav1.ListOptions{}); err == nil {
			for _, sc := range scs.Items {
				if sc.Annotations["storageclass.kubernetes.io/is-default-class"] == "true" ||
					sc.Annotations["storageclass.beta.kubernetes.io/is-default-class"] == "true" {
					meta.DefaultStorageClass = sc.Name
					break
				}
			}
			if meta.DefaultStorageClass == "" && len(scs.Items) > 0 {
				meta.DefaultStorageClass = scs.Items[0].Name
			}
		}
	}()

	go func() {
		defer wg.Done()
		if ics, err := cs.NetworkingV1().IngressClasses().List(ctx, metav1.ListOptions{}); err == nil {
			for _, ic := range ics.Items {
				if ic.Annotations["ingressclass.kubernetes.io/is-default-class"] == "true" {
					meta.DefaultIngressClass = ic.Name
					break
				}
			}
			if meta.DefaultIngressClass == "" && len(ics.Items) > 0 {
				meta.DefaultIngressClass = ics.Items[0].Name
			}
		}
	}()

	go func() {
		defer wg.Done()
		if _, err := cs.Discovery().ServerResourcesForGroupVersion("metrics.k8s.io/v1beta1"); err == nil {
			meta.HasMetricsServer = true
		}
	}()

	wg.Wait()
	return meta, nil
}

// EnsureSpaceNamespace creates the Space namespace if missing, enforces Kubernetes native
// Pod Security Admission (baseline) labels to block container escapes at the APIServer layer,
// and applies default LimitRange + ResourceQuota.
func (m *Manager) EnsureSpaceNamespace(ctx context.Context, c *store.Cluster, s *store.Space) error {
	cc, err := m.GetClient(c)
	if err != nil {
		return err
	}
	desiredLabels := map[string]string{
		"kubeberth.io/managed-by":                    "kubeberth",
		"kubeberth.io/space":                         sanitizeLabel(s.Name),
		"kubeberth.io/team":                          sanitizeLabel(s.TeamID),
		"pod-security.kubernetes.io/enforce":         "baseline",
		"pod-security.kubernetes.io/enforce-version": "latest",
		"pod-security.kubernetes.io/warn":            "restricted",
	}
	if existing, err := cc.Clientset.CoreV1().Namespaces().Get(ctx, s.Namespace, metav1.GetOptions{}); apierrors.IsNotFound(err) {
		ns := &corev1.Namespace{
			ObjectMeta: metav1.ObjectMeta{
				Name:   s.Namespace,
				Labels: desiredLabels,
			},
		}
		if _, err := cc.Clientset.CoreV1().Namespaces().Create(ctx, ns, metav1.CreateOptions{}); err != nil && !apierrors.IsAlreadyExists(err) {
			return fmt.Errorf("create namespace %s: %w", s.Namespace, err)
		}
	} else if err != nil {
		return fmt.Errorf("check namespace %s: %w", s.Namespace, err)
	} else {
		// Idempotently ensure PSA baseline & KubeBerth labels on existing Space namespaces.
		if existing.Labels == nil {
			existing.Labels = map[string]string{}
		}
		changed := false
		for k, v := range desiredLabels {
			if existing.Labels[k] != v {
				existing.Labels[k] = v
				changed = true
			}
		}
		if changed {
			_, _ = cc.Clientset.CoreV1().Namespaces().Update(ctx, existing, metav1.UpdateOptions{})
		}
	}

	if err := m.SyncSpaceLimitRange(ctx, c, s.Namespace, c.PoolConfig); err != nil {
		return err
	}
	return m.SyncSpaceQuota(ctx, c, s.Namespace, s.Quota)
}

// SyncSpaceLimitRange ensures every container in a Space automatically receives safe default
// CPU/Memory requests and limits so AI-generated manifests without resources{} still pass ResourceQuota.
func (m *Manager) SyncSpaceLimitRange(ctx context.Context, c *store.Cluster, namespace string, pool store.ClusterPoolConfig) error {
	cc, err := m.GetClient(c)
	if err != nil {
		return err
	}
	defCPU := pool.DefaultContainerCPU
	if defCPU == "" {
		defCPU = "500m"
	}
	defMem := pool.DefaultContainerMemory
	if defMem == "" {
		defMem = "512Mi"
	}
	cpuLim, err := resource.ParseQuantity(defCPU)
	if err != nil {
		cpuLim = resource.MustParse("500m")
	}
	memLim, err := resource.ParseQuantity(defMem)
	if err != nil {
		memLim = resource.MustParse("512Mi")
	}
	cpuReq := resource.MustParse("100m")
	if cpuLim.Cmp(cpuReq) < 0 {
		cpuReq = cpuLim.DeepCopy()
	}
	memReq := resource.MustParse("128Mi")
	if memLim.Cmp(memReq) < 0 {
		memReq = memLim.DeepCopy()
	}

	const lrName = "kubeberth-defaults"
	lr := &corev1.LimitRange{
		ObjectMeta: metav1.ObjectMeta{
			Name:      lrName,
			Namespace: namespace,
			Labels:    map[string]string{"kubeberth.io/managed-by": "kubeberth"},
		},
		Spec: corev1.LimitRangeSpec{
			Limits: []corev1.LimitRangeItem{
				{
					Type: corev1.LimitTypeContainer,
					Default: corev1.ResourceList{
						corev1.ResourceCPU:    cpuLim,
						corev1.ResourceMemory: memLim,
					},
					DefaultRequest: corev1.ResourceList{
						corev1.ResourceCPU:    cpuReq,
						corev1.ResourceMemory: memReq,
					},
				},
			},
		},
	}
	if _, err := cc.Clientset.CoreV1().LimitRanges(namespace).Get(ctx, lrName, metav1.GetOptions{}); apierrors.IsNotFound(err) {
		_, err = cc.Clientset.CoreV1().LimitRanges(namespace).Create(ctx, lr, metav1.CreateOptions{})
		return err
	} else if err == nil {
		_, err = cc.Clientset.CoreV1().LimitRanges(namespace).Update(ctx, lr, metav1.UpdateOptions{})
		return err
	}
	return nil
}

// SyncSpaceQuota creates, updates, or deletes a K8s ResourceQuota in a Space namespace.
func (m *Manager) SyncSpaceQuota(ctx context.Context, c *store.Cluster, namespace string, q store.ResourceQuotaSpec) error {
	cc, err := m.GetClient(c)
	if err != nil {
		return err
	}
	hard := corev1.ResourceList{}
	if q.CPULimit != "" {
		if qty, err := resource.ParseQuantity(q.CPULimit); err == nil {
			hard[corev1.ResourceLimitsCPU] = qty
		}
	}
	if q.MemoryLimit != "" {
		if qty, err := resource.ParseQuantity(q.MemoryLimit); err == nil {
			hard[corev1.ResourceLimitsMemory] = qty
		}
	}
	if q.StorageLimit != "" {
		if qty, err := resource.ParseQuantity(q.StorageLimit); err == nil {
			hard[corev1.ResourceRequestsStorage] = qty
		}
	}
	if q.MaxPods > 0 {
		hard[corev1.ResourcePods] = *resource.NewQuantity(int64(q.MaxPods), resource.DecimalSI)
	}
	const quotaName = "kubeberth-quota"
	if len(hard) == 0 {
		_ = cc.Clientset.CoreV1().ResourceQuotas(namespace).Delete(ctx, quotaName, metav1.DeleteOptions{})
		return nil
	}
	rq := &corev1.ResourceQuota{
		ObjectMeta: metav1.ObjectMeta{
			Name:      quotaName,
			Namespace: namespace,
			Labels:    map[string]string{"kubeberth.io/managed-by": "kubeberth"},
		},
		Spec: corev1.ResourceQuotaSpec{Hard: hard},
	}
	if _, err := cc.Clientset.CoreV1().ResourceQuotas(namespace).Get(ctx, quotaName, metav1.GetOptions{}); apierrors.IsNotFound(err) {
		_, err = cc.Clientset.CoreV1().ResourceQuotas(namespace).Create(ctx, rq, metav1.CreateOptions{})
		return err
	} else if err == nil {
		_, err = cc.Clientset.CoreV1().ResourceQuotas(namespace).Update(ctx, rq, metav1.UpdateOptions{})
		return err
	}
	return nil
}

// EnsureRegistryPullSecret creates a dockerconfigjson secret and attaches it to the default ServiceAccount.
func (m *Manager) EnsureRegistryPullSecret(ctx context.Context, c *store.Cluster, namespace, registryHost, username, password string) (string, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return "", err
	}
	const secretName = "kubeberth-registry-cred"
	host := strings.TrimPrefix(strings.TrimPrefix(registryHost, "https://"), "http://")
	if idx := strings.Index(host, "/"); idx > 0 {
		host = host[:idx]
	}
	authEncoded := base64.StdEncoding.EncodeToString([]byte(username + ":" + password))
	dockerCfg, _ := json.Marshal(map[string]any{
		"auths": map[string]any{
			host: map[string]string{
				"username": username,
				"password": password,
				"auth":     authEncoded,
			},
		},
	})
	sec := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      secretName,
			Namespace: namespace,
			Labels:    map[string]string{"kubeberth.io/managed-by": "kubeberth"},
		},
		Type: corev1.SecretTypeDockerConfigJson,
		Data: map[string][]byte{corev1.DockerConfigJsonKey: dockerCfg},
	}
	if _, err := cc.Clientset.CoreV1().Secrets(namespace).Get(ctx, secretName, metav1.GetOptions{}); apierrors.IsNotFound(err) {
		if _, err := cc.Clientset.CoreV1().Secrets(namespace).Create(ctx, sec, metav1.CreateOptions{}); err != nil {
			return "", err
		}
	} else if err == nil {
		if _, err := cc.Clientset.CoreV1().Secrets(namespace).Update(ctx, sec, metav1.UpdateOptions{}); err != nil {
			return "", err
		}
	}

	// Attach to default ServiceAccount so pods pull automatically.
	if sa, err := cc.Clientset.CoreV1().ServiceAccounts(namespace).Get(ctx, "default", metav1.GetOptions{}); err == nil {
		found := false
		for _, ref := range sa.ImagePullSecrets {
			if ref.Name == secretName {
				found = true
				break
			}
		}
		if !found {
			sa.ImagePullSecrets = append(sa.ImagePullSecrets, corev1.LocalObjectReference{Name: secretName})
			_, _ = cc.Clientset.CoreV1().ServiceAccounts(namespace).Update(ctx, sa, metav1.UpdateOptions{})
		}
	}
	return secretName, nil
}

// EnsureMemberSpaceRBAC creates or live-updates fine-grained K8s Role & RoleBinding for a member in a Space.
func (m *Manager) EnsureMemberSpaceRBAC(ctx context.Context, c *store.Cluster, namespace, username string, perms store.Permissions) error {
	cc, err := m.GetClient(c)
	if err != nil {
		return err
	}
	roleName := fmt.Sprintf("kubeberth-member-%s", sanitizeName(username))
	rules := rbacRulesForPermissions(perms)

	role := &rbacv1.Role{
		ObjectMeta: metav1.ObjectMeta{
			Name:      roleName,
			Namespace: namespace,
			Labels: map[string]string{
				"kubeberth.io/managed-by": "kubeberth",
				"kubeberth.io/member":     sanitizeLabel(username),
			},
		},
		Rules: rules,
	}
	if _, err := cc.Clientset.RbacV1().Roles(namespace).Get(ctx, roleName, metav1.GetOptions{}); apierrors.IsNotFound(err) {
		if _, err := cc.Clientset.RbacV1().Roles(namespace).Create(ctx, role, metav1.CreateOptions{}); err != nil && !apierrors.IsAlreadyExists(err) {
			return fmt.Errorf("create role %s: %w", roleName, err)
		}
	} else if err == nil {
		if _, err := cc.Clientset.RbacV1().Roles(namespace).Update(ctx, role, metav1.UpdateOptions{}); err != nil {
			return fmt.Errorf("update role %s: %w", roleName, err)
		}
	} else {
		return err
	}

	bindingName := roleName
	binding := &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{
			Name:      bindingName,
			Namespace: namespace,
			Labels: map[string]string{
				"kubeberth.io/managed-by": "kubeberth",
				"kubeberth.io/member":     sanitizeLabel(username),
			},
		},
		Subjects: []rbacv1.Subject{
			{
				Kind:     "User",
				APIGroup: "rbac.authorization.k8s.io",
				Name:     ImpersonateUsername(username),
			},
		},
		RoleRef: rbacv1.RoleRef{
			APIGroup: "rbac.authorization.k8s.io",
			Kind:     "Role",
			Name:     roleName,
		},
	}
	if _, err := cc.Clientset.RbacV1().RoleBindings(namespace).Get(ctx, bindingName, metav1.GetOptions{}); apierrors.IsNotFound(err) {
		if _, err := cc.Clientset.RbacV1().RoleBindings(namespace).Create(ctx, binding, metav1.CreateOptions{}); err != nil && !apierrors.IsAlreadyExists(err) {
			return fmt.Errorf("create rolebinding %s: %w", bindingName, err)
		}
	} else if err == nil {
		if _, err := cc.Clientset.RbacV1().RoleBindings(namespace).Update(ctx, binding, metav1.UpdateOptions{}); err != nil {
			return fmt.Errorf("update rolebinding %s: %w", bindingName, err)
		}
	} else {
		return err
	}
	return nil
}

func ImpersonateUsername(username string) string {
	return "kubeberth:" + username
}

// ImpersonateTokenPrincipal builds a per-token K8s impersonation principal so multiple tokens
// belonging to the same user inside the same Space enforce 100% independent K8s RBAC rules.
func ImpersonateTokenPrincipal(username, tokenID string) string {
	short := tokenShortID(tokenID)
	if short == "" {
		return ImpersonateUsername(username)
	}
	return fmt.Sprintf("kubeberth:%s:tok-%s", username, short)
}

func tokenShortID(tokenID string) string {
	clean := strings.ReplaceAll(strings.ToLower(strings.TrimSpace(tokenID)), "-", "")
	if len(clean) > 10 {
		return clean[:10]
	}
	return clean
}

const grantOwnerKey = "kubeberth.io/grant-id"

// Beta 1 objects carry the short grant label. A refresh also binds the
// complete grant ID so a same-name object is never adopted or deleted.
func grantOwnsRBAC(meta metav1.Object, tokenID string) bool {
	labels := meta.GetLabels()
	owner := meta.GetAnnotations()[grantOwnerKey]
	return meta.GetDeletionTimestamp() == nil && labels["kubeberth.io/managed-by"] == "kubeberth" &&
		labels["kubeberth.io/token"] == tokenShortID(tokenID) && (owner == "" || owner == tokenID)
}

func bindGrantOwner(meta metav1.Object, tokenID string) {
	annotations := meta.GetAnnotations()
	if annotations == nil {
		annotations = map[string]string{}
	}
	annotations[grantOwnerKey] = tokenID
	meta.SetAnnotations(annotations)
}

// EnsureTokenSpaceRBAC creates or live-updates an isolated K8s Role & RoleBinding strictly scoped
// to a single KubeconfigToken (preventing multi-token RBAC overwrite within the same Space).
func (m *Manager) EnsureTokenSpaceRBAC(ctx context.Context, c *store.Cluster, namespace, username, tokenID string, perms store.Permissions) error {
	if strings.TrimSpace(tokenID) == "" {
		return m.EnsureMemberSpaceRBAC(ctx, c, namespace, username, perms)
	}
	cc, err := m.GetClient(c)
	if err != nil {
		return err
	}
	short := tokenShortID(tokenID)
	roleName := fmt.Sprintf("kubeberth-tok-%s", short)
	rules := rbacRulesForPermissions(perms)

	role := &rbacv1.Role{
		ObjectMeta: metav1.ObjectMeta{
			Name:      roleName,
			Namespace: namespace,
			Labels: map[string]string{
				"kubeberth.io/managed-by": "kubeberth",
				"kubeberth.io/member":     sanitizeLabel(username),
				"kubeberth.io/token":      short,
			},
		},
		Rules: rules,
	}
	roles := cc.Clientset.RbacV1().Roles(namespace)
	bindGrantOwner(role, tokenID)
	if existing, err := roles.Get(ctx, roleName, metav1.GetOptions{}); apierrors.IsNotFound(err) {
		if _, err = roles.Create(ctx, role, metav1.CreateOptions{}); err != nil {
			return fmt.Errorf("create grant role: %w", err)
		}
	} else if err != nil {
		return err
	} else if !grantOwnsRBAC(existing, tokenID) || existing.Labels["kubeberth.io/member"] != sanitizeLabel(username) {
		return fmt.Errorf("existing role belongs to a different identity")
	} else if existing.Annotations[grantOwnerKey] == "" || !reflect.DeepEqual(existing.Rules, role.Rules) {
		existing.Rules = role.Rules
		bindGrantOwner(existing, tokenID)
		if _, err = roles.Update(ctx, existing, metav1.UpdateOptions{}); err != nil {
			return fmt.Errorf("update grant role: %w", err)
		}
	}

	binding := &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{
			Name:      roleName,
			Namespace: namespace,
			Labels: map[string]string{
				"kubeberth.io/managed-by": "kubeberth",
				"kubeberth.io/member":     sanitizeLabel(username),
				"kubeberth.io/token":      short,
			},
		},
		Subjects: []rbacv1.Subject{
			{
				Kind:     "User",
				APIGroup: "rbac.authorization.k8s.io",
				Name:     ImpersonateTokenPrincipal(username, tokenID),
			},
		},
		RoleRef: rbacv1.RoleRef{
			APIGroup: "rbac.authorization.k8s.io",
			Kind:     "Role",
			Name:     roleName,
		},
	}
	bindings := cc.Clientset.RbacV1().RoleBindings(namespace)
	bindGrantOwner(binding, tokenID)
	if existing, err := bindings.Get(ctx, roleName, metav1.GetOptions{}); apierrors.IsNotFound(err) {
		if _, err = bindings.Create(ctx, binding, metav1.CreateOptions{}); err != nil {
			return fmt.Errorf("create grant binding: %w", err)
		}
	} else if err != nil {
		return err
	} else if !grantOwnsRBAC(existing, tokenID) || existing.Labels["kubeberth.io/member"] != sanitizeLabel(username) || existing.RoleRef != binding.RoleRef {
		return fmt.Errorf("existing role binding belongs to a different identity")
	} else if existing.Annotations[grantOwnerKey] == "" || !reflect.DeepEqual(existing.Subjects, binding.Subjects) {
		existing.Subjects = binding.Subjects
		bindGrantOwner(existing, tokenID)
		if _, err = bindings.Update(ctx, existing, metav1.UpdateOptions{}); err != nil {
			return fmt.Errorf("update grant binding: %w", err)
		}
	}
	return nil
}

// DeleteTokenSpaceRBAC cleans up the isolated Role/RoleBinding when a token is revoked or offboarded.
func (m *Manager) DeleteTokenSpaceRBAC(ctx context.Context, c *store.Cluster, namespace, tokenID string) error {
	short := tokenShortID(tokenID)
	if short == "" || namespace == "" {
		return fmt.Errorf("missing grant identity")
	}
	cc, err := m.GetClient(c)
	if err != nil {
		return err
	}
	roleName := "kubeberth-tok-" + short
	bindings := cc.Clientset.RbacV1().RoleBindings(namespace)
	roles := cc.Clientset.RbacV1().Roles(namespace)
	// Check ownership before deleting and let the API reject stale reads.
	binding, bindingErr := bindings.Get(ctx, roleName, metav1.GetOptions{})
	role, roleErr := roles.Get(ctx, roleName, metav1.GetOptions{})
	if bindingErr != nil && !apierrors.IsNotFound(bindingErr) {
		return bindingErr
	}
	if roleErr != nil && !apierrors.IsNotFound(roleErr) {
		return roleErr
	}
	if (bindingErr == nil && !grantOwnsRBAC(binding, tokenID)) || (roleErr == nil && !grantOwnsRBAC(role, tokenID)) {
		return fmt.Errorf("grant ownership could not be verified")
	}
	options := func(obj metav1.Object) metav1.DeleteOptions {
		uid, revision := obj.GetUID(), obj.GetResourceVersion()
		return metav1.DeleteOptions{Preconditions: &metav1.Preconditions{UID: &uid, ResourceVersion: &revision}}
	}
	if bindingErr == nil {
		if err := bindings.Delete(ctx, roleName, options(binding)); err != nil && !apierrors.IsNotFound(err) {
			return err
		}
	}
	if roleErr == nil {
		if err := roles.Delete(ctx, roleName, options(role)); err != nil && !apierrors.IsNotFound(err) {
			return err
		}
	}
	return nil
}

func rbacRulesForPermissions(p store.Permissions) []rbacv1.PolicyRule {
	verbs := []string{"get", "list", "watch"}
	if p.AllowWrite {
		verbs = append(verbs, "create", "update", "patch")
	}
	if p.AllowDelete {
		verbs = append(verbs, "delete")
	}

	coreResources := []string{"pods", "pods/log", "services", "endpoints", "configmaps", "persistentvolumeclaims", "events", "serviceaccounts"}
	if p.AllowSecrets {
		coreResources = append(coreResources, "secrets")
	}

	rules := []rbacv1.PolicyRule{
		{APIGroups: []string{""}, Resources: coreResources, Verbs: verbs},
		{APIGroups: []string{"apps"}, Resources: []string{"deployments", "deployments/scale", "statefulsets", "statefulsets/scale", "daemonsets", "replicasets"}, Verbs: verbs},
		{APIGroups: []string{"batch"}, Resources: []string{"jobs", "cronjobs"}, Verbs: verbs},
		{APIGroups: []string{"networking.k8s.io"}, Resources: []string{"networkpolicies"}, Verbs: verbs},
		{APIGroups: []string{"autoscaling"}, Resources: []string{"horizontalpodautoscalers"}, Verbs: verbs},
		// Read-only inspection of Ingresses and Gateway API routes: AI/member roles must never create,
		// update, patch, or delete Ingresses directly (all external exposure must be submitted as an
		// access intent and mapped by platform policy). Pre-flight GET still reaches KubeBerth's 403.
		{APIGroups: []string{"networking.k8s.io"}, Resources: []string{"ingresses"}, Verbs: []string{"get", "list", "watch"}},
		{APIGroups: []string{"gateway.networking.k8s.io"}, Resources: []string{"httproutes", "tcproutes", "tlsroutes", "gateways"}, Verbs: []string{"get", "list", "watch"}},
	}
	if p.AllowExec {
		rules = append(rules, rbacv1.PolicyRule{
			APIGroups: []string{""},
			Resources: []string{"pods/exec", "pods/attach"},
			Verbs:     []string{"create", "get"},
		})
	}
	if p.AllowPortForward {
		rules = append(rules, rbacv1.PolicyRule{
			APIGroups: []string{""},
			Resources: []string{"pods/portforward"},
			Verbs:     []string{"create", "get"},
		})
	}
	return rules
}

func (m *Manager) ListNamespaces(ctx context.Context, c *store.Cluster) ([]string, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return nil, err
	}
	list, err := cc.Clientset.CoreV1().Namespaces().List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(list.Items))
	for _, ns := range list.Items {
		names = append(names, ns.Name)
	}
	sort.Strings(names)
	return names, nil
}

// ListResources queries live K8s resources CONCURRENTLY (<1s) and enriches them with
// direct attribution AND OwnerReference inheritance (so Pods inherit their Deployment/StatefulSet creator!).
func (m *Manager) ListResources(ctx context.Context, c *store.Cluster, namespace string, attrs []*store.ResourceAttribution) ([]ResourceItem, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return nil, err
	}

	attrMap := make(map[string]*store.ResourceAttribution, len(attrs))
	for _, a := range attrs {
		key := fmt.Sprintf("%s/%s/%s/%s", a.Namespace, a.APIGroup, a.Resource, a.Name)
		attrMap[key] = a
	}

	var (
		deps   *appsv1.DeploymentList
		sts    *appsv1.StatefulSetList
		ds     *appsv1.DaemonSetList
		rss    *appsv1.ReplicaSetList
		svcs   *corev1.ServiceList
		ings   *networkingv1.IngressList
		netpol *networkingv1.NetworkPolicyList
		pvcs   *corev1.PersistentVolumeClaimList
		cms    *corev1.ConfigMapList
		secs   *corev1.SecretList
		jobs   *batchv1.JobList
		cjs    *batchv1.CronJobList
		pods   *corev1.PodList
		hpas   *autoscalingv2.HorizontalPodAutoscalerList
		pdbs   *policyv1.PodDisruptionBudgetList
		sas    *corev1.ServiceAccountList
		rqs    *corev1.ResourceQuotaList
		lrs    *corev1.LimitRangeList
		wg     sync.WaitGroup
	)

	wg.Add(18)
	go func() {
		defer wg.Done()
		deps, _ = cc.Clientset.AppsV1().Deployments(namespace).List(ctx, metav1.ListOptions{})
	}()
	go func() {
		defer wg.Done()
		sts, _ = cc.Clientset.AppsV1().StatefulSets(namespace).List(ctx, metav1.ListOptions{})
	}()
	go func() {
		defer wg.Done()
		ds, _ = cc.Clientset.AppsV1().DaemonSets(namespace).List(ctx, metav1.ListOptions{})
	}()
	go func() {
		defer wg.Done()
		rss, _ = cc.Clientset.AppsV1().ReplicaSets(namespace).List(ctx, metav1.ListOptions{})
	}()
	go func() {
		defer wg.Done()
		svcs, _ = cc.Clientset.CoreV1().Services(namespace).List(ctx, metav1.ListOptions{})
	}()
	go func() {
		defer wg.Done()
		ings, _ = cc.Clientset.NetworkingV1().Ingresses(namespace).List(ctx, metav1.ListOptions{})
	}()
	go func() {
		defer wg.Done()
		netpol, _ = cc.Clientset.NetworkingV1().NetworkPolicies(namespace).List(ctx, metav1.ListOptions{})
	}()
	go func() {
		defer wg.Done()
		pvcs, _ = cc.Clientset.CoreV1().PersistentVolumeClaims(namespace).List(ctx, metav1.ListOptions{})
	}()
	go func() {
		defer wg.Done()
		cms, _ = cc.Clientset.CoreV1().ConfigMaps(namespace).List(ctx, metav1.ListOptions{})
	}()
	go func() {
		defer wg.Done()
		secs, _ = cc.Clientset.CoreV1().Secrets(namespace).List(ctx, metav1.ListOptions{})
	}()
	go func() {
		defer wg.Done()
		jobs, _ = cc.Clientset.BatchV1().Jobs(namespace).List(ctx, metav1.ListOptions{})
	}()
	go func() {
		defer wg.Done()
		cjs, _ = cc.Clientset.BatchV1().CronJobs(namespace).List(ctx, metav1.ListOptions{})
	}()
	go func() {
		defer wg.Done()
		pods, _ = cc.Clientset.CoreV1().Pods(namespace).List(ctx, metav1.ListOptions{})
	}()
	go func() {
		defer wg.Done()
		hpas, _ = cc.Clientset.AutoscalingV2().HorizontalPodAutoscalers(namespace).List(ctx, metav1.ListOptions{})
	}()
	go func() {
		defer wg.Done()
		pdbs, _ = cc.Clientset.PolicyV1().PodDisruptionBudgets(namespace).List(ctx, metav1.ListOptions{})
	}()
	go func() {
		defer wg.Done()
		sas, _ = cc.Clientset.CoreV1().ServiceAccounts(namespace).List(ctx, metav1.ListOptions{})
	}()
	go func() {
		defer wg.Done()
		rqs, _ = cc.Clientset.CoreV1().ResourceQuotas(namespace).List(ctx, metav1.ListOptions{})
	}()
	go func() {
		defer wg.Done()
		lrs, _ = cc.Clientset.CoreV1().LimitRanges(namespace).List(ctx, metav1.ListOptions{})
	}()
	wg.Wait()

	// Build ReplicaSet -> Deployment owner index for Pod attribution inheritance.
	rsToDeploy := map[string]string{}
	if rss != nil {
		for _, rs := range rss.Items {
			for _, ref := range rs.OwnerReferences {
				if ref.Kind == "Deployment" {
					rsToDeploy[rs.Namespace+"/"+rs.Name] = ref.Name
					break
				}
			}
		}
	}

	attach := func(item ResourceItem, owners []metav1.OwnerReference) ResourceItem {
		key := fmt.Sprintf("%s/%s/%s/%s", item.Namespace, item.APIGroup, item.Resource, item.Name)
		a := attrMap[key]
		if a == nil && len(owners) > 0 {
			a = resolveOwnerAttribution(item.Namespace, owners, rsToDeploy, attrMap)
		}
		if a != nil {
			item.CreatedByUserID = a.CreatedByUserID
			item.CreatedByUser = a.CreatedByUser
			item.UpdatedByUserID = a.UpdatedByUserID
			item.UpdatedByUser = a.UpdatedByUser
			t := a.UpdatedAt
			item.UpdatedAt = &t
		}
		return item
	}

	var items []ResourceItem

	if deps != nil {
		for _, d := range deps.Items {
			desired := int32(1)
			if d.Spec.Replicas != nil {
				desired = *d.Spec.Replicas
			}
			status := "Healthy"
			if d.Status.ReadyReplicas < desired {
				status = "Progressing"
			}
			items = append(items, attach(ResourceItem{
				ClusterID: c.ID, Namespace: d.Namespace, APIGroup: "apps", Resource: "deployments", Kind: "Deployment",
				Name: d.Name, Status: status, Ready: fmt.Sprintf("%d/%d", d.Status.ReadyReplicas, desired),
				Images: extractImages(d.Spec.Template.Spec.Containers), Labels: d.Labels, CreatedAt: d.CreationTimestamp.Time,
			}, d.OwnerReferences))
		}
	}

	if sts != nil {
		for _, s := range sts.Items {
			desired := int32(1)
			if s.Spec.Replicas != nil {
				desired = *s.Spec.Replicas
			}
			status := "Healthy"
			if s.Status.ReadyReplicas < desired {
				status = "Progressing"
			}
			items = append(items, attach(ResourceItem{
				ClusterID: c.ID, Namespace: s.Namespace, APIGroup: "apps", Resource: "statefulsets", Kind: "StatefulSet",
				Name: s.Name, Status: status, Ready: fmt.Sprintf("%d/%d", s.Status.ReadyReplicas, desired),
				Images: extractImages(s.Spec.Template.Spec.Containers), Labels: s.Labels, CreatedAt: s.CreationTimestamp.Time,
			}, s.OwnerReferences))
		}
	}

	if ds != nil {
		for _, d := range ds.Items {
			status := "Healthy"
			if d.Status.NumberReady < d.Status.DesiredNumberScheduled {
				status = "Progressing"
			}
			items = append(items, attach(ResourceItem{
				ClusterID: c.ID, Namespace: d.Namespace, APIGroup: "apps", Resource: "daemonsets", Kind: "DaemonSet",
				Name: d.Name, Status: status, Ready: fmt.Sprintf("%d/%d", d.Status.NumberReady, d.Status.DesiredNumberScheduled),
				Images: extractImages(d.Spec.Template.Spec.Containers), Labels: d.Labels, CreatedAt: d.CreationTimestamp.Time,
			}, d.OwnerReferences))
		}
	}

	if svcs != nil {
		for _, s := range svcs.Items {
			var ports []string
			for _, p := range s.Spec.Ports {
				ports = append(ports, fmt.Sprintf("%d/%s", p.Port, p.Protocol))
			}
			items = append(items, attach(ResourceItem{
				ClusterID: c.ID, Namespace: s.Namespace, APIGroup: "", Resource: "services", Kind: "Service",
				Name: s.Name, Status: string(s.Spec.Type), Ports: ports, Labels: s.Labels, CreatedAt: s.CreationTimestamp.Time,
			}, s.OwnerReferences))
		}
	}

	if ings != nil {
		for _, ig := range ings.Items {
			var hosts []string
			for _, r := range ig.Spec.Rules {
				if r.Host != "" {
					hosts = append(hosts, r.Host)
				}
			}
			items = append(items, attach(ResourceItem{
				ClusterID: c.ID, Namespace: ig.Namespace, APIGroup: "networking.k8s.io", Resource: "ingresses", Kind: "Ingress",
				Name: ig.Name, Status: "Active", Ports: hosts, Labels: ig.Labels, CreatedAt: ig.CreationTimestamp.Time,
			}, ig.OwnerReferences))
		}
	}

	if pvcs != nil {
		for _, p := range pvcs.Items {
			qty := ""
			if storage, ok := p.Spec.Resources.Requests[corev1.ResourceStorage]; ok {
				qty = storage.String()
			}
			items = append(items, attach(ResourceItem{
				ClusterID: c.ID, Namespace: p.Namespace, APIGroup: "", Resource: "persistentvolumeclaims", Kind: "PersistentVolumeClaim",
				Name: p.Name, Status: string(p.Status.Phase), Ready: qty, Labels: p.Labels, CreatedAt: p.CreationTimestamp.Time,
			}, p.OwnerReferences))
		}
	}

	if cms != nil {
		for _, cm := range cms.Items {
			if cm.Name == "kube-root-ca.crt" {
				continue
			}
			items = append(items, attach(ResourceItem{
				ClusterID: c.ID, Namespace: cm.Namespace, APIGroup: "", Resource: "configmaps", Kind: "ConfigMap",
				Name: cm.Name, Status: fmt.Sprintf("%d keys", len(cm.Data)), Labels: cm.Labels, CreatedAt: cm.CreationTimestamp.Time,
			}, cm.OwnerReferences))
		}
	}

	if secs != nil {
		for _, sc := range secs.Items {
			if sc.Type == corev1.SecretTypeServiceAccountToken {
				continue
			}
			items = append(items, attach(ResourceItem{
				ClusterID: c.ID, Namespace: sc.Namespace, APIGroup: "", Resource: "secrets", Kind: "Secret",
				Name: sc.Name, Status: string(sc.Type), Labels: sc.Labels, CreatedAt: sc.CreationTimestamp.Time,
			}, sc.OwnerReferences))
		}
	}

	if jobs != nil {
		for _, j := range jobs.Items {
			st := "Running"
			if j.Status.Succeeded > 0 {
				st = "Succeeded"
			} else if j.Status.Failed > 0 {
				st = "Failed"
			}
			items = append(items, attach(ResourceItem{
				ClusterID: c.ID, Namespace: j.Namespace, APIGroup: "batch", Resource: "jobs", Kind: "Job",
				Name: j.Name, Status: st, Images: extractImages(j.Spec.Template.Spec.Containers),
				Labels: j.Labels, CreatedAt: j.CreationTimestamp.Time,
			}, j.OwnerReferences))
		}
	}

	if cjs != nil {
		for _, cj := range cjs.Items {
			items = append(items, attach(ResourceItem{
				ClusterID: c.ID, Namespace: cj.Namespace, APIGroup: "batch", Resource: "cronjobs", Kind: "CronJob",
				Name: cj.Name, Status: cj.Spec.Schedule, Images: extractImages(cj.Spec.JobTemplate.Spec.Template.Spec.Containers),
				Labels: cj.Labels, CreatedAt: cj.CreationTimestamp.Time,
			}, cj.OwnerReferences))
		}
	}

	if pods != nil {
		for _, p := range pods.Items {
			readyCount := 0
			for _, cs := range p.Status.ContainerStatuses {
				if cs.Ready {
					readyCount++
				}
			}
			items = append(items, attach(ResourceItem{
				ClusterID: c.ID, Namespace: p.Namespace, APIGroup: "", Resource: "pods", Kind: "Pod",
				Name: p.Name, Status: string(p.Status.Phase), Ready: fmt.Sprintf("%d/%d", readyCount, len(p.Spec.Containers)),
				Images: extractImages(p.Spec.Containers), Labels: p.Labels, CreatedAt: p.CreationTimestamp.Time,
			}, p.OwnerReferences))
		}
	}

	if hpas != nil {
		for _, h := range hpas.Items {
			minRep := int32(1)
			if h.Spec.MinReplicas != nil {
				minRep = *h.Spec.MinReplicas
			}
			var details []string
			if h.Spec.ScaleTargetRef.Name != "" {
				details = append(details, fmt.Sprintf("%s/%s", h.Spec.ScaleTargetRef.Kind, h.Spec.ScaleTargetRef.Name))
			}
			for _, mt := range h.Spec.Metrics {
				if mt.Type == autoscalingv2.ResourceMetricSourceType && mt.Resource != nil && mt.Resource.Target.AverageUtilization != nil {
					details = append(details, fmt.Sprintf("%s %d%%", strings.ToUpper(string(mt.Resource.Name)), *mt.Resource.Target.AverageUtilization))
				}
			}
			items = append(items, attach(ResourceItem{
				ClusterID: c.ID, Namespace: h.Namespace, APIGroup: "autoscaling", Resource: "horizontalpodautoscalers", Kind: "HorizontalPodAutoscaler",
				Name: h.Name, Status: "Active",
				Ready:  fmt.Sprintf("%d/%d (%d–%d)", h.Status.CurrentReplicas, h.Status.DesiredReplicas, minRep, h.Spec.MaxReplicas),
				Ports:  details,
				Labels: h.Labels, CreatedAt: h.CreationTimestamp.Time,
			}, h.OwnerReferences))
		}
	}

	if pdbs != nil {
		for _, p := range pdbs.Items {
			var details []string
			if p.Spec.MinAvailable != nil {
				details = append(details, "minAvailable="+p.Spec.MinAvailable.String())
			}
			if p.Spec.MaxUnavailable != nil {
				details = append(details, "maxUnavailable="+p.Spec.MaxUnavailable.String())
			}
			details = append(details, fmt.Sprintf("allowed=%d", p.Status.DisruptionsAllowed))
			items = append(items, attach(ResourceItem{
				ClusterID: c.ID, Namespace: p.Namespace, APIGroup: "policy", Resource: "poddisruptionbudgets", Kind: "PodDisruptionBudget",
				Name: p.Name, Status: "Active",
				Ready:  fmt.Sprintf("%d/%d", p.Status.CurrentHealthy, p.Status.DesiredHealthy),
				Ports:  details,
				Labels: p.Labels, CreatedAt: p.CreationTimestamp.Time,
			}, p.OwnerReferences))
		}
	}

	if netpol != nil {
		for _, np := range netpol.Items {
			var ptypes []string
			for _, pt := range np.Spec.PolicyTypes {
				ptypes = append(ptypes, string(pt))
			}
			if len(ptypes) == 0 {
				ptypes = []string{"Ingress"}
			}
			items = append(items, attach(ResourceItem{
				ClusterID: c.ID, Namespace: np.Namespace, APIGroup: "networking.k8s.io", Resource: "networkpolicies", Kind: "NetworkPolicy",
				Name: np.Name, Status: "Active", Ports: ptypes, Labels: np.Labels, CreatedAt: np.CreationTimestamp.Time,
			}, np.OwnerReferences))
		}
	}

	if sas != nil {
		for _, sa := range sas.Items {
			items = append(items, attach(ResourceItem{
				ClusterID: c.ID, Namespace: sa.Namespace, APIGroup: "", Resource: "serviceaccounts", Kind: "ServiceAccount",
				Name: sa.Name, Status: "Active", Ready: fmt.Sprintf("%d pullSecrets", len(sa.ImagePullSecrets)),
				Labels: sa.Labels, CreatedAt: sa.CreationTimestamp.Time,
			}, sa.OwnerReferences))
		}
	}

	if rqs != nil {
		for _, rq := range rqs.Items {
			var summary []string
			for k, v := range rq.Spec.Hard {
				used := rq.Status.Used[k]
				summary = append(summary, fmt.Sprintf("%s: %s/%s", string(k), used.String(), v.String()))
			}
			sort.Strings(summary)
			items = append(items, attach(ResourceItem{
				ClusterID: c.ID, Namespace: rq.Namespace, APIGroup: "", Resource: "resourcequotas", Kind: "ResourceQuota",
				Name: rq.Name, Status: "Active", Ports: summary, Labels: rq.Labels, CreatedAt: rq.CreationTimestamp.Time,
			}, rq.OwnerReferences))
		}
	}

	if lrs != nil {
		for _, lr := range lrs.Items {
			items = append(items, attach(ResourceItem{
				ClusterID: c.ID, Namespace: lr.Namespace, APIGroup: "", Resource: "limitranges", Kind: "LimitRange",
				Name: lr.Name, Status: "Active", Ready: fmt.Sprintf("%d rules", len(lr.Spec.Limits)),
				Labels: lr.Labels, CreatedAt: lr.CreationTimestamp.Time,
			}, lr.OwnerReferences))
		}
	}

	// Include Gateway API HTTPRoutes & TCPRoutes so the resource table matches Topology 100%.
	if dyn, err := dynamic.NewForConfig(cc.RestConfig); err == nil {
		if list, err := dyn.Resource(provider.GVRHTTPRoute).Namespace(namespace).List(ctx, metav1.ListOptions{}); err == nil {
			for _, u := range list.Items {
				hosts := extractStringSlice(u.Object, "spec", "hostnames")
				st, _ := extractRouteConditionStatus(u.Object)
				items = append(items, attach(ResourceItem{
					ClusterID: c.ID, Namespace: u.GetNamespace(), APIGroup: "gateway.networking.k8s.io", Resource: "httproutes", Kind: "HTTPRoute",
					Name: u.GetName(), Status: st, Ports: hosts, Labels: u.GetLabels(), CreatedAt: u.GetCreationTimestamp().Time,
				}, nil))
			}
		}
		if list, err := dyn.Resource(provider.GVRTCPRoute).Namespace(namespace).List(ctx, metav1.ListOptions{}); err == nil {
			for _, u := range list.Items {
				st, _ := extractRouteConditionStatus(u.Object)
				extPort := extractSectionPort(u.Object)
				var ports []string
				if extPort > 0 {
					ports = append(ports, fmt.Sprintf(":%d/TCP", extPort))
				}
				items = append(items, attach(ResourceItem{
					ClusterID: c.ID, Namespace: u.GetNamespace(), APIGroup: "gateway.networking.k8s.io", Resource: "tcproutes", Kind: "TCPRoute",
					Name: u.GetName(), Status: st, Ports: ports, Labels: u.GetLabels(), CreatedAt: u.GetCreationTimestamp().Time,
				}, nil))
			}
		}
	}

	sort.Slice(items, func(i, j int) bool { return items[i].CreatedAt.After(items[j].CreatedAt) })
	return items, nil
}

func resolveOwnerAttribution(ns string, owners []metav1.OwnerReference, rsToDeploy map[string]string, attrMap map[string]*store.ResourceAttribution) *store.ResourceAttribution {
	for _, ref := range owners {
		switch ref.Kind {
		case "ReplicaSet":
			if depName, ok := rsToDeploy[ns+"/"+ref.Name]; ok {
				if a := attrMap[fmt.Sprintf("%s/apps/deployments/%s", ns, depName)]; a != nil {
					return a
				}
			}
		case "Deployment":
			if a := attrMap[fmt.Sprintf("%s/apps/deployments/%s", ns, ref.Name)]; a != nil {
				return a
			}
		case "StatefulSet":
			if a := attrMap[fmt.Sprintf("%s/apps/statefulsets/%s", ns, ref.Name)]; a != nil {
				return a
			}
		case "DaemonSet":
			if a := attrMap[fmt.Sprintf("%s/apps/daemonsets/%s", ns, ref.Name)]; a != nil {
				return a
			}
		case "Job":
			if a := attrMap[fmt.Sprintf("%s/batch/jobs/%s", ns, ref.Name)]; a != nil {
				return a
			}
		case "CronJob":
			if a := attrMap[fmt.Sprintf("%s/batch/cronjobs/%s", ns, ref.Name)]; a != nil {
				return a
			}
		}
	}
	return nil
}

func (m *Manager) GetPodLogs(ctx context.Context, c *store.Cluster, namespace, podName, container string, tailLines int64) (string, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return "", err
	}
	if tailLines <= 0 || tailLines > 1000 {
		tailLines = 200
	}
	stream, err := cc.Clientset.CoreV1().Pods(namespace).GetLogs(podName, &corev1.PodLogOptions{
		Container: container,
		TailLines: &tailLines,
	}).Stream(ctx)
	if err != nil {
		return "", err
	}
	defer stream.Close()
	b, err := io.ReadAll(io.LimitReader(stream, 512*1024))
	if err != nil {
		return "", err
	}
	// v1.0 Security: scrub all Space Vault secret plaintext values from Pod logs before returning
	return m.RedactSpaceSecrets(ctx, c, namespace, string(b)), nil
}

// RenderUserKubeconfig builds a clean scoped kubeconfig pointing to KubeBerth's K8s API Proxy.
// On HTTPS, kubectl sends the Bearer token in Authorization header; on plain HTTP, modern
// kubectl/client-go strips Authorization headers, so we transparently embed the token prefix route.
func RenderUserKubeconfig(publicServerURL, clusterID, clusterName, namespace, username, rawToken string, publicCA ...[]byte) (string, error) {
	base := strings.TrimRight(publicServerURL, "/")
	isHTTPS := strings.HasPrefix(base, "https://")
	proxyServer := fmt.Sprintf("%s/k8s-proxy/%s", base, clusterID)
	if !isHTTPS {
		proxyServer = fmt.Sprintf("%s/k8s-proxy/%s/t/%s", base, clusterID, rawToken)
	}
	ctxName := fmt.Sprintf("kb-%s-%s", sanitizeName(clusterName), sanitizeName(namespace))
	userName := fmt.Sprintf("kb-%s", sanitizeName(username))

	clusterObj := map[string]any{
		"server": proxyServer,
	}
	if isHTTPS {
		if len(publicCA) > 0 && len(publicCA[0]) > 0 {
			clusterObj["certificate-authority-data"] = base64.StdEncoding.EncodeToString(publicCA[0])
		}
	}

	kubeCfg := map[string]any{
		"apiVersion": "v1",
		"kind":       "Config",
		"clusters": []map[string]any{
			{"name": clusterName, "cluster": clusterObj},
		},
		"contexts": []map[string]any{
			{
				"name": ctxName,
				"context": map[string]any{
					"cluster":   clusterName,
					"namespace": namespace,
					"user":      userName,
				},
			},
		},
		"current-context": ctxName,
		"users": []map[string]any{
			{
				"name": userName,
				"user": map[string]any{"token": rawToken},
			},
		},
	}
	b, err := yaml.Marshal(kubeCfg)
	if err != nil {
		return "", err
	}
	if !isHTTPS {
		return "# HTTP compatibility: credentials are sent in clear text. The server URL is sensitive; never log or share it. Prefer HTTPS.\n" + string(b), nil
	}
	return string(b), nil
}

func extractImages(containers []corev1.Container) []string {
	imgs := make([]string, 0, len(containers))
	for _, c := range containers {
		imgs = append(imgs, c.Image)
	}
	return imgs
}

func sanitizeLabel(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.' {
			b.WriteRune(r)
		} else {
			b.WriteByte('-')
		}
	}
	out := strings.Trim(b.String(), "-_.")
	if out == "" {
		return "default"
	}
	if len(out) > 63 {
		out = out[:63]
	}
	return out
}

func SanitizeName(s string) string {
	return sanitizeName(s)
}

func sanitizeName(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' {
			b.WriteRune(r)
		} else {
			b.WriteByte('-')
		}
	}
	out := strings.Trim(b.String(), "-")
	if out == "" {
		return "default"
	}
	if len(out) > 48 {
		out = out[:48]
	}
	return out
}
