package k8s

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/kubeberth/kubeberth/internal/store"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"sync"
	"time"
)

// Nullable fields distinguish unavailable inventory or measurements from confirmed zero.
type GovernanceResources struct {
	CPURequestMilli *int64 `json:"cpuRequestMilli"`
	MemRequestBytes *int64 `json:"memRequestBytes"`
	PVCRequestBytes *int64 `json:"pvcRequestBytes"`
	CPUActualMilli  *int64 `json:"cpuActualMilli"`
	MemActualBytes  *int64 `json:"memActualBytes"`
	PodCount        *int   `json:"podCount"`
	RunningPods     *int   `json:"runningPods"`
}
type GovernanceCoverage struct {
	ExpectedPods       *int       `json:"expectedPods"`
	CPUMeasuredPods    int        `json:"cpuMeasuredPods"`
	MemoryMeasuredPods int        `json:"memoryMeasuredPods"`
	OldestSampleAt     *time.Time `json:"oldestSampleAt"`
	NewestSampleAt     *time.Time `json:"newestSampleAt"`
}
type GovernanceSnapshot struct {
	SampledAt       time.Time             `json:"sampledAt"`
	Usage           GovernanceResources   `json:"usage"`
	MetricsCoverage GovernanceCoverage    `json:"metricsCoverage"`
	Missing         []string              `json:"missing"`
	Candidates      []GovernanceCandidate `json:"candidates"`
}
type GovernanceCandidate struct {
	Kind       string    `json:"kind"`
	Resource   string    `json:"resource,omitempty"`
	EvidenceAt time.Time `json:"evidenceAt"`
}
type governancePodMetric struct {
	Metadata   metav1.ObjectMeta `json:"metadata"`
	Timestamp  time.Time         `json:"timestamp"`
	Containers []struct {
		Name  string              `json:"name"`
		Usage corev1.ResourceList `json:"usage"`
	} `json:"containers"`
}
type governanceMetricsReader func(context.Context, string) ([]governancePodMetric, error)

type ClusterCapacity struct {
	ClusterID           string `json:"clusterId"`
	ClusterName         string `json:"clusterName"`
	NodeCount           int    `json:"nodeCount"`
	AllocatableCPUMilli int64  `json:"allocatableCpuMilli"`
	AllocatableMemBytes int64  `json:"allocatableMemBytes"`
	AllocatablePods     int64  `json:"allocatablePods"`
}

// ClusterNodeCapacity reads real node Allocatable hardware capacity from the Kubernetes API.
// Returns nil if the cluster is unreachable or lacks node list RBAC (never fabricates capacity).
func (m *Manager) ClusterNodeCapacity(ctx context.Context, c *store.Cluster) *ClusterCapacity {
	if m == nil || c == nil {
		return nil
	}
	cc, err := m.GetClient(c)
	if err != nil {
		return nil
	}
	nodes, err := cc.Clientset.CoreV1().Nodes().List(ctx, metav1.ListOptions{})
	if err != nil || len(nodes.Items) == 0 {
		return nil
	}
	capInfo := &ClusterCapacity{
		ClusterID:   c.ID,
		ClusterName: c.Name,
		NodeCount:   len(nodes.Items),
	}
	for _, n := range nodes.Items {
		if cpu, ok := n.Status.Allocatable[corev1.ResourceCPU]; ok {
			capInfo.AllocatableCPUMilli += cpu.MilliValue()
		}
		if mem, ok := n.Status.Allocatable[corev1.ResourceMemory]; ok {
			capInfo.AllocatableMemBytes += mem.Value()
		}
		if pods, ok := n.Status.Allocatable[corev1.ResourcePods]; ok {
			capInfo.AllocatablePods += pods.Value()
		}
	}
	return capInfo
}

func (m *Manager) CollectGovernance(ctx context.Context, c *store.Cluster, sp *store.Space) GovernanceSnapshot {
	cc, err := m.GetClient(c)
	if err != nil {
		return GovernanceSnapshot{SampledAt: time.Now().UTC(), Missing: []string{"cluster_connection"}, Candidates: []GovernanceCandidate{}}
	}
	read := func(ctx context.Context, namespace string) ([]governancePodMetric, error) {
		raw, err := cc.Clientset.RESTClient().Get().AbsPath("/apis/metrics.k8s.io/v1beta1/namespaces", namespace, "pods").DoRaw(ctx)
		if err != nil {
			return nil, err
		}
		var result struct {
			Items []governancePodMetric `json:"items"`
		}
		if err = json.Unmarshal(raw, &result); err != nil {
			return nil, err
		}
		return result.Items, nil
	}
	return collectGovernanceWithMetrics(ctx, cc.Clientset, sp, read)
}

