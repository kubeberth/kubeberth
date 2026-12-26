package k8s

import (
	"context"
	"errors"
	"fmt"
	"math"
	"sort"
	"strings"
	"time"

	"github.com/kubeberth/kubeberth/internal/store"
	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/intstr"
	"k8s.io/client-go/kubernetes"
	"sigs.k8s.io/yaml"
)

var ErrInvalidReleaseManifest = errors.New("invalid release manifest")

type WorkloadResourceDemand struct {
	Resource          string `json:"resource"`
	Action            string `json:"action"` // create | replace | existing | job
	Replicas          int32  `json:"replicas"`
	Containers        int    `json:"containers"`
	PerPodCPU         string `json:"perPodCpu"`
	PerPodMemory      string `json:"perPodMemory"`
	PerPodCPUMilli    int64  `json:"perPodCpuMilli"`
	PerPodMemoryBytes int64  `json:"perPodMemoryBytes"`
	TotalCPU          string `json:"totalCpu"`
	TotalMemory       string `json:"totalMemory"`
	TotalCPUMilli     int64  `json:"totalCpuMilli"`
	TotalMemoryBytes  int64  `json:"totalMemoryBytes"`
}

type QuotaDimensionCheck struct {
	Dimension string `json:"dimension"` // cpu | memory | requests.cpu | requests.memory | pods | storage
	Required  string `json:"required"`
	Limit     string `json:"limit"`
	Release   string `json:"release"`
	Retained  string `json:"retained"`
	Exceeded  bool   `json:"exceeded"`
	Reason    string `json:"reason,omitempty"`
}

type ReleaseQuotaCheck struct {
	Enforced          bool                     `json:"enforced"`
	Allowed           bool                     `json:"allowed"`
	LiveInspected     bool                     `json:"liveInspected"`
	ConfigOnly        bool                     `json:"configOnly,omitempty"`
	RequiredCPU       string                   `json:"requiredCpu"`
	RequiredMemory    string                   `json:"requiredMemory"`
	RequiredPods      int                      `json:"requiredPods"`
	RequiredStorage   string                   `json:"requiredStorage,omitempty"`
	LimitCPU          string                   `json:"limitCpu,omitempty"`
	LimitMemory       string                   `json:"limitMemory,omitempty"`
	LimitPods         int                      `json:"limitPods,omitempty"`
	LimitStorage      string                   `json:"limitStorage,omitempty"`
	ReplacedWorkloads []string                 `json:"replacedWorkloads,omitempty"`
	RetainedWorkloads []string                 `json:"retainedWorkloads,omitempty"`
	Workloads         []WorkloadResourceDemand `json:"workloads,omitempty"`
	Dimensions        []QuotaDimensionCheck    `json:"dimensions,omitempty"`
	Reasons           []string                 `json:"reasons,omitempty"`
	Warnings          []string                 `json:"warnings,omitempty"`
	Summary           string                   `json:"summary,omitempty"`
}

type stsVolumeTemplate struct {
	Name string
	Size resource.Quantity
}

type parsedWorkloadSpec struct {
	Kind           string
	Name           string
	Key            string
	Replicas       int32
	PodSpec        corev1.PodSpec
	Rolling        bool
	MaxSurge       *intstr.IntOrString
	MaxUnavailable *intstr.IntOrString
	VCTemplates    []stsVolumeTemplate
}

type parsedJobSpec struct {
	Name        string
	Parallelism int32
	PodSpec     corev1.PodSpec
}

func (m *Manager) HasRegisteredClient(clusterID string) bool {
	if m == nil || clusterID == "" {
		return false
	}
	m.mu.RLock()
	_, ok := m.clients[clusterID]
	m.mu.RUnlock()
	return ok
}

func HasEnforcedSpaceQuota(q store.ResourceQuotaSpec) bool {
	if q.MaxPods > 0 {
		return true
	}
	for _, raw := range []string{q.CPULimit, q.MemoryLimit, q.StorageLimit} {
		raw = strings.TrimSpace(raw)
		if raw == "" || raw == "0" {
			continue
		}
		if qty, err := resource.ParseQuantity(raw); err == nil && qty.Sign() > 0 {
			return true
		}
	}
	return false
}

func parsePositiveQty(raw string) (resource.Quantity, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "0" {
		return resource.Quantity{}, false
	}
	q, err := resource.ParseQuantity(raw)
	if err != nil || q.Sign() <= 0 {
		return resource.Quantity{}, false
	}
	return q, true
}

func minPositiveQty(a resource.Quantity, hasA bool, b resource.Quantity, hasB bool) (resource.Quantity, bool) {
	switch {
	case hasA && hasB:
		if b.Cmp(a) < 0 {
			return b.DeepCopy(), true
		}
		return a.DeepCopy(), true
	case hasA:
		return a.DeepCopy(), true
	case hasB:
		return b.DeepCopy(), true
	default:
		return resource.Quantity{}, false
	}
}

func formatCPUMilli(milli int64) string {
	return fmt.Sprintf("%dm", milli)
}

func formatMemoryBytes(b int64) string {
	if b <= 0 {
		return "0Mi"
	}
	const gi = 1024 * 1024 * 1024
	const mi = 1024 * 1024
	if b%gi == 0 {
		return fmt.Sprintf("%dGi", b/gi)
	}
	if b%mi == 0 {
		return fmt.Sprintf("%dMi", b/mi)
	}
	q := resource.NewQuantity(b, resource.BinarySI)
	return q.String()
}

// parseRenderedReleaseSpecs extracts workload, migration Job, and PVC specs from renderedYAML.
// Duplicate Kind/Name entries in multi-doc YAML are deduplicated with last-manifest-wins semantics
// matching sequential upsert behavior in DeployReleaseToSpace.
func parseRenderedReleaseSpecs(renderedYAML string) ([]parsedWorkloadSpec, []parsedJobSpec, map[string]resource.Quantity, error) {
	docs := splitYAMLDocs(renderedYAML)
	var workloads []parsedWorkloadSpec
	workloadIndex := map[string]int{}
	var jobs []parsedJobSpec
	jobIndex := map[string]int{}
	pvcs := map[string]resource.Quantity{}

	upsertWorkload := func(spec parsedWorkloadSpec) {
		if idx, exists := workloadIndex[spec.Key]; exists {
			workloads[idx] = spec
			return
		}
		workloadIndex[spec.Key] = len(workloads)
		workloads = append(workloads, spec)
	}

	for _, doc := range docs {
		kind, name := extractKindName(doc)
		if kind == "" || name == "" {
			continue
		}
		switch kind {
		case "Deployment":
			var d appsv1.Deployment
			if err := yaml.Unmarshal([]byte(doc), &d); err != nil {
				return nil, nil, nil, fmt.Errorf("%w: parse Deployment/%s: %v", ErrInvalidReleaseManifest, name, err)
			}
			rep := int32(1)
			if d.Spec.Replicas != nil {
				rep = *d.Spec.Replicas
			}
			rolling := d.Spec.Strategy.Type == "" || d.Spec.Strategy.Type == appsv1.RollingUpdateDeploymentStrategyType
			var maxSurge, maxUnavail *intstr.IntOrString
			if d.Spec.Strategy.RollingUpdate != nil {
				maxSurge = d.Spec.Strategy.RollingUpdate.MaxSurge
				maxUnavail = d.Spec.Strategy.RollingUpdate.MaxUnavailable
			}
			upsertWorkload(parsedWorkloadSpec{
				Kind:           "Deployment",
				Name:           name,
				Key:            "Deployment/" + name,
				Replicas:       rep,
				PodSpec:        d.Spec.Template.Spec,
				Rolling:        rolling,
				MaxSurge:       maxSurge,
				MaxUnavailable: maxUnavail,
			})
		case "StatefulSet":
			var s appsv1.StatefulSet
			if err := yaml.Unmarshal([]byte(doc), &s); err != nil {
				return nil, nil, nil, fmt.Errorf("%w: parse StatefulSet/%s: %v", ErrInvalidReleaseManifest, name, err)
			}
			rep := int32(1)
			if s.Spec.Replicas != nil {
				rep = *s.Spec.Replicas
			}
			var vcts []stsVolumeTemplate
			for _, vct := range s.Spec.VolumeClaimTemplates {
				if st, ok := vct.Spec.Resources.Requests[corev1.ResourceStorage]; ok && st.Sign() > 0 && vct.Name != "" {
					vcts = append(vcts, stsVolumeTemplate{Name: vct.Name, Size: st.DeepCopy()})
				}
			}
			upsertWorkload(parsedWorkloadSpec{
				Kind:        "StatefulSet",
				Name:        name,
				Key:         "StatefulSet/" + name,
				Replicas:    rep,
				PodSpec:     s.Spec.Template.Spec,
				VCTemplates: vcts,
			})
		case "DaemonSet":
			var ds appsv1.DaemonSet
			if err := yaml.Unmarshal([]byte(doc), &ds); err != nil {
				return nil, nil, nil, fmt.Errorf("%w: parse DaemonSet/%s: %v", ErrInvalidReleaseManifest, name, err)
			}
			upsertWorkload(parsedWorkloadSpec{
				Kind:     "DaemonSet",
				Name:     name,
				Key:      "DaemonSet/" + name,
				Replicas: 1,
				PodSpec:  ds.Spec.Template.Spec,
			})
		case "Job":
			var j batchv1.Job
			if err := yaml.Unmarshal([]byte(doc), &j); err != nil {
				return nil, nil, nil, fmt.Errorf("%w: parse Job/%s: %v", ErrInvalidReleaseManifest, name, err)
			}
			par := int32(1)
			if j.Spec.Parallelism != nil && *j.Spec.Parallelism > 0 {
				par = *j.Spec.Parallelism
			}
			spec := parsedJobSpec{
				Name:        name,
				Parallelism: par,
				PodSpec:     j.Spec.Template.Spec,
			}
			if idx, exists := jobIndex[name]; exists {
				jobs[idx] = spec
			} else {
				jobIndex[name] = len(jobs)
				jobs = append(jobs, spec)
			}
		case "PersistentVolumeClaim":
			var pvc corev1.PersistentVolumeClaim
			if err := yaml.Unmarshal([]byte(doc), &pvc); err != nil {
				return nil, nil, nil, fmt.Errorf("%w: parse PersistentVolumeClaim/%s: %v", ErrInvalidReleaseManifest, name, err)
			}
			if st, ok := pvc.Spec.Resources.Requests[corev1.ResourceStorage]; ok && st.Sign() > 0 {
				pvcs[name] = st.DeepCopy()
			}
		}
	}
	return workloads, jobs, pvcs, nil
}

