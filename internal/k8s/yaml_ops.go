package k8s

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/kubeberth/kubeberth/internal/provider"
	"github.com/kubeberth/kubeberth/internal/store"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"
	"sigs.k8s.io/yaml"
)

const MaxEditableYAMLBytes = 128 * 1024

var (
	ErrYAMLForbidden = errors.New("forbidden resource kind")
	ErrYAMLConflict  = errors.New("resource conflict")
	ErrYAMLNotFound  = errors.New("resource not found")
	ErrYAMLInvalid   = errors.New("invalid yaml")
)

type EditableResourceSpec struct {
	Kind       string
	APIVersion string
	GVR        schema.GroupVersionResource
	ReadOnly   bool
}

var editableResourceSpecs = []EditableResourceSpec{
	{Kind: "Deployment", APIVersion: "apps/v1", GVR: schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}},
	{Kind: "StatefulSet", APIVersion: "apps/v1", GVR: schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "statefulsets"}},
	{Kind: "DaemonSet", APIVersion: "apps/v1", GVR: schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "daemonsets"}},
	{Kind: "Job", APIVersion: "batch/v1", GVR: schema.GroupVersionResource{Group: "batch", Version: "v1", Resource: "jobs"}},
	{Kind: "CronJob", APIVersion: "batch/v1", GVR: schema.GroupVersionResource{Group: "batch", Version: "v1", Resource: "cronjobs"}},
	{Kind: "HorizontalPodAutoscaler", APIVersion: "autoscaling/v2", GVR: schema.GroupVersionResource{Group: "autoscaling", Version: "v2", Resource: "horizontalpodautoscalers"}},
	{Kind: "PodDisruptionBudget", APIVersion: "policy/v1", GVR: schema.GroupVersionResource{Group: "policy", Version: "v1", Resource: "poddisruptionbudgets"}},
	{Kind: "Pod", APIVersion: "v1", GVR: schema.GroupVersionResource{Group: "", Version: "v1", Resource: "pods"}, ReadOnly: true},
	{Kind: "Service", APIVersion: "v1", GVR: schema.GroupVersionResource{Group: "", Version: "v1", Resource: "services"}},
	{Kind: "HTTPRoute", APIVersion: "gateway.networking.k8s.io/v1", GVR: provider.GVRHTTPRoute},
	{Kind: "TCPRoute", APIVersion: "gateway.networking.k8s.io/v1alpha2", GVR: provider.GVRTCPRoute},
	{Kind: "NetworkPolicy", APIVersion: "networking.k8s.io/v1", GVR: schema.GroupVersionResource{Group: "networking.k8s.io", Version: "v1", Resource: "networkpolicies"}},
	{Kind: "ConfigMap", APIVersion: "v1", GVR: schema.GroupVersionResource{Group: "", Version: "v1", Resource: "configmaps"}},
	{Kind: "PersistentVolumeClaim", APIVersion: "v1", GVR: schema.GroupVersionResource{Group: "", Version: "v1", Resource: "persistentvolumeclaims"}},
	{Kind: "ServiceAccount", APIVersion: "v1", GVR: schema.GroupVersionResource{Group: "", Version: "v1", Resource: "serviceaccounts"}},
	{Kind: "ResourceQuota", APIVersion: "v1", GVR: schema.GroupVersionResource{Group: "", Version: "v1", Resource: "resourcequotas"}, ReadOnly: true},
	{Kind: "LimitRange", APIVersion: "v1", GVR: schema.GroupVersionResource{Group: "", Version: "v1", Resource: "limitranges"}, ReadOnly: true},
}

var readOnlyLegacyIngressSpec = EditableResourceSpec{
	Kind:       "Ingress",
	APIVersion: "networking.k8s.io/v1",
	GVR:        schema.GroupVersionResource{Group: "networking.k8s.io", Version: "v1", Resource: "ingresses"},
	ReadOnly:   true,
}

func isIngressObjectKind(kind string) bool {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "ingress", "ingresses", "ingressclass", "ingressclasses", "ingresslist", "ingressclasslist":
		return true
	}
	return false
}

// ErrIngressProhibitedMessage is returned when any caller attempts to create, update, delete, or restore Ingress/IngressClass.
const ErrIngressProhibitedMessage = "Kubernetes Ingress and IngressClass management is disabled platform-wide; existing resources are read-only only. Submit a Gateway API route request (HTTPRoute/TCPRoute) instead."