// All inventory and metrics reads are namespace-scoped; the handler bounds concurrency and time.
func collectGovernance(ctx context.Context, cs kubernetes.Interface, sp *store.Space) GovernanceSnapshot {
	return collectGovernanceWithMetrics(ctx, cs, sp, func(context.Context, string) ([]governancePodMetric, error) {
		return nil, fmt.Errorf("metrics unavailable")
	})
}
func collectGovernanceWithMetrics(ctx context.Context, cs kubernetes.Interface, sp *store.Space, read governanceMetricsReader) GovernanceSnapshot {
	s := GovernanceSnapshot{SampledAt: time.Now().UTC(), Missing: []string{}, Candidates: []GovernanceCandidate{}}
	if sp.Namespace == "" {
		s.Missing = []string{"pods", "persistentvolumeclaims", "namespace"}
		return s
	}
	var (
		pods       *corev1.PodList
		pe         error
		claims     *corev1.PersistentVolumeClaimList
		ce         error
		active     []corev1.Pod
		mounted    map[string]bool
		cpu, mem   int64
		count      int
		running    int
		metrics    []governancePodMetric
		metricsErr error
		readMetric bool
		wg         sync.WaitGroup
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		pods, pe = cs.CoreV1().Pods(sp.Namespace).List(ctx, metav1.ListOptions{})
		if pe != nil {
			return
		}
		mounted = map[string]bool{}
		active = make([]corev1.Pod, 0, len(pods.Items))
		for _, p := range pods.Items {
			if p.Status.Phase == corev1.PodSucceeded || p.Status.Phase == corev1.PodFailed {
				continue
			}
			active = append(active, p)
			count++
			if p.Status.Phase == corev1.PodRunning {
				running++
			}
			for _, v := range p.Spec.Volumes {
				if v.PersistentVolumeClaim != nil {
					mounted[v.PersistentVolumeClaim.ClaimName] = true
				}
			}
			pc, pm := governanceRequests(p.Spec)
			cpu += pc
			mem += pm
		}
		if count > 0 {
			readMetric = true
			metrics, metricsErr = read(ctx, sp.Namespace)
		}
	}()
	go func() {
		defer wg.Done()
		claims, ce = cs.CoreV1().PersistentVolumeClaims(sp.Namespace).List(ctx, metav1.ListOptions{})
	}()
	wg.Wait()

	if pe != nil {
		s.Missing = append(s.Missing, "pods")
	} else {
		s.Usage.CPURequestMilli = &cpu
		s.Usage.MemRequestBytes = &mem
		s.Usage.PodCount = &count
		s.Usage.RunningPods = &running
		s.MetricsCoverage.ExpectedPods = &count
		if running == 0 {
			s.Candidates = append(s.Candidates, GovernanceCandidate{Kind: "no_running_instances", EvidenceAt: s.SampledAt})
		}
		if count == 0 {
			zero := int64(0)
			s.Usage.CPUActualMilli = &zero
			s.Usage.MemActualBytes = &zero
		} else if readMetric {
			if metricsErr != nil {
				s.Missing = append(s.Missing, "metrics")
			} else {
				applyGovernanceMetrics(&s, active, metrics, sp.Namespace)
			}
		}
	}
	if ce != nil {
		s.Missing = append(s.Missing, "persistentvolumeclaims")
	} else {
		var capacity int64
		for _, v := range claims.Items {
			q := v.Spec.Resources.Requests[corev1.ResourceStorage]
			capacity += q.Value()
			if pe == nil && !mounted[v.Name] {
				s.Candidates = append(s.Candidates, GovernanceCandidate{Kind: "unmounted_volume", Resource: v.Name, EvidenceAt: s.SampledAt})
			}
		}
		s.Usage.PVCRequestBytes = &capacity
	}
	if sp.Sleeping {
		s.Candidates = append(s.Candidates, GovernanceCandidate{Kind: "sleeping", EvidenceAt: sp.UpdatedAt})
	}
	return s
}