func effectiveContainerResourceLimit(res corev1.ResourceRequirements, name corev1.ResourceName, defLimit resource.Quantity) resource.Quantity {
	if res.Limits != nil {
		if lim, ok := res.Limits[name]; ok && lim.Sign() > 0 {
			return lim.DeepCopy()
		}
	}
	var req resource.Quantity
	hasReq := false
	if res.Requests != nil {
		if r, ok := res.Requests[name]; ok && r.Sign() > 0 {
			req = r.DeepCopy()
			hasReq = true
		}
	}
	if defLimit.Sign() > 0 {
		if hasReq && req.Cmp(defLimit) > 0 {
			return req
		}
		return defLimit.DeepCopy()
	}
	if hasReq {
		return req
	}
	return resource.Quantity{}
}

// effectiveContainerResourceRequest follows Kubernetes admission defaulting for container requests:
// 1) explicit resources.requests[name] if positive;
// 2) explicit resources.limits[name] if positive (K8s defaults omitted requests to explicit limits);
// 3) LimitRange defaultRequest fallback when both requests and limits are omitted.
func effectiveContainerResourceRequest(res corev1.ResourceRequirements, name corev1.ResourceName, defReq resource.Quantity) resource.Quantity {
	if res.Requests != nil {
		if req, ok := res.Requests[name]; ok && req.Sign() > 0 {
			return req.DeepCopy()
		}
	}
	if res.Limits != nil {
		if lim, ok := res.Limits[name]; ok && lim.Sign() > 0 {
			return lim.DeepCopy()
		}
	}
	if defReq.Sign() > 0 {
		return defReq.DeepCopy()
	}
	return resource.Quantity{}
}

// computePodLimits matches Kubernetes PodLimits ResourceQuota evaluation:
// sum of app containers (plus native sidecar initContainers with restartPolicy=Always),
// compared against the maximum of sequential initContainers. Never uses live metrics sampling.
func computePodLimits(ps corev1.PodSpec, defCPU, defMem resource.Quantity) (cpuMilli int64, memBytes int64, containerCount int) {
	var appCPU, appMem int64
	var maxInitCPU, maxInitMem int64

	for _, c := range ps.Containers {
		containerCount++
		cLim := effectiveContainerResourceLimit(c.Resources, corev1.ResourceCPU, defCPU)
		mLim := effectiveContainerResourceLimit(c.Resources, corev1.ResourceMemory, defMem)
		appCPU += cLim.MilliValue()
		appMem += mLim.Value()
	}
	for _, ic := range ps.InitContainers {
		cLim := effectiveContainerResourceLimit(ic.Resources, corev1.ResourceCPU, defCPU)
		mLim := effectiveContainerResourceLimit(ic.Resources, corev1.ResourceMemory, defMem)
		if ic.RestartPolicy != nil && *ic.RestartPolicy == corev1.ContainerRestartPolicyAlways {
			containerCount++
			appCPU += cLim.MilliValue()
			appMem += mLim.Value()
			continue
		}
		if v := cLim.MilliValue(); v > maxInitCPU {
			maxInitCPU = v
		}
		if v := mLim.Value(); v > maxInitMem {
			maxInitMem = v
		}
	}
	cpuMilli = appCPU
	if maxInitCPU > cpuMilli {
		cpuMilli = maxInitCPU
	}
	memBytes = appMem
	if maxInitMem > memBytes {
		memBytes = maxInitMem
	}
	return cpuMilli, memBytes, containerCount
}

// computePodRequests matches Kubernetes PodRequests ResourceQuota evaluation (kept strictly
// separate from PodLimits so smaller requests.* quotas never mis-evaluate larger container limits).
func computePodRequests(ps corev1.PodSpec, defReqCPU, defReqMem resource.Quantity) (cpuMilli int64, memBytes int64) {
	var appCPU, appMem int64
	var maxInitCPU, maxInitMem int64

	for _, c := range ps.Containers {
		cReq := effectiveContainerResourceRequest(c.Resources, corev1.ResourceCPU, defReqCPU)
		mReq := effectiveContainerResourceRequest(c.Resources, corev1.ResourceMemory, defReqMem)
		appCPU += cReq.MilliValue()
		appMem += mReq.Value()
	}
	for _, ic := range ps.InitContainers {
		cReq := effectiveContainerResourceRequest(ic.Resources, corev1.ResourceCPU, defReqCPU)
		mReq := effectiveContainerResourceRequest(ic.Resources, corev1.ResourceMemory, defReqMem)
		if ic.RestartPolicy != nil && *ic.RestartPolicy == corev1.ContainerRestartPolicyAlways {
			appCPU += cReq.MilliValue()
			appMem += mReq.Value()
			continue
		}
		if v := cReq.MilliValue(); v > maxInitCPU {
			maxInitCPU = v
		}
		if v := mReq.Value(); v > maxInitMem {
			maxInitMem = v
		}
	}
	cpuMilli = appCPU
	if maxInitCPU > cpuMilli {
		cpuMilli = maxInitCPU
	}
	memBytes = appMem
	if maxInitMem > memBytes {
		memBytes = maxInitMem
	}
	return cpuMilli, memBytes
}

func resolveSurgePods(replicas int32, maxSurge *intstr.IntOrString) int32 {
	if replicas <= 0 {
		return 0
	}
	s := intstr.FromString("25%")
	if maxSurge != nil {
		s = *maxSurge
	}
	n, err := intstr.GetScaledValueFromIntOrPercent(&s, int(replicas), true)
	if err != nil || n < 0 {
		return int32(math.Ceil(float64(replicas) * 0.25))
	}
	return int32(n)
}