// LookupEditableResource resolves an allowlisted namespace-scoped Kubernetes resource kind.
// Secrets, Ingress/IngressClass, and cluster/RBAC objects are explicitly rejected.
func LookupEditableResource(kind string) (EditableResourceSpec, error) {
	k := strings.ToLower(strings.TrimSpace(kind))
	if k == "secret" || k == "secrets" {
		return EditableResourceSpec{}, fmt.Errorf("%w: secrets must be managed through Secret Vault", ErrYAMLForbidden)
	}
	if isIngressObjectKind(k) {
		return EditableResourceSpec{}, fmt.Errorf("%w: %s", ErrYAMLForbidden, ErrIngressProhibitedMessage)
	}
	for _, spec := range editableResourceSpecs {
		if strings.ToLower(spec.Kind) == k || strings.ToLower(spec.GVR.Resource) == k {
			return spec, nil
		}
	}
	return EditableResourceSpec{}, fmt.Errorf("%w: unsupported or restricted resource kind %q", ErrYAMLForbidden, strings.TrimSpace(kind))
}

type ParsedYAMLObject struct {
	Spec      EditableResourceSpec
	Name      string
	Namespace string
	Object    *unstructured.Unstructured
	CleanYAML string
}

type HPAFormSpec struct {
	TargetKind   string `json:"targetKind"`
	TargetName   string `json:"targetName"`
	MinReplicas  int64  `json:"minReplicas"`
	MaxReplicas  int64  `json:"maxReplicas"`
	TargetCPU    int64  `json:"targetCpu,omitempty"`
	TargetMemory int64  `json:"targetMemory,omitempty"`
}

type ResourceYAMLDetail struct {
	Kind                 string            `json:"kind"`
	APIVersion           string            `json:"apiVersion"`
	Name                 string            `json:"name"`
	Namespace            string            `json:"namespace"`
	ResourceVersion      string            `json:"resourceVersion"`
	YAML                 string            `json:"yaml"`
	ReadOnly             bool              `json:"readOnly"`
	ManagedBy            string            `json:"managedBy,omitempty"`
	ConfigMapData        map[string]string `json:"configMapData,omitempty"`
	ConfigMapLabels      map[string]string `json:"configMapLabels,omitempty"`
	ConfigMapAnnotations map[string]string `json:"configMapAnnotations,omitempty"`
	HPASpec              *HPAFormSpec      `json:"hpaSpec,omitempty"`
}

type ApplyResourceResult struct {
	Action          string `json:"action"` // create | update
	Kind            string `json:"kind"`
	APIGroup        string `json:"apiGroup"`
	Resource        string `json:"resource"`
	Name            string `json:"name"`
	Namespace       string `json:"namespace"`
	ResourceVersion string `json:"resourceVersion"`
	YAML            string `json:"yaml"`
}

func splitEditableYAMLDocs(raw string) []string {
	lines := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	var docs []string
	var cur []string
	flush := func() {
		doc := strings.TrimSpace(strings.Join(cur, "\n"))
		if doc != "" {
			// Skip comment-only chunks.
			hasContent := false
			for _, ln := range strings.Split(doc, "\n") {
				t := strings.TrimSpace(ln)
				if t != "" && !strings.HasPrefix(t, "#") {
					hasContent = true
					break
				}
			}
			if hasContent {
				docs = append(docs, doc)
			}
		}
		cur = nil
	}
	for _, ln := range lines {
		if strings.TrimSpace(ln) == "---" {
			flush()
			continue
		}
		cur = append(cur, ln)
	}
	flush()
	return docs
}

func cleanUnstructuredForYAML(src *unstructured.Unstructured) (*unstructured.Unstructured, string, error) {
	cp := src.DeepCopy()
	delete(cp.Object, "status")
	if meta, ok := cp.Object["metadata"].(map[string]any); ok {
		delete(meta, "managedFields")
		delete(meta, "uid")
		delete(meta, "resourceVersion")
		delete(meta, "generation")
		delete(meta, "creationTimestamp")
		delete(meta, "selfLink")
		if ann, ok := meta["annotations"].(map[string]any); ok {
			delete(ann, "kubectl.kubernetes.io/last-applied-configuration")
			if len(ann) == 0 {
				delete(meta, "annotations")
			}
		}
	}
	b, err := yaml.Marshal(cp.Object)
	if err != nil {
		return nil, "", err
	}
	return cp, strings.TrimSpace(string(b)) + "\n", nil
}

func detectManagedBy(u *unstructured.Unstructured) string {
	labels := u.GetLabels()
	ann := u.GetAnnotations()
	if labels["argocd.argoproj.io/instance"] != "" || ann["argocd.argoproj.io/tracking-id"] != "" {
		return "Argo CD"
	}
	if labels["kustomize.toolkit.fluxcd.io/name"] != "" || labels["helm.toolkit.fluxcd.io/name"] != "" {
		return "Flux"
	}
	if owner := metav1.GetControllerOf(u); owner != nil {
		return owner.Kind + "/" + owner.Name
	}
	return ""
}