// Never expose a subtotal as complete actual usage. Each dimension needs every active
// pod's regular and restartable-init containers, an explicit value, and a fresh timestamp.
func applyGovernanceMetrics(s *GovernanceSnapshot, pods []corev1.Pod, items []governancePodMetric, namespace string) {
	byName := map[string]governancePodMetric{}
	duplicates := map[string]bool{}
	for _, item := range items {
		if item.Metadata.Namespace != namespace {
			continue
		}
		if _, ok := byName[item.Metadata.Name]; ok {
			duplicates[item.Metadata.Name] = true
		}
		byName[item.Metadata.Name] = item
	}
	var cpu, mem int64
	for _, pod := range pods {
		item, ok := byName[pod.Name]
		if !ok || duplicates[pod.Name] || (!pod.CreationTimestamp.IsZero() && item.Timestamp.Before(pod.CreationTimestamp.Time)) || (pod.UID != "" && item.Metadata.UID != "" && pod.UID != item.Metadata.UID) || item.Timestamp.IsZero() || item.Timestamp.Before(s.SampledAt.Add(-5*time.Minute)) || item.Timestamp.After(s.SampledAt.Add(time.Minute)) {
			continue
		}
		containers := map[string]corev1.ResourceList{}
		duplicateContainer := false
		for _, c := range item.Containers {
			if _, ok := containers[c.Name]; ok {
				duplicateContainer = true
			}
			containers[c.Name] = c.Usage
		}
		names := []string{}
		for _, c := range pod.Spec.Containers {
			names = append(names, c.Name)
		}
		for _, c := range pod.Spec.InitContainers {
			if c.RestartPolicy != nil && *c.RestartPolicy == corev1.ContainerRestartPolicyAlways {
				names = append(names, c.Name)
			}
		}
		for _, status := range pod.Status.EphemeralContainerStatuses {
			if status.State.Running != nil {
				names = append(names, status.Name)
			}
		}
		cpuOK, memOK := len(names) > 0 && !duplicateContainer, len(names) > 0 && !duplicateContainer
		var pc, pm int64
		for _, name := range names {
			values := containers[name]
			cq, cok := values[corev1.ResourceCPU]
			mq, mok := values[corev1.ResourceMemory]
			cpuOK = cpuOK && cok && cq.Sign() >= 0
			memOK = memOK && mok && mq.Sign() >= 0
			pc += cq.MilliValue()
			pm += mq.Value()
		}
		if cpuOK {
			cpu += pc
			s.MetricsCoverage.CPUMeasuredPods++
		}
		if memOK {
			mem += pm
			s.MetricsCoverage.MemoryMeasuredPods++
		}
		if cpuOK || memOK {
			stamp := item.Timestamp
			if s.MetricsCoverage.OldestSampleAt == nil || stamp.Before(*s.MetricsCoverage.OldestSampleAt) {
				s.MetricsCoverage.OldestSampleAt = &stamp
			}
			if s.MetricsCoverage.NewestSampleAt == nil || stamp.After(*s.MetricsCoverage.NewestSampleAt) {
				s.MetricsCoverage.NewestSampleAt = &stamp
			}
		}
	}
	if s.MetricsCoverage.CPUMeasuredPods == len(pods) {
		s.Usage.CPUActualMilli = &cpu
	} else {
		s.Missing = append(s.Missing, "cpu_metrics")
	}
	if s.MetricsCoverage.MemoryMeasuredPods == len(pods) {
		s.Usage.MemActualBytes = &mem
	} else {
		s.Missing = append(s.Missing, "memory_metrics")
	}
}

// Effective pod requests include init peaks and sidecars. Each pod-level request,
// when present, overrides that resource's container aggregate before overhead.
func governanceRequests(spec corev1.PodSpec) (int64, int64) {
	var cpu, mem, sideCPU, sideMem, peakCPU, peakMem int64
	for _, c := range spec.Containers {
		q := c.Resources.Requests[corev1.ResourceCPU]
		cpu += q.MilliValue()
		q = c.Resources.Requests[corev1.ResourceMemory]
		mem += q.Value()
	}
	for _, c := range spec.InitContainers {
		q := c.Resources.Requests[corev1.ResourceCPU]
		ic := q.MilliValue()
		q = c.Resources.Requests[corev1.ResourceMemory]
		im := q.Value()
		if c.RestartPolicy != nil && *c.RestartPolicy == corev1.ContainerRestartPolicyAlways {
			sideCPU += ic
			sideMem += im
			cpu += ic
			mem += im
			ic = sideCPU
			im = sideMem
		} else {
			ic += sideCPU
			im += sideMem
		}
		peakCPU = max(peakCPU, ic)
		peakMem = max(peakMem, im)
	}
	cpu = max(cpu, peakCPU)
	mem = max(mem, peakMem)
	if spec.Resources != nil {
		if q, ok := spec.Resources.Requests[corev1.ResourceCPU]; ok {
			cpu = q.MilliValue()
		}
		if q, ok := spec.Resources.Requests[corev1.ResourceMemory]; ok {
			mem = q.Value()
		}
	}

	q := spec.Overhead[corev1.ResourceCPU]
	cpu += q.MilliValue()
	q = spec.Overhead[corev1.ResourceMemory]
	mem += q.Value()
	return cpu, mem
}