func resolveDefaultContainerResources(c *store.Cluster, lrs []corev1.LimitRange) (defLimCPU, defLimMem, defReqCPU, defReqMem resource.Quantity) {
	defCPUStr := "500m"
	defMemStr := "512Mi"
	if c != nil {
		if strings.TrimSpace(c.PoolConfig.DefaultContainerCPU) != "" {
			defCPUStr = strings.TrimSpace(c.PoolConfig.DefaultContainerCPU)
		}
		if strings.TrimSpace(c.PoolConfig.DefaultContainerMemory) != "" {
			defMemStr = strings.TrimSpace(c.PoolConfig.DefaultContainerMemory)
		}
	}
	var err error
	defLimCPU, err = resource.ParseQuantity(defCPUStr)
	if err != nil {
		defLimCPU = resource.MustParse("500m")
	}
	defLimMem, err = resource.ParseQuantity(defMemStr)
	if err != nil {
		defLimMem = resource.MustParse("512Mi")
	}
	defReqCPU = resource.MustParse("100m")
	if defLimCPU.Cmp(defReqCPU) < 0 {
		defReqCPU = defLimCPU.DeepCopy()
	}
	defReqMem = resource.MustParse("128Mi")
	if defLimMem.Cmp(defReqMem) < 0 {
		defReqMem = defLimMem.DeepCopy()
	}
	for _, lr := range lrs {
		for _, item := range lr.Spec.Limits {
			if item.Type != corev1.LimitTypeContainer {
				continue
			}
			if q, ok := item.Default[corev1.ResourceCPU]; ok && q.Sign() > 0 {
				defLimCPU = q.DeepCopy()
			}
			if q, ok := item.Default[corev1.ResourceMemory]; ok && q.Sign() > 0 {
				defLimMem = q.DeepCopy()
			}
			if q, ok := item.DefaultRequest[corev1.ResourceCPU]; ok && q.Sign() > 0 {
				defReqCPU = q.DeepCopy()
			} else if defLimCPU.Cmp(defReqCPU) < 0 {
				defReqCPU = defLimCPU.DeepCopy()
			}
			if q, ok := item.DefaultRequest[corev1.ResourceMemory]; ok && q.Sign() > 0 {
				defReqMem = q.DeepCopy()
			} else if defLimMem.Cmp(defReqMem) < 0 {
				defReqMem = defLimMem.DeepCopy()
			}
		}
	}
	return defLimCPU, defLimMem, defReqCPU, defReqMem
}

// CheckReleaseQuota evaluates the rendered release/snapshot manifest against the target space's
// ResourceQuota (both Space.Quota and any live K8s ResourceQuota in the target namespace).
// When a cluster client is configured, any non-NotFound K8s read error fails closed so unreachable
// or timing-out clusters cannot silently bypass retained-workload or cluster-quota accounting.
func (m *Manager) CheckReleaseQuota(ctx context.Context, c *store.Cluster, sp *store.Space, renderedYAML string) (*ReleaseQuotaCheck, error) {
	if sp == nil {
		return nil, fmt.Errorf("target space is nil")
	}
	workloads, jobs, renderedPVCs, err := parseRenderedReleaseSpecs(renderedYAML)
	if err != nil {
		return nil, err
	}
	if len(workloads) == 0 && len(jobs) == 0 && len(renderedPVCs) == 0 {
		return &ReleaseQuotaCheck{
			Enforced:       HasEnforcedSpaceQuota(sp.Quota),
			Allowed:        true,
			ConfigOnly:     true,
			RequiredCPU:    "0m",
			RequiredMemory: "0Mi",
			RequiredPods:   0,
		}, nil
	}

	if m == nil || c == nil {
		return nil, fmt.Errorf("target cluster client is unavailable for quota preflight")
	}
	cc, cErr := m.GetClient(c)
	if cErr != nil {
		return nil, fmt.Errorf("connect target cluster for quota preflight: %w", cErr)
	}
	if cc == nil || cc.Clientset == nil {
		return nil, fmt.Errorf("target cluster client is unavailable for quota preflight")
	}

	return evaluateQuotaWithClient(ctx, cc.Clientset, c, sp, workloads, jobs, renderedPVCs)
}

// CheckWorkloadScaleQuota evaluates scaling an existing Deployment or StatefulSet in sp.Namespace
// to targetReplicas against Space.Quota, live cluster ResourceQuota, and coexisting workloads without double-counting.
func (m *Manager) CheckWorkloadScaleQuota(ctx context.Context, c *store.Cluster, sp *store.Space, kind, name string, targetReplicas int32) (*ReleaseQuotaCheck, error) {
	if m == nil || c == nil || sp == nil {
		return nil, fmt.Errorf("target cluster or space is unavailable for scale quota check")
	}
	cc, err := m.GetClient(c)
	if err != nil {
		return nil, err
	}
	var spec parsedWorkloadSpec
	switch kind {
	case "Deployment":
		d, getErr := cc.Clientset.AppsV1().Deployments(sp.Namespace).Get(ctx, name, metav1.GetOptions{})
		if getErr != nil {
			return nil, getErr
		}
		rolling := d.Spec.Strategy.Type == "" || d.Spec.Strategy.Type == appsv1.RollingUpdateDeploymentStrategyType
		var maxSurge, maxUnavail *intstr.IntOrString
		if d.Spec.Strategy.RollingUpdate != nil {
			maxSurge = d.Spec.Strategy.RollingUpdate.MaxSurge
			maxUnavail = d.Spec.Strategy.RollingUpdate.MaxUnavailable
		}
		spec = parsedWorkloadSpec{
			Kind:           "Deployment",
			Name:           d.Name,
			Key:            "Deployment/" + d.Name,
			Replicas:       targetReplicas,
			PodSpec:        d.Spec.Template.Spec,
			Rolling:        rolling,
			MaxSurge:       maxSurge,
			MaxUnavailable: maxUnavail,
		}
	case "StatefulSet":
		s, getErr := cc.Clientset.AppsV1().StatefulSets(sp.Namespace).Get(ctx, name, metav1.GetOptions{})
		if getErr != nil {
			return nil, getErr
		}
		var vcts []stsVolumeTemplate
		for _, vct := range s.Spec.VolumeClaimTemplates {
			if st, ok := vct.Spec.Resources.Requests[corev1.ResourceStorage]; ok && st.Sign() > 0 && vct.Name != "" {
				vcts = append(vcts, stsVolumeTemplate{Name: vct.Name, Size: st.DeepCopy()})
			}
		}
		spec = parsedWorkloadSpec{
			Kind:        "StatefulSet",
			Name:        s.Name,
			Key:         "StatefulSet/" + s.Name,
			Replicas:    targetReplicas,
			PodSpec:     s.Spec.Template.Spec,
			VCTemplates: vcts,
		}
	default:
		return nil, fmt.Errorf("unsupported workload kind %q", kind)
	}
	return evaluateQuotaWithClient(ctx, cc.Clientset, c, sp, []parsedWorkloadSpec{spec}, nil, nil)
}