// ParseAndValidateYAML validates a single-document Kubernetes YAML manifest scoped to one space namespace.
func ParseAndValidateYAML(namespace, rawYAML string) (*ParsedYAMLObject, error) {
	trimmed := strings.TrimSpace(rawYAML)
	if trimmed == "" {
		return nil, fmt.Errorf("%w: yaml content is required", ErrYAMLInvalid)
	}
	if len(rawYAML) > MaxEditableYAMLBytes {
		return nil, fmt.Errorf("%w: yaml exceeds maximum size of 128KiB", ErrYAMLInvalid)
	}
	docs := splitEditableYAMLDocs(trimmed)
	if len(docs) == 0 {
		return nil, fmt.Errorf("%w: yaml contains no resource definition", ErrYAMLInvalid)
	}
	if len(docs) > 1 {
		return nil, fmt.Errorf("%w: please edit or create one Kubernetes resource per YAML submission", ErrYAMLInvalid)
	}

	jsonBytes, err := yaml.YAMLToJSON([]byte(docs[0]))
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrYAMLInvalid, err)
	}
	var objMap map[string]any
	if err := json.Unmarshal(jsonBytes, &objMap); err != nil || objMap == nil {
		return nil, fmt.Errorf("%w: yaml must decode to a Kubernetes object", ErrYAMLInvalid)
	}
	u := &unstructured.Unstructured{Object: objMap}
	kind := strings.TrimSpace(u.GetKind())
	if kind == "" {
		return nil, fmt.Errorf("%w: missing required field kind", ErrYAMLInvalid)
	}
	spec, err := LookupEditableResource(kind)
	if err != nil {
		return nil, err
	}
	if spec.ReadOnly {
		return nil, fmt.Errorf("%w: %s spec is immutable; edit its Deployment/StatefulSet instead or delete the Pod to recreate", ErrYAMLInvalid, spec.Kind)
	}
	name := strings.TrimSpace(u.GetName())
	if name == "" || len(name) > 253 || strings.ContainsAny(name, " \t\r\n/") {
		return nil, fmt.Errorf("%w: invalid metadata.name", ErrYAMLInvalid)
	}
	if spec.Kind == "ConfigMap" && name == "kube-root-ca.crt" {
		return nil, fmt.Errorf("%w: system configmap kube-root-ca.crt is protected", ErrYAMLForbidden)
	}
	ns := strings.TrimSpace(u.GetNamespace())
	if ns != "" && ns != namespace {
		return nil, fmt.Errorf("%w: yaml metadata.namespace (%s) does not match space namespace (%s)", ErrYAMLInvalid, ns, namespace)
	}
	u.SetKind(spec.Kind)
	if strings.TrimSpace(u.GetAPIVersion()) == "" {
		u.SetAPIVersion(spec.APIVersion)
	}
	u.SetNamespace(namespace)

	cleaned, cleanYAML, err := cleanUnstructuredForYAML(u)
	if err != nil {
		return nil, fmt.Errorf("%w: failed to serialize clean yaml: %v", ErrYAMLInvalid, err)
	}
	return &ParsedYAMLObject{
		Spec:      spec,
		Name:      name,
		Namespace: namespace,
		Object:    cleaned,
		CleanYAML: cleanYAML,
	}, nil
}

