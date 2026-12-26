package k8s

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/kubeberth/kubeberth/internal/store"
	appsv1 "k8s.io/api/apps/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/validation"
	"k8s.io/client-go/kubernetes"
)

// ProductionWorkload deliberately omits environment variables and raw PodSpecs.
type ProductionWorkload struct {
	Kind            string   `json:"kind"`
	Name            string   `json:"name"`
	Images          []string `json:"images"`
	Desired         int32    `json:"desired"`
	Ready           int32    `json:"ready"`
	Updated         int32    `json:"updated"`
	Available       int32    `json:"available"`
	Generation      int64    `json:"generation"`
	Observed        int64    `json:"observedGeneration"`
	Status          string   `json:"status"`
	ManagedBy       string   `json:"managedBy,omitempty"`
	RestartBlocked  string   `json:"restartBlocked,omitempty"`
	UID             string   `json:"-"`
	ResourceVersion string   `json:"-"`
}

// ReviewVersion tracks the object and its desired state. Do not bind a
// review to controller status writes. The actual patch still uses the current
// resourceVersion, so a concurrent mutation cannot be silently overwritten.
func (w ProductionWorkload) ReviewVersion() string {
	if w.UID == "" || w.Generation <= 0 {
		return "revision:" + w.ResourceVersion
	}
	return fmt.Sprintf("%s/%d", w.UID, w.Generation)
}

func workload(obj metav1.Object) ProductionWorkload {
	w := ProductionWorkload{Name: obj.GetName(), Generation: obj.GetGeneration(), UID: string(obj.GetUID()), ResourceVersion: obj.GetResourceVersion(), Desired: 1}
	if obj.GetLabels()["argocd.argoproj.io/instance"] != "" || obj.GetAnnotations()["argocd.argoproj.io/tracking-id"] != "" {
		w.ManagedBy = "Argo CD"
	}
	if obj.GetLabels()["kustomize.toolkit.fluxcd.io/name"] != "" || obj.GetLabels()["helm.toolkit.fluxcd.io/name"] != "" {
		w.ManagedBy = "Flux"
	}
	if owner := metav1.GetControllerOf(obj); owner != nil {
		w.ManagedBy = owner.Kind
	}
	switch d := obj.(type) {
	case *appsv1.Deployment:
		w.Kind = "Deployment"
		if d.Spec.Replicas != nil {
			w.Desired = *d.Spec.Replicas
		}
		w.Ready, w.Updated, w.Available, w.Observed = d.Status.ReadyReplicas, d.Status.UpdatedReplicas, d.Status.AvailableReplicas, d.Status.ObservedGeneration
		for _, c := range d.Spec.Template.Spec.Containers {
			w.Images = append(w.Images, c.Image)
		}
		if d.Spec.Paused {
			w.RestartBlocked = "paused"
		}
		if d.Spec.Strategy.Type == appsv1.RecreateDeploymentStrategyType {
			w.RestartBlocked = "recreate"
		}
	case *appsv1.StatefulSet:
		w.Kind = "StatefulSet"
		if d.Spec.Replicas != nil {
			w.Desired = *d.Spec.Replicas
		}
		w.Ready, w.Updated, w.Available, w.Observed = d.Status.ReadyReplicas, d.Status.UpdatedReplicas, d.Status.AvailableReplicas, d.Status.ObservedGeneration
		for _, c := range d.Spec.Template.Spec.Containers {
			w.Images = append(w.Images, c.Image)
		}
		if d.Spec.UpdateStrategy.Type == appsv1.OnDeleteStatefulSetStrategyType ||
			(d.Spec.UpdateStrategy.RollingUpdate != nil && d.Spec.UpdateStrategy.RollingUpdate.Partition != nil && *d.Spec.UpdateStrategy.RollingUpdate.Partition > 0) {
			w.RestartBlocked = "manual"
		}
	}
	switch {
	case w.Desired == 0:
		w.Status = "stopped"
	case w.Observed < w.Generation || w.Updated != w.Desired:
		w.Status = "updating"
	case w.Ready != w.Desired || w.Available != w.Desired:
		w.Status = "not_ready"
	default:
		w.Status = "ready"
	}
	return w
}

func (m *Manager) ProductionWorkloads(ctx context.Context, c *store.Cluster, ns string) ([]ProductionWorkload, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return nil, err
	}
	ds, err := cc.Clientset.AppsV1().Deployments(ns).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}
	sets, err := cc.Clientset.AppsV1().StatefulSets(ns).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}
	ws := make([]ProductionWorkload, 0, len(ds.Items)+len(sets.Items))
	for i := range ds.Items {
		ws = append(ws, workload(&ds.Items[i]))
	}
	for i := range sets.Items {
		ws = append(ws, workload(&sets.Items[i]))
	}
	sort.Slice(ws, func(i, j int) bool { return ws[i].Kind+"/"+ws[i].Name < ws[j].Kind+"/"+ws[j].Name })
	return ws, nil
}

func currentWorkload(ctx context.Context, k kubernetes.Interface, ns, kind, name string) (ProductionWorkload, error) {
	if len(validation.IsDNS1123Subdomain(name)) != 0 {
		return ProductionWorkload{}, errors.New("invalid workload name")
	}
	switch kind {
	case "Deployment":
		d, err := k.AppsV1().Deployments(ns).Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			return ProductionWorkload{}, err
		}
		return workload(d), nil
	case "StatefulSet":
		d, err := k.AppsV1().StatefulSets(ns).Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			return ProductionWorkload{}, err
		}
		return workload(d), nil
	}
	return ProductionWorkload{}, errors.New("unsupported workload kind")
}