func evaluateQuotaWithClient(
	ctx context.Context,
	client kubernetes.Interface,
	c *store.Cluster,
	sp *store.Space,
	workloads []parsedWorkloadSpec,
	jobs []parsedJobSpec,
	renderedPVCs map[string]resource.Quantity,
) (*ReleaseQuotaCheck, error) {
	// Space.Quota maps strictly to limits.cpu, limits.memory, requests.storage, and pods (see SyncSpaceQuota).
	limitCPU, hasLimitCPU := parsePositiveQty(sp.Quota.CPULimit)
	limitMem, hasLimitMem := parsePositiveQty(sp.Quota.MemoryLimit)
	var limitReqCPU, limitReqMem resource.Quantity
	var hasReqCPU, hasReqMem bool
	limitStorage, hasStorage := parsePositiveQty(sp.Quota.StorageLimit)
	limitPods := sp.Quota.MaxPods
	hasPods := limitPods > 0

	var (
		liveDeps    []appsv1.Deployment
		liveSets    []appsv1.StatefulSet
		liveDS      []appsv1.DaemonSet
		livePVCs    []corev1.PersistentVolumeClaim
		liveLRs     []corev1.LimitRange
		liveChecked bool
	)

	if client != nil && sp.Namespace != "" {
		qCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()

		deps, err := client.AppsV1().Deployments(sp.Namespace).List(qCtx, metav1.ListOptions{})
		if err != nil && !apierrors.IsNotFound(err) {
			return nil, fmt.Errorf("list target deployments for quota preflight: %w", err)
		}
		if deps != nil {
			liveDeps = deps.Items
		}

		sets, err := client.AppsV1().StatefulSets(sp.Namespace).List(qCtx, metav1.ListOptions{})
		if err != nil && !apierrors.IsNotFound(err) {
			return nil, fmt.Errorf("list target statefulsets for quota preflight: %w", err)
		}
		if sets != nil {
			liveSets = sets.Items
		}

		dsets, err := client.AppsV1().DaemonSets(sp.Namespace).List(qCtx, metav1.ListOptions{})
		if err != nil && !apierrors.IsNotFound(err) {
			return nil, fmt.Errorf("list target daemonsets for quota preflight: %w", err)
		}
		if dsets != nil {
			liveDS = dsets.Items
		}

		pvcs, err := client.CoreV1().PersistentVolumeClaims(sp.Namespace).List(qCtx, metav1.ListOptions{})
		if err != nil && !apierrors.IsNotFound(err) {
			return nil, fmt.Errorf("list target persistentvolumeclaims for quota preflight: %w", err)
		}
		if pvcs != nil {
			livePVCs = pvcs.Items
		}

		lrs, err := client.CoreV1().LimitRanges(sp.Namespace).List(qCtx, metav1.ListOptions{})
		if err != nil && !apierrors.IsNotFound(err) {
			return nil, fmt.Errorf("list target limitranges for quota preflight: %w", err)
		}
		if lrs != nil {
			liveLRs = lrs.Items
		}

		rqs, err := client.CoreV1().ResourceQuotas(sp.Namespace).List(qCtx, metav1.ListOptions{})
		if err != nil && !apierrors.IsNotFound(err) {
			return nil, fmt.Errorf("list target resourcequotas for quota preflight: %w", err)
		}
		if rqs != nil {
			for _, rq := range rqs.Items {
				if q, ok := rq.Spec.Hard[corev1.ResourceLimitsCPU]; ok && q.Sign() > 0 {
					limitCPU, hasLimitCPU = minPositiveQty(limitCPU, hasLimitCPU, q, true)
				}
				if q, ok := rq.Spec.Hard[corev1.ResourceLimitsMemory]; ok && q.Sign() > 0 {
					limitMem, hasLimitMem = minPositiveQty(limitMem, hasLimitMem, q, true)
				}
				for _, rk := range []corev1.ResourceName{corev1.ResourceRequestsCPU, corev1.ResourceCPU} {
					if q, ok := rq.Spec.Hard[rk]; ok && q.Sign() > 0 {
						limitReqCPU, hasReqCPU = minPositiveQty(limitReqCPU, hasReqCPU, q, true)
					}
				}
				for _, rk := range []corev1.ResourceName{corev1.ResourceRequestsMemory, corev1.ResourceMemory} {
					if q, ok := rq.Spec.Hard[rk]; ok && q.Sign() > 0 {
						limitReqMem, hasReqMem = minPositiveQty(limitReqMem, hasReqMem, q, true)
					}
				}
				if q, ok := rq.Spec.Hard[corev1.ResourceRequestsStorage]; ok && q.Sign() > 0 {
					limitStorage, hasStorage = minPositiveQty(limitStorage, hasStorage, q, true)
				}
				for _, pk := range []corev1.ResourceName{corev1.ResourcePods, "count/pods"} {
					if q, ok := rq.Spec.Hard[pk]; ok && q.Value() > 0 {
						p := int(q.Value())
						if !hasPods || p < limitPods {
							limitPods = p
							hasPods = true
						}
					}
				}
			}
		}
		liveChecked = true
	}

	defLimCPU, defLimMem, defReqCPU, defReqMem := resolveDefaultContainerResources(c, liveLRs)
	enforced := hasLimitCPU || hasLimitMem || hasReqCPU || hasReqMem || hasPods || hasStorage

	liveWorkloadMap := map[string]parsedWorkloadSpec{}
	for i := range liveDeps {
		d := &liveDeps[i]
		rep := int32(1)
		if d.Spec.Replicas != nil {
			rep = *d.Spec.Replicas
		}
		key := "Deployment/" + d.Name
		liveWorkloadMap[key] = parsedWorkloadSpec{
			Kind:     "Deployment",
			Name:     d.Name,
			Key:      key,
			Replicas: rep,
			PodSpec:  d.Spec.Template.Spec,
		}
	}
	for i := range liveSets {
		s := &liveSets[i]
		rep := int32(1)
		if s.Spec.Replicas != nil {
			rep = *s.Spec.Replicas
		}
		key := "StatefulSet/" + s.Name
		liveWorkloadMap[key] = parsedWorkloadSpec{
			Kind:     "StatefulSet",
			Name:     s.Name,
			Key:      key,
			Replicas: rep,
			PodSpec:  s.Spec.Template.Spec,
		}
	}
	for i := range liveDS {
		ds := &liveDS[i]
		rep := ds.Status.DesiredNumberScheduled
		if rep <= 0 {
			rep = 1
		}
		key := "DaemonSet/" + ds.Name
		liveWorkloadMap[key] = parsedWorkloadSpec{
			Kind:     "DaemonSet",
			Name:     ds.Name,
			Key:      key,
			Replicas: rep,
			PodSpec:  ds.Spec.Template.Spec,
		}
	}

	renderedKeys := make(map[string]bool, len(workloads))
	var (
		releaseLimCPU, releaseLimMem   int64
		releaseReqCPU, releaseReqMem   int64
		releasePods                    int
		retainedLimCPU, retainedLimMem int64
		retainedReqCPU, retainedReqMem int64
		retainedPods                   int
		allLiveLimCPU, allLiveLimMem   int64
		allLiveReqCPU, allLiveReqMem   int64
		allLivePods                    int
		surgeExtraLimCPU               int64
		surgeExtraLimMem               int64
		surgeExtraPods                 int
		demands                        []WorkloadResourceDemand
		replacedKeys                   []string
		retainedKeys                   []string
		releaseDescParts               []string
		retainedDescParts              []string
	)

	for _, w := range workloads {
		renderedKeys[w.Key] = true
		action := "create"
		podLimCPU, podLimMem, cCount := computePodLimits(w.PodSpec, defLimCPU, defLimMem)
		podReqCPU, podReqMem := computePodRequests(w.PodSpec, defReqCPU, defReqMem)
		if prev, exists := liveWorkloadMap[w.Key]; exists {
			action = "replace"
			replacedKeys = append(replacedKeys, w.Key)
			if w.Kind == "Deployment" && w.Rolling && prev.Replicas > 0 && w.Replicas > 0 {
				surgePods := resolveSurgePods(w.Replicas, w.MaxSurge)
				if surgePods > 0 {
					surgeExtraPods += int(surgePods)
					surgeExtraLimCPU += podLimCPU * int64(surgePods)
					surgeExtraLimMem += podLimMem * int64(surgePods)
				}
			}
		}
		rep := w.Replicas
		if rep < 0 {
			rep = 0
		}
		totLimCPU := podLimCPU * int64(rep)
		totLimMem := podLimMem * int64(rep)
		releaseLimCPU += totLimCPU
		releaseLimMem += totLimMem
		releaseReqCPU += podReqCPU * int64(rep)
		releaseReqMem += podReqMem * int64(rep)
		releasePods += int(rep)

		demands = append(demands, WorkloadResourceDemand{
			Resource:          w.Key,
			Action:            action,
			Replicas:          rep,
			Containers:        cCount,
			PerPodCPU:         formatCPUMilli(podLimCPU),
			PerPodMemory:      formatMemoryBytes(podLimMem),
			PerPodCPUMilli:    podLimCPU,
			PerPodMemoryBytes: podLimMem,
			TotalCPU:          formatCPUMilli(totLimCPU),
			TotalMemory:       formatMemoryBytes(totLimMem),
			TotalCPUMilli:     totLimCPU,
			TotalMemoryBytes:  totLimMem,
		})
		if rep > 0 {
			releaseDescParts = append(releaseDescParts, fmt.Sprintf("%s %d×(%s/%s)", w.Key, rep, formatCPUMilli(podLimCPU), formatMemoryBytes(podLimMem)))
		}
	}

	liveKeysSorted := make([]string, 0, len(liveWorkloadMap))
	for k := range liveWorkloadMap {
		liveKeysSorted = append(liveKeysSorted, k)
	}
	sort.Strings(liveKeysSorted)

	for _, k := range liveKeysSorted {
		lw := liveWorkloadMap[k]
		podLimCPU, podLimMem, cCount := computePodLimits(lw.PodSpec, defLimCPU, defLimMem)
		podReqCPU, podReqMem := computePodRequests(lw.PodSpec, defReqCPU, defReqMem)
		rep := lw.Replicas
		if rep < 0 {
			rep = 0
		}
		totLimCPU := podLimCPU * int64(rep)
		totLimMem := podLimMem * int64(rep)
		totReqCPU := podReqCPU * int64(rep)
		totReqMem := podReqMem * int64(rep)
		allLiveLimCPU += totLimCPU
		allLiveLimMem += totLimMem
		allLiveReqCPU += totReqCPU
		allLiveReqMem += totReqMem
		allLivePods += int(rep)

		if renderedKeys[k] {
			continue
		}
		retainedKeys = append(retainedKeys, k)
		retainedLimCPU += totLimCPU
		retainedLimMem += totLimMem
		retainedReqCPU += totReqCPU
		retainedReqMem += totReqMem
		retainedPods += int(rep)
		demands = append(demands, WorkloadResourceDemand{
			Resource:          lw.Key,
			Action:            "existing",
			Replicas:          rep,
			Containers:        cCount,
			PerPodCPU:         formatCPUMilli(podLimCPU),
			PerPodMemory:      formatMemoryBytes(podLimMem),
			PerPodCPUMilli:    podLimCPU,
			PerPodMemoryBytes: podLimMem,
			TotalCPU:          formatCPUMilli(totLimCPU),
			TotalMemory:       formatMemoryBytes(totLimMem),
			TotalCPUMilli:     totLimCPU,
			TotalMemoryBytes:  totLimMem,
		})
		if rep > 0 {
			retainedDescParts = append(retainedDescParts, fmt.Sprintf("%s %d×(%s/%s)", lw.Key, rep, formatCPUMilli(podLimCPU), formatMemoryBytes(podLimMem)))
		}
	}
	sort.Strings(replacedKeys)

	// Storage calculation: existing PVCs are retained (never duplicated); only net-new PVCs add storage demand.
	existingPVCNames := make(map[string]bool, len(livePVCs))
	var retainedStorageBytes, newStorageBytes int64
	for _, pvc := range livePVCs {
		existingPVCNames[pvc.Name] = true
		if st, ok := pvc.Spec.Resources.Requests[corev1.ResourceStorage]; ok && st.Sign() > 0 {
			retainedStorageBytes += st.Value()
		}
	}
	for name, qty := range renderedPVCs {
		if !existingPVCNames[name] {
			newStorageBytes += qty.Value()
		}
	}
	for _, w := range workloads {
		if w.Kind != "StatefulSet" || len(w.VCTemplates) == 0 || w.Replicas <= 0 {
			continue
		}
		for ord := int32(0); ord < w.Replicas; ord++ {
			for _, vct := range w.VCTemplates {
				claimName := fmt.Sprintf("%s-%s-%d", vct.Name, w.Name, ord)
				if !existingPVCNames[claimName] {
					newStorageBytes += vct.Size.Value()
				}
			}
		}
	}

	totalLimCPU := releaseLimCPU + retainedLimCPU
	totalLimMem := releaseLimMem + retainedLimMem
	totalReqCPU := releaseReqCPU + retainedReqCPU
	totalReqMem := releaseReqMem + retainedReqMem
	totalPods := releasePods + retainedPods
	totalStorageBytes := retainedStorageBytes + newStorageBytes

	out := &ReleaseQuotaCheck{
		Enforced:          enforced,
		Allowed:           true,
		LiveInspected:     liveChecked,
		RequiredCPU:       formatCPUMilli(totalLimCPU),
		RequiredMemory:    formatMemoryBytes(totalLimMem),
		RequiredPods:      totalPods,
		ReplacedWorkloads: replacedKeys,
		RetainedWorkloads: retainedKeys,
		Workloads:         demands,
	}
	if totalStorageBytes > 0 || hasStorage {
		out.RequiredStorage = formatMemoryBytes(totalStorageBytes)
	}
	if hasLimitCPU {
		out.LimitCPU = formatCPUMilli(limitCPU.MilliValue())
	}
	if hasLimitMem {
		out.LimitMemory = formatMemoryBytes(limitMem.Value())
	}
	if hasPods {
		out.LimitPods = limitPods
	}
	if hasStorage {
		out.LimitStorage = limitStorage.String()
	}

	if !enforced {
		return out, nil
	}

	spaceLabel := sp.Name
	if spaceLabel == "" {
		spaceLabel = sp.Namespace
	}
	if spaceLabel == "" {
		spaceLabel = sp.ID
	}

	workloadDetail := strings.Join(releaseDescParts, ", ")
	if len(retainedDescParts) > 0 {
		if workloadDetail != "" {
			workloadDetail += "；保留已有负载 " + strings.Join(retainedDescParts, ", ")
		} else {
			workloadDetail = "保留已有负载 " + strings.Join(retainedDescParts, ", ")
		}
	}

	if hasLimitCPU {
		limMilli := limitCPU.MilliValue()
		exceeded := totalLimCPU > limMilli
		dim := QuotaDimensionCheck{
			Dimension: "cpu",
			Required:  formatCPUMilli(totalLimCPU),
			Limit:     formatCPUMilli(limMilli),
			Release:   formatCPUMilli(releaseLimCPU),
			Retained:  formatCPUMilli(retainedLimCPU),
			Exceeded:  exceeded,
		}
		if exceeded {
			dim.Reason = fmt.Sprintf("CPU Limit 超出目标空间配额：需 %s（本次发布 %s + 保留负载 %s），空间上限 %s", dim.Required, dim.Release, dim.Retained, dim.Limit)
			out.Reasons = append(out.Reasons, dim.Reason)
			out.Allowed = false
		} else if surgeExtraLimCPU > 0 && totalLimCPU+surgeExtraLimCPU > limMilli {
			out.Warnings = append(out.Warnings, fmt.Sprintf("滚动升级峰值提示：替换已有 Deployment 期间 maxSurge 峰值约需 CPU %s，高于配额 %s，可能导致滚动新副本排队或被配额阻塞", formatCPUMilli(totalLimCPU+surgeExtraLimCPU), dim.Limit))
		}
		out.Dimensions = append(out.Dimensions, dim)
	}

	if hasReqCPU {
		limMilli := limitReqCPU.MilliValue()
		exceeded := totalReqCPU > limMilli
		dim := QuotaDimensionCheck{
			Dimension: "requests.cpu",
			Required:  formatCPUMilli(totalReqCPU),
			Limit:     formatCPUMilli(limMilli),
			Release:   formatCPUMilli(releaseReqCPU),
			Retained:  formatCPUMilli(retainedReqCPU),
			Exceeded:  exceeded,
		}
		if exceeded {
			dim.Reason = fmt.Sprintf("CPU Request 超出集群配额：需 %s（本次发布 %s + 保留负载 %s），配额上限 %s", dim.Required, dim.Release, dim.Retained, dim.Limit)
			out.Reasons = append(out.Reasons, dim.Reason)
			out.Allowed = false
		}
		out.Dimensions = append(out.Dimensions, dim)
	}

	if hasLimitMem {
		limBytes := limitMem.Value()
		exceeded := totalLimMem > limBytes
		dim := QuotaDimensionCheck{
			Dimension: "memory",
			Required:  formatMemoryBytes(totalLimMem),
			Limit:     formatMemoryBytes(limBytes),
			Release:   formatMemoryBytes(releaseLimMem),
			Retained:  formatMemoryBytes(retainedLimMem),
			Exceeded:  exceeded,
		}
		if exceeded {
			dim.Reason = fmt.Sprintf("内存 Limit 超出目标空间配额：需 %s（本次发布 %s + 保留负载 %s），空间上限 %s", dim.Required, dim.Release, dim.Retained, dim.Limit)
			out.Reasons = append(out.Reasons, dim.Reason)
			out.Allowed = false
		} else if surgeExtraLimMem > 0 && totalLimMem+surgeExtraLimMem > limBytes {
			out.Warnings = append(out.Warnings, fmt.Sprintf("滚动升级峰值提示：替换已有 Deployment 期间 maxSurge 峰值约需内存 %s，高于配额 %s，可能导致滚动新副本排队或被配额阻塞", formatMemoryBytes(totalLimMem+surgeExtraLimMem), dim.Limit))
		}
		out.Dimensions = append(out.Dimensions, dim)
	}

	if hasReqMem {
		limBytes := limitReqMem.Value()
		exceeded := totalReqMem > limBytes
		dim := QuotaDimensionCheck{
			Dimension: "requests.memory",
			Required:  formatMemoryBytes(totalReqMem),
			Limit:     formatMemoryBytes(limBytes),
			Release:   formatMemoryBytes(releaseReqMem),
			Retained:  formatMemoryBytes(retainedReqMem),
			Exceeded:  exceeded,
		}
		if exceeded {
			dim.Reason = fmt.Sprintf("内存 Request 超出集群配额：需 %s（本次发布 %s + 保留负载 %s），配额上限 %s", dim.Required, dim.Release, dim.Retained, dim.Limit)
			out.Reasons = append(out.Reasons, dim.Reason)
			out.Allowed = false
		}
		out.Dimensions = append(out.Dimensions, dim)
	}

	if hasPods {
		exceeded := totalPods > limitPods
		dim := QuotaDimensionCheck{
			Dimension: "pods",
			Required:  fmt.Sprintf("%d", totalPods),
			Limit:     fmt.Sprintf("%d", limitPods),
			Release:   fmt.Sprintf("%d", releasePods),
			Retained:  fmt.Sprintf("%d", retainedPods),
			Exceeded:  exceeded,
		}
		if exceeded {
			dim.Reason = fmt.Sprintf("Pod 实例数超出目标空间配额：需 %d 个（本次发布 %d + 保留负载 %d），空间上限 %d 个", totalPods, releasePods, retainedPods, limitPods)
			out.Reasons = append(out.Reasons, dim.Reason)
			out.Allowed = false
		} else if surgeExtraPods > 0 && totalPods+surgeExtraPods > limitPods {
			out.Warnings = append(out.Warnings, fmt.Sprintf("滚动升级峰值提示：替换已有 Deployment 期间 maxSurge 峰值约需 %d 个 Pod，高于配额 %d 个", totalPods+surgeExtraPods, limitPods))
		}
		out.Dimensions = append(out.Dimensions, dim)
	}

	if hasStorage {
		limBytes := limitStorage.Value()
		exceeded := totalStorageBytes > limBytes
		dim := QuotaDimensionCheck{
			Dimension: "storage",
			Required:  formatMemoryBytes(totalStorageBytes),
			Limit:     limitStorage.String(),
			Release:   formatMemoryBytes(newStorageBytes),
			Retained:  formatMemoryBytes(retainedStorageBytes),
			Exceeded:  exceeded,
		}
		if exceeded {
			dim.Reason = fmt.Sprintf("存储请求超出目标空间配额：需 %s（新增 PVC %s + 已有 PVC %s），空间上限 %s", dim.Required, dim.Release, dim.Retained, dim.Limit)
			out.Reasons = append(out.Reasons, dim.Reason)
			out.Allowed = false
		}
		out.Dimensions = append(out.Dimensions, dim)
	}

	// Pre-upgrade migration Jobs run before Deployments/StatefulSets are updated,
	// so they temporarily coexist with all currently live workloads in the namespace.
	for _, j := range jobs {
		podLimCPU, podLimMem, cCount := computePodLimits(j.PodSpec, defLimCPU, defLimMem)
		podReqCPU, podReqMem := computePodRequests(j.PodSpec, defReqCPU, defReqMem)
		jobLimCPU := podLimCPU * int64(j.Parallelism)
		jobLimMem := podLimMem * int64(j.Parallelism)
		jobReqCPU := podReqCPU * int64(j.Parallelism)
		jobReqMem := podReqMem * int64(j.Parallelism)
		jobPods := int(j.Parallelism)
		demands = append(demands, WorkloadResourceDemand{
			Resource:          "Job/" + j.Name,
			Action:            "job",
			Replicas:          j.Parallelism,
			Containers:        cCount,
			PerPodCPU:         formatCPUMilli(podLimCPU),
			PerPodMemory:      formatMemoryBytes(podLimMem),
			PerPodCPUMilli:    podLimCPU,
			PerPodMemoryBytes: podLimMem,
			TotalCPU:          formatCPUMilli(jobLimCPU),
			TotalMemory:       formatMemoryBytes(jobLimMem),
			TotalCPUMilli:     jobLimCPU,
			TotalMemoryBytes:  jobLimMem,
		})
		out.Workloads = demands
		if hasLimitCPU && allLiveLimCPU+jobLimCPU > limitCPU.MilliValue() {
			out.Allowed = false
			out.Reasons = append(out.Reasons, fmt.Sprintf("前置迁移 Job/%s 执行期间需 CPU Limit %s（迁移 %s + 当前运行负载 %s），超过空间上限 %s",
				j.Name, formatCPUMilli(allLiveLimCPU+jobLimCPU), formatCPUMilli(jobLimCPU), formatCPUMilli(allLiveLimCPU), formatCPUMilli(limitCPU.MilliValue())))
		}
		if hasReqCPU && allLiveReqCPU+jobReqCPU > limitReqCPU.MilliValue() {
			out.Allowed = false
			out.Reasons = append(out.Reasons, fmt.Sprintf("前置迁移 Job/%s 执行期间需 CPU Request %s（迁移 %s + 当前运行负载 %s），超过配额上限 %s",
				j.Name, formatCPUMilli(allLiveReqCPU+jobReqCPU), formatCPUMilli(jobReqCPU), formatCPUMilli(allLiveReqCPU), formatCPUMilli(limitReqCPU.MilliValue())))
		}
		if hasLimitMem && allLiveLimMem+jobLimMem > limitMem.Value() {
			out.Allowed = false
			out.Reasons = append(out.Reasons, fmt.Sprintf("前置迁移 Job/%s 执行期间需内存 Limit %s（迁移 %s + 当前运行负载 %s），超过空间上限 %s",
				j.Name, formatMemoryBytes(allLiveLimMem+jobLimMem), formatMemoryBytes(jobLimMem), formatMemoryBytes(allLiveLimMem), formatMemoryBytes(limitMem.Value())))
		}
		if hasReqMem && allLiveReqMem+jobReqMem > limitReqMem.Value() {
			out.Allowed = false
			out.Reasons = append(out.Reasons, fmt.Sprintf("前置迁移 Job/%s 执行期间需内存 Request %s（迁移 %s + 当前运行负载 %s），超过配额上限 %s",
				j.Name, formatMemoryBytes(allLiveReqMem+jobReqMem), formatMemoryBytes(jobReqMem), formatMemoryBytes(allLiveReqMem), formatMemoryBytes(limitReqMem.Value())))
		}
		if hasPods && allLivePods+jobPods > limitPods {
			out.Allowed = false
			out.Reasons = append(out.Reasons, fmt.Sprintf("前置迁移 Job/%s 执行期间需 %d 个 Pod（迁移 %d + 当前运行负载 %d），超过空间上限 %d 个",
				j.Name, allLivePods+jobPods, jobPods, allLivePods, limitPods))
		}
	}

	if !out.Allowed {
		detailSuffix := ""
		if workloadDetail != "" {
			detailSuffix = "（明细：" + workloadDetail + "）"
		}
		out.Summary = fmt.Sprintf("目标空间 %q 配额不足：%s%s。请先在「项目空间」扩容该空间配额，或在「编辑通道」调低副本数/容器资源限制后重试。",
			spaceLabel, strings.Join(out.Reasons, "；"), detailSuffix)
	}
	return out, nil
}