// GetResourceYAML fetches one live allowlisted Kubernetes resource as clean editable YAML.
func (m *Manager) GetResourceYAML(ctx context.Context, c *store.Cluster, namespace, kind, name string) (*ResourceYAMLDetail, error) {
	var spec EditableResourceSpec
	var err error
	k := strings.ToLower(strings.TrimSpace(kind))
	if k == "ingress" || k == "ingresses" {
		// Read-only inspection of existing legacy Ingress resources remains allowed.
		spec = readOnlyLegacyIngressSpec
	} else {
		spec, err = LookupEditableResource(kind)
		if err != nil {
			return nil, err
		}
	}
	name = strings.TrimSpace(name)
	if name == "" {
		return nil, fmt.Errorf("%w: resource name is required", ErrYAMLInvalid)
	}
	cc, err := m.GetClient(c)
	if err != nil {
		return nil, err
	}
	dyn, err := dynamic.NewForConfig(cc.RestConfig)
	if err != nil {
		return nil, err
	}
	live, err := dyn.Resource(spec.GVR).Namespace(namespace).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		if apierrors.IsNotFound(err) {
			return nil, fmt.Errorf("%w: %s/%s not found", ErrYAMLNotFound, spec.Kind, name)
		}
		return nil, err
	}
	if live.GetAPIVersion() == "" {
		live.SetAPIVersion(spec.APIVersion)
	}
	if live.GetKind() == "" {
		live.SetKind(spec.Kind)
	}
	_, cleanYAML, err := cleanUnstructuredForYAML(live)
	if err != nil {
		return nil, err
	}
	detail := &ResourceYAMLDetail{
		Kind:            spec.Kind,
		APIVersion:      live.GetAPIVersion(),
		Name:            live.GetName(),
		Namespace:       namespace,
		ResourceVersion: live.GetResourceVersion(),
		YAML:            cleanYAML,
		ReadOnly:        spec.ReadOnly || (spec.Kind == "ConfigMap" && live.GetName() == "kube-root-ca.crt"),
		ManagedBy:       detectManagedBy(live),
	}
	if spec.Kind == "ConfigMap" {
		dataMap := map[string]string{}
		if rawData, found, _ := unstructured.NestedMap(live.Object, "data"); found {
			for k, v := range rawData {
				if s, ok := v.(string); ok {
					dataMap[k] = s
				}
			}
		}
		detail.ConfigMapData = dataMap
		if lbls := live.GetLabels(); len(lbls) > 0 {
			detail.ConfigMapLabels = lbls
		}
		if ann := live.GetAnnotations(); len(ann) > 0 {
			cleanAnn := map[string]string{}
			for k, v := range ann {
				if k != "kubectl.kubernetes.io/last-applied-configuration" {
					cleanAnn[k] = v
				}
			}
			if len(cleanAnn) > 0 {
				detail.ConfigMapAnnotations = cleanAnn
			}
		}
	}
	if spec.Kind == "HorizontalPodAutoscaler" {
		hpa := &HPAFormSpec{TargetKind: "Deployment", MinReplicas: 1, MaxReplicas: 5}
		if tk, ok, _ := unstructured.NestedString(live.Object, "spec", "scaleTargetRef", "kind"); ok && tk != "" {
			hpa.TargetKind = tk
		}
		if tn, ok, _ := unstructured.NestedString(live.Object, "spec", "scaleTargetRef", "name"); ok {
			hpa.TargetName = tn
		}
		if mn, ok, _ := unstructured.NestedInt64(live.Object, "spec", "minReplicas"); ok {
			hpa.MinReplicas = mn
		}
		if mx, ok, _ := unstructured.NestedInt64(live.Object, "spec", "maxReplicas"); ok {
			hpa.MaxReplicas = mx
		}
		if metrics, ok, _ := unstructured.NestedSlice(live.Object, "spec", "metrics"); ok {
			for _, rawM := range metrics {
				mm, ok := rawM.(map[string]any)
				if !ok {
					continue
				}
				resName, _, _ := unstructured.NestedString(mm, "resource", "name")
				avgUtil, hasAvg, _ := unstructured.NestedInt64(mm, "resource", "target", "averageUtilization")
				if hasAvg {
					if resName == "cpu" {
						hpa.TargetCPU = avgUtil
					} else if resName == "memory" {
						hpa.TargetMemory = avgUtil
					}
				}
			}
		}
		detail.HPASpec = hpa
	}
	return detail, nil
}