func checkReplicaOwner(ctx context.Context, k kubernetes.Interface, ns, kind, name string) error {
	hpas, err := k.AutoscalingV2().HorizontalPodAutoscalers(ns).List(ctx, metav1.ListOptions{})
	if err != nil {
		return errors.New("cannot verify autoscaler ownership")
	}
	for _, h := range hpas.Items {
		if h.Spec.ScaleTargetRef.Name == name && strings.EqualFold(h.Spec.ScaleTargetRef.Kind, kind) {
			return errors.New("replicas are managed by an autoscaler")
		}
	}
	return nil
}

// InspectWorkloadChange must also run under the cluster operation lock just before
// applying. Last-second concurrent edits are rejected by metadata.resourceVersion.
func (m *Manager) InspectWorkloadChange(ctx context.Context, c *store.Cluster, sp *store.Space, change store.ProductionChange) (ProductionWorkload, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return ProductionWorkload{}, err
	}
	w, err := currentWorkload(ctx, cc.Clientset, sp.Namespace, change.Kind, change.Name)
	if err != nil {
		return w, err
	}
	if w.ResourceVersion == "" || w.UID == "" {
		return w, errors.New("missing workload identity")
	}
	if w.ManagedBy != "" {
		return w, errors.New("workload is managed by an external controller")
	}
	switch change.Action {
	case "restart":
		if w.Desired == 0 || w.RestartBlocked != "" {
			return w, errors.New("workload cannot be restarted using a rolling update")
		}
	case "scale":
		if change.Replicas < 1 || change.Replicas == w.Desired {
			return w, errors.New("choose a different positive replica count")
		}
		qc, qErr := m.CheckWorkloadScaleQuota(ctx, c, sp, w.Kind, w.Name, change.Replicas)
		if qErr != nil {
			return w, fmt.Errorf("cannot verify space quota: %w", qErr)
		}
		if qc != nil && !qc.Allowed {
			msg := strings.TrimSpace(qc.Summary)
			if msg == "" {
				msg = "replica count exceeds space quota"
			}
			return w, errors.New(msg)
		}
		if err := checkReplicaOwner(ctx, cc.Clientset, sp.Namespace, w.Kind, w.Name); err != nil {
			return w, err
		}
	default:
		return w, errors.New("unsupported production change")
	}
	return w, nil
}

func (m *Manager) ApplyWorkloadChange(ctx context.Context, c *store.Cluster, ns string, w ProductionWorkload, change store.ProductionChange) (ProductionWorkload, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return w, err
	}
	var spec map[string]any
	switch change.Action {
	case "restart":
		annotations := map[string]string{"kubectl.kubernetes.io/restartedAt": time.Now().UTC().Format(time.RFC3339Nano)}
		spec = map[string]any{"template": map[string]any{"metadata": map[string]any{"annotations": annotations}}}
	case "scale":
		spec = map[string]any{"replicas": change.Replicas}
	default:
		return w, errors.New("unsupported change")
	}
	patch, err := json.Marshal(map[string]any{"metadata": map[string]string{"resourceVersion": w.ResourceVersion}, "spec": spec})
	if err != nil {
		return w, err
	}
	switch w.Kind {
	case "Deployment":
		d, err := cc.Clientset.AppsV1().Deployments(ns).Patch(ctx, w.Name, types.MergePatchType, patch, metav1.PatchOptions{})
		if err != nil {
			return w, err
		}
		return workload(d), nil
	case "StatefulSet":
		d, err := cc.Clientset.AppsV1().StatefulSets(ns).Patch(ctx, w.Name, types.MergePatchType, patch, metav1.PatchOptions{})
		if err != nil {
			return w, err
		}
		return workload(d), nil
	}
	return w, fmt.Errorf("unsupported workload %q", w.Kind)
}

// ObjectVersions binds a restore preview to exactly the set of objects reviewed.
// An absent object is expected to be created and cannot overwrite a later creation.
func (m *Manager) ObjectVersions(ctx context.Context, c *store.Cluster, ns string, objects []string) (map[string]string, error) {
	cc, err := m.GetClient(c)
	if err != nil {
		return nil, err
	}
	versions := make(map[string]string, len(objects))
	for _, id := range objects {
		kind, name, _ := strings.Cut(id, "/")
		if len(validation.IsDNS1123Subdomain(name)) != 0 {
			return nil, errors.New("invalid snapshot object name")
		}
		var obj metav1.Object
		switch kind {
		case "Deployment", "StatefulSet":
			w, getErr := currentWorkload(ctx, cc.Clientset, ns, kind, name)
			if apierrors.IsNotFound(getErr) {
				versions[id] = ""
				continue
			}
			if getErr != nil {
				return nil, getErr
			}
			if w.ManagedBy != "" {
				return nil, errors.New("snapshot includes an externally managed workload")
			}
			if err := checkReplicaOwner(ctx, cc.Clientset, ns, kind, name); err != nil {
				return nil, err
			}
			versions[id] = w.ReviewVersion()
			continue
		case "ConfigMap":
			obj, err = cc.Clientset.CoreV1().ConfigMaps(ns).Get(ctx, name, metav1.GetOptions{})
		case "Service":
			obj, err = cc.Clientset.CoreV1().Services(ns).Get(ctx, name, metav1.GetOptions{})
		default:
			return nil, errors.New("unsupported snapshot resource")
		}
		if apierrors.IsNotFound(err) {
			versions[id] = ""
			continue
		}
		if err != nil {
			return nil, err
		}
		versions[id] = obj.GetResourceVersion()
	}
	return versions, nil
}