// --- True Target Replica Rollout Readiness & Failure Evaluator ---

const (
	RolloutStateDeploying = "deploying"
	RolloutStateReady     = "ready"
	RolloutStateFailed    = "failed"
)

type RolloutEvalResult struct {
	State      string `json:"state"` // deploying | ready | failed
	ConfigOnly bool   `json:"configOnly,omitempty"`
	Reason     string `json:"reason,omitempty"`
}

// EvaluateReleaseRollout inspects live Kubernetes controller, ReplicaSet, Pod, and Event state
// for every workload in renderedYAML. Transient K8s List errors are returned as errors so callers
// retry rather than misjudging readiness from incomplete empty lists.
func (m *Manager) EvaluateReleaseRollout(ctx context.Context, c *store.Cluster, namespace, renderedYAML string, startedAt time.Time) (RolloutEvalResult, error) {
	targets, _, _, err := parseRenderedReleaseSpecs(renderedYAML)
	if err != nil {
		return RolloutEvalResult{State: RolloutStateFailed, Reason: err.Error()}, nil
	}
	if len(targets) == 0 {
		return RolloutEvalResult{State: RolloutStateReady, ConfigOnly: true}, nil
	}
	if m == nil || c == nil {
		return RolloutEvalResult{}, fmt.Errorf("kubernetes manager unavailable")
	}
	cc, err := m.GetClient(c)
	if err != nil {
		return RolloutEvalResult{}, err
	}
	return evaluateReleaseRolloutWithClient(ctx, cc.Clientset, namespace, targets, startedAt)
}