// ApplyResourceYAML creates or updates one allowlisted Kubernetes object inside namespace.
func (m *Manager) ApplyResourceYAML(ctx context.Context, c *store.Cluster, namespace, rawYAML, expectedRV string, allowCreate bool) (*ApplyResourceResult, error) {
	parsed, err := ParseAndValidateYAML(namespace, rawYAML)
	if err != nil {
		return nil, err
	}
	cc, err := m.GetClient(c)
	if err != nil {
		return nil, err
	}
	dyn, err := dynamic.NewForConfig(cc.RestConfig)
	if err != nil {
		return nil, err
	}
	resClient := dyn.Resource(parsed.Spec.GVR).Namespace(namespace)
	prev, err := resClient.Get(ctx, parsed.Name, metav1.GetOptions{})
	if err != nil {
		if !apierrors.IsNotFound(err) {
			return nil, err
		}
		if !allowCreate {
			return nil, fmt.Errorf("%w: %s/%s not found", ErrYAMLNotFound, parsed.Spec.Kind, parsed.Name)
		}
		if expectedRV != "" {
			return nil, fmt.Errorf("%w: target resource disappeared; reload and review again", ErrYAMLConflict)
		}
		created, createErr := resClient.Create(ctx, parsed.Object, metav1.CreateOptions{})
		if createErr != nil {
			return nil, createErr
		}
		_, cleanYAML, _ := cleanUnstructuredForYAML(created)
		return &ApplyResourceResult{
			Action:          "create",
			Kind:            parsed.Spec.Kind,
			APIGroup:        parsed.Spec.GVR.Group,
			Resource:        parsed.Spec.GVR.Resource,
			Name:            created.GetName(),
			Namespace:       namespace,
			ResourceVersion: created.GetResourceVersion(),
			YAML:            cleanYAML,
		}, nil
	}

	if expectedRV != "" && prev.GetResourceVersion() != expectedRV {
		return nil, fmt.Errorf("%w: target changed concurrently; reload and review again", ErrYAMLConflict)
	}

	target := parsed.Object.DeepCopy()
	target.SetResourceVersion(prev.GetResourceVersion())

	// Preserve immutable ClusterIP fields when editing a Service YAML.
	if parsed.Spec.Kind == "Service" {
		if prevSpec, ok := prev.Object["spec"].(map[string]any); ok {
			if newSpec, ok := target.Object["spec"].(map[string]any); ok {
				if cur, _ := newSpec["clusterIP"].(string); strings.TrimSpace(cur) == "" {
					if prevIP, ok := prevSpec["clusterIP"]; ok {
						newSpec["clusterIP"] = prevIP
					}
				}
				if _, has := newSpec["clusterIPs"]; !has {
					if prevIPs, ok := prevSpec["clusterIPs"]; ok {
						newSpec["clusterIPs"] = prevIPs
					}
				}
			}
		}
	}

	updated, err := resClient.Update(ctx, target, metav1.UpdateOptions{})
	if err != nil {
		if apierrors.IsConflict(err) {
			return nil, fmt.Errorf("%w: %v", ErrYAMLConflict, err)
		}
		return nil, err
	}
	_, cleanYAML, _ := cleanUnstructuredForYAML(updated)
	return &ApplyResourceResult{
		Action:          "update",
		Kind:            parsed.Spec.Kind,
		APIGroup:        parsed.Spec.GVR.Group,
		Resource:        parsed.Spec.GVR.Resource,
		Name:            updated.GetName(),
		Namespace:       namespace,
		ResourceVersion: updated.GetResourceVersion(),
		YAML:            cleanYAML,
	}, nil
}

// DeleteResourceObject deletes one allowlisted Kubernetes object inside namespace.
func (m *Manager) DeleteResourceObject(ctx context.Context, c *store.Cluster, namespace, kind, name, expectedRV string) (EditableResourceSpec, error) {
	spec, err := LookupEditableResource(kind)
	if err != nil {
		return EditableResourceSpec{}, err
	}
	name = strings.TrimSpace(name)
	if name == "" {
		return EditableResourceSpec{}, fmt.Errorf("%w: resource name is required", ErrYAMLInvalid)
	}
	if spec.Kind == "ConfigMap" && name == "kube-root-ca.crt" {
		return EditableResourceSpec{}, fmt.Errorf("%w: system configmap kube-root-ca.crt is protected", ErrYAMLForbidden)
	}
	if spec.ReadOnly && spec.Kind != "Pod" {
		return EditableResourceSpec{}, fmt.Errorf("%w: %s is read-only and managed by space quota settings", ErrYAMLForbidden, spec.Kind)
	}
	if spec.Kind == "ServiceAccount" && name == "default" {
		return EditableResourceSpec{}, fmt.Errorf("%w: default ServiceAccount cannot be deleted", ErrYAMLForbidden)
	}
	cc, err := m.GetClient(c)
	if err != nil {
		return EditableResourceSpec{}, err
	}
	dyn, err := dynamic.NewForConfig(cc.RestConfig)
	if err != nil {
		return EditableResourceSpec{}, err
	}
	resClient := dyn.Resource(spec.GVR).Namespace(namespace)
	prev, err := resClient.Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		if apierrors.IsNotFound(err) {
			return EditableResourceSpec{}, fmt.Errorf("%w: %s/%s not found", ErrYAMLNotFound, spec.Kind, name)
		}
		return EditableResourceSpec{}, err
	}
	if expectedRV != "" && prev.GetResourceVersion() != expectedRV {
		return EditableResourceSpec{}, fmt.Errorf("%w: target changed concurrently; review again", ErrYAMLConflict)
	}
	if err := resClient.Delete(ctx, name, metav1.DeleteOptions{}); err != nil {
		return EditableResourceSpec{}, err
	}
	return spec, nil
}