func filterEventsSince(events []corev1.Event, startedAt time.Time) []corev1.Event {
	if startedAt.IsZero() || len(events) == 0 {
		return events
	}
	cutoff := startedAt.Add(-5 * time.Second)
	out := make([]corev1.Event, 0, len(events))
	for i := range events {
		ts := eventTimestamp(&events[i])
		if ts.IsZero() || !ts.Before(cutoff) {
			out = append(out, events[i])
		}
	}
	return out
}

func isOwnedByUID(refs []metav1.OwnerReference, uid types.UID) bool {
	if uid == "" {
		return false
	}
	for i := range refs {
		if refs[i].UID == uid {
			return true
		}
	}
	return false
}

func evaluateReleaseRolloutWithClient(
	ctx context.Context,
	client kubernetes.Interface,
	ns string,
	targets []parsedWorkloadSpec,
	startedAt time.Time,
) (RolloutEvalResult, error) {
	rsets, err := client.AppsV1().ReplicaSets(ns).List(ctx, metav1.ListOptions{})
	if err != nil {
		return RolloutEvalResult{}, fmt.Errorf("list replicasets: %w", err)
	}
	pods, err := client.CoreV1().Pods(ns).List(ctx, metav1.ListOptions{})
	if err != nil {
		return RolloutEvalResult{}, fmt.Errorf("list pods: %w", err)
	}
	var events []corev1.Event
	if evList, evErr := client.CoreV1().Events(ns).List(ctx, metav1.ListOptions{}); evErr != nil {
		if !apierrors.IsNotFound(evErr) {
			return RolloutEvalResult{}, fmt.Errorf("list events: %w", evErr)
		}
	} else if evList != nil {
		events = filterEventsSince(evList.Items, startedAt)
	}

	var pendingProgress []string

	for _, t := range targets {
		switch t.Kind {
		case "Deployment":
			got, getErr := client.AppsV1().Deployments(ns).Get(ctx, t.Name, metav1.GetOptions{})
			if apierrors.IsNotFound(getErr) {
				if !startedAt.IsZero() && time.Since(startedAt) > 10*time.Second {
					return RolloutEvalResult{
						State:  RolloutStateFailed,
						Reason: fmt.Sprintf("Deployment/%s was removed from namespace %s during rollout", t.Name, ns),
					}, nil
				}
				pendingProgress = append(pendingProgress, fmt.Sprintf("Deployment/%s creating (0/%d ready)", t.Name, t.Replicas))
				continue
			}
			if getErr != nil {
				return RolloutEvalResult{}, getErr
			}
			if got.DeletionTimestamp != nil {
				return RolloutEvalResult{
					State:  RolloutStateFailed,
					Reason: fmt.Sprintf("Deployment/%s is terminating", t.Name),
				}, nil
			}
			liveDesired := int32(1)
			if got.Spec.Replicas != nil {
				liveDesired = *got.Spec.Replicas
			}
			if liveDesired != t.Replicas ||
				!imagesPresent(t.PodSpec.Containers, got.Spec.Template.Spec.Containers) ||
				!imagesPresent(t.PodSpec.InitContainers, got.Spec.Template.Spec.InitContainers) {
				return RolloutEvalResult{
					State:  RolloutStateFailed,
					Reason: fmt.Sprintf("Deployment/%s spec drifted during rollout (desired replicas %d vs %d)", t.Name, liveDesired, t.Replicas),
				}, nil
			}

			latestRS := latestOwnedReplicaSet(got, rsets.Items)
			if latestRS != nil {
				if depRev := strings.TrimSpace(got.Annotations["deployment.kubernetes.io/revision"]); depRev != "" {
					if rsRev := strings.TrimSpace(latestRS.Annotations["deployment.kubernetes.io/revision"]); rsRev != "" && depRev != rsRev {
						latestRS = nil
					}
				}
				if latestRS != nil && len(latestRS.Spec.Template.Spec.Containers) > 0 &&
					(!imagesPresent(t.PodSpec.Containers, latestRS.Spec.Template.Spec.Containers) ||
						!imagesPresent(t.PodSpec.InitContainers, latestRS.Spec.Template.Spec.InitContainers)) {
					latestRS = nil
				}
			}
			latestHash := ""
			if latestRS != nil {
				latestHash = strings.TrimSpace(latestRS.Labels["pod-template-hash"])
			}

			sel, selErr := metav1.LabelSelectorAsSelector(got.Spec.Selector)
			validSel := selErr == nil && sel != nil && !sel.Empty()
			var matchedPods int
			var readyNewPods int
			var activeOldPods int
			var hasTerminatingOld bool
			for i := range pods.Items {
				p := &pods.Items[i]
				if !validSel || !sel.Matches(labels.Set(p.Labels)) {
					continue
				}
				matchedPods++
				belongsToNewRS := latestRS != nil && ((latestHash != "" && p.Labels["pod-template-hash"] == latestHash) ||
					(latestHash == "" && isOwnedByUID(p.OwnerReferences, latestRS.UID)))
				isNew := belongsToNewRS &&
					imagesPresent(t.PodSpec.Containers, p.Spec.Containers) &&
					imagesPresent(t.PodSpec.InitContainers, p.Spec.InitContainers)
				rp := buildRolloutPod(p, isNew)
				if rp.Terminating {
					hasTerminatingOld = true
					continue
				}
				if isNew && isFatalPodReason(rp.StateReason) {
					msg := rp.StateReason
					if rp.Message != "" {
						msg += ": " + rp.Message
					}
					return RolloutEvalResult{
						State:  RolloutStateFailed,
						Reason: fmt.Sprintf("Deployment/%s (%d/%d ready) pod %s %s", t.Name, readyNewPods, t.Replicas, rp.Name, msg),
					}, nil
				}
				if isNew {
					if rp.Ready {
						readyNewPods++
					}
				} else {
					activeOldPods++
				}
			}

			if got.Status.ReadyReplicas < t.Replicas || got.Status.UpdatedReplicas < t.Replicas ||
				got.Status.ObservedGeneration < got.Generation || readyNewPods < int(t.Replicas) {
				if reason, msg := deploymentControllerFailure(got, latestRS, events); reason != "" {
					detail := reason
					if msg != "" {
						detail += ": " + msg
					}
					return RolloutEvalResult{
						State:  RolloutStateFailed,
						Reason: fmt.Sprintf("Deployment/%s (%d/%d ready) %s", t.Name, readyNewPods, t.Replicas, detail),
					}, nil
				}
			}

			if t.Replicas == 0 {
				if got.Status.ObservedGeneration < got.Generation || got.Status.Replicas != 0 || matchedPods > 0 || hasTerminatingOld {
					pendingProgress = append(pendingProgress, fmt.Sprintf("Deployment/%s scaling down to 0", t.Name))
				}
				continue
			}

			// Desired replicas > 0 always requires live new ReplicaSet + ready new Pod evidence;
			// empty ReplicaSet/Pod lists or stale controller status counts never pass as ready.
			podReadyOK := latestRS != nil && readyNewPods >= int(t.Replicas) && activeOldPods == 0 && !hasTerminatingOld
			if got.Status.ObservedGeneration < got.Generation ||
				got.Status.UpdatedReplicas != t.Replicas ||
				got.Status.ReadyReplicas != t.Replicas ||
				got.Status.AvailableReplicas != t.Replicas ||
				got.Status.Replicas != t.Replicas ||
				!podReadyOK {
				pendingProgress = append(pendingProgress,
					fmt.Sprintf("Deployment/%s %d/%d ready (updated %d/%d)", t.Name, readyNewPods, t.Replicas, got.Status.UpdatedReplicas, t.Replicas))
			}

		case "StatefulSet":
			got, getErr := client.AppsV1().StatefulSets(ns).Get(ctx, t.Name, metav1.GetOptions{})
			if apierrors.IsNotFound(getErr) {
				if !startedAt.IsZero() && time.Since(startedAt) > 10*time.Second {
					return RolloutEvalResult{
						State:  RolloutStateFailed,
						Reason: fmt.Sprintf("StatefulSet/%s was removed from namespace %s during rollout", t.Name, ns),
					}, nil
				}
				pendingProgress = append(pendingProgress, fmt.Sprintf("StatefulSet/%s creating (0/%d ready)", t.Name, t.Replicas))
				continue
			}
			if getErr != nil {
				return RolloutEvalResult{}, getErr
			}
			if got.DeletionTimestamp != nil {
				return RolloutEvalResult{
					State:  RolloutStateFailed,
					Reason: fmt.Sprintf("StatefulSet/%s is terminating", t.Name),
				}, nil
			}
			liveDesired := int32(1)
			if got.Spec.Replicas != nil {
				liveDesired = *got.Spec.Replicas
			}
			if liveDesired != t.Replicas ||
				!imagesPresent(t.PodSpec.Containers, got.Spec.Template.Spec.Containers) ||
				!imagesPresent(t.PodSpec.InitContainers, got.Spec.Template.Spec.InitContainers) {
				return RolloutEvalResult{
					State:  RolloutStateFailed,
					Reason: fmt.Sprintf("StatefulSet/%s spec drifted during rollout (desired replicas %d vs %d)", t.Name, liveDesired, t.Replicas),
				}, nil
			}

			updateRev := strings.TrimSpace(got.Status.UpdateRevision)
			currentRev := strings.TrimSpace(got.Status.CurrentRevision)
			sel, selErr := metav1.LabelSelectorAsSelector(got.Spec.Selector)
			validSel := selErr == nil && sel != nil && !sel.Empty()
			var matchedPods int
			var readyNewPods int
			var activeOldPods int
			var hasTerminatingOld bool
			for i := range pods.Items {
				p := &pods.Items[i]
				if !validSel || !sel.Matches(labels.Set(p.Labels)) {
					continue
				}
				matchedPods++
				ownerOK := got.UID == "" || len(p.OwnerReferences) == 0 || isOwnedByUID(p.OwnerReferences, got.UID)
				revOK := true
				switch {
				case updateRev != "":
					revOK = p.Labels["controller-revision-hash"] == updateRev
				case currentRev != "":
					revOK = p.Labels["controller-revision-hash"] == currentRev
				}
				isNew := ownerOK && revOK &&
					imagesPresent(t.PodSpec.Containers, p.Spec.Containers) &&
					imagesPresent(t.PodSpec.InitContainers, p.Spec.InitContainers)
				rp := buildRolloutPod(p, isNew)
				if rp.Terminating {
					hasTerminatingOld = true
					continue
				}
				if isNew && isFatalPodReason(rp.StateReason) {
					msg := rp.StateReason
					if rp.Message != "" {
						msg += ": " + rp.Message
					}
					return RolloutEvalResult{
						State:  RolloutStateFailed,
						Reason: fmt.Sprintf("StatefulSet/%s (%d/%d ready) pod %s %s", t.Name, readyNewPods, t.Replicas, rp.Name, msg),
					}, nil
				}
				if isNew {
					if rp.Ready {
						readyNewPods++
					}
				} else {
					activeOldPods++
				}
			}

			if got.Status.ReadyReplicas < t.Replicas || got.Status.UpdatedReplicas < t.Replicas ||
				got.Status.ObservedGeneration < got.Generation || readyNewPods < int(t.Replicas) {
				if reason, msg := statefulSetControllerFailure(got, events); reason != "" {
					detail := reason
					if msg != "" {
						detail += ": " + msg
					}
					return RolloutEvalResult{
						State:  RolloutStateFailed,
						Reason: fmt.Sprintf("StatefulSet/%s (%d/%d ready) %s", t.Name, readyNewPods, t.Replicas, detail),
					}, nil
				}
			}

			if t.Replicas == 0 {
				if got.Status.ObservedGeneration < got.Generation || got.Status.Replicas != 0 || matchedPods > 0 || hasTerminatingOld {
					pendingProgress = append(pendingProgress, fmt.Sprintf("StatefulSet/%s scaling down to 0", t.Name))
				}
				continue
			}

			// Desired replicas > 0 always requires live ready new Pod evidence;
			// an empty Pod list or stale controller status counts never pass as ready.
			podReadyOK := readyNewPods >= int(t.Replicas) && activeOldPods == 0 && !hasTerminatingOld
			if got.Status.ObservedGeneration < got.Generation ||
				got.Status.UpdatedReplicas != t.Replicas ||
				got.Status.ReadyReplicas != t.Replicas ||
				got.Status.AvailableReplicas != t.Replicas ||
				got.Status.Replicas != t.Replicas ||
				!podReadyOK {
				pendingProgress = append(pendingProgress,
					fmt.Sprintf("StatefulSet/%s %d/%d ready (updated %d/%d)", t.Name, readyNewPods, t.Replicas, got.Status.UpdatedReplicas, t.Replicas))
			}

		case "DaemonSet":
			got, getErr := client.AppsV1().DaemonSets(ns).Get(ctx, t.Name, metav1.GetOptions{})
			if apierrors.IsNotFound(getErr) {
				pendingProgress = append(pendingProgress, fmt.Sprintf("DaemonSet/%s creating", t.Name))
				continue
			}
			if getErr != nil {
				return RolloutEvalResult{}, getErr
			}
			desired := got.Status.DesiredNumberScheduled
			if got.Status.ObservedGeneration < got.Generation ||
				(desired > 0 && (got.Status.UpdatedNumberScheduled < desired || got.Status.NumberReady < desired)) {
				pendingProgress = append(pendingProgress,
					fmt.Sprintf("DaemonSet/%s %d/%d ready", t.Name, got.Status.NumberReady, desired))
			}
		}
	}

	if len(pendingProgress) > 0 {
		return RolloutEvalResult{
			State:  RolloutStateDeploying,
			Reason: strings.Join(pendingProgress, "; "),
		}, nil
	}
	return RolloutEvalResult{State: RolloutStateReady}, nil
}
