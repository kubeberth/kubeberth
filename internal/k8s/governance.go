package k8s

import (
	"context"
	"github.com/kubeberth/kubeberth/internal/store"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"time"
)

// GovernanceSnapshot is a request snapshot, never a metered usage or billing record.
type GovernanceSnapshot struct {
	SampledAt         time.Time             `json:"sampledAt"`
	Usage             UsageMetrics          `json:"usage"`
	SleepingReduction UsageMetrics          `json:"sleepingReduction"`
	Missing           []string              `json:"missing"`
	Candidates        []GovernanceCandidate `json:"candidates"`
}
type GovernanceCandidate struct {
	Kind       string    `json:"kind"`
	Resource   string    `json:"resource,omitempty"`
	EvidenceAt time.Time `json:"evidenceAt"`
}

func (m *Manager) CollectGovernance(ctx context.Context, c *store.Cluster, sp *store.Space) GovernanceSnapshot {
	cc, err := m.GetClient(c)
	if err != nil {
		return GovernanceSnapshot{SampledAt: time.Now().UTC(), Missing: []string{"cluster_connection"}, Candidates: []GovernanceCandidate{}}
	}
	return collectGovernance(ctx, cc.Clientset, sp)
}

// Namespace-scoped reads deliberately avoid cluster-wide inventory. The handler bounds concurrency and time.
func collectGovernance(ctx context.Context, cs kubernetes.Interface, sp *store.Space) GovernanceSnapshot {
	s := GovernanceSnapshot{SampledAt: time.Now().UTC(), Missing: []string{}, Candidates: []GovernanceCandidate{}}
	if sp.Namespace == "" {
		s.Missing = []string{"pods", "persistentvolumeclaims", "namespace"}
		return s
	}
	pods, pe := cs.CoreV1().Pods(sp.Namespace).List(ctx, metav1.ListOptions{})
	claims, ce := cs.CoreV1().PersistentVolumeClaims(sp.Namespace).List(ctx, metav1.ListOptions{})
	mounted := map[string]bool{}
	if pe != nil {
		s.Missing = append(s.Missing, "pods")
	} else {
		for _, p := range pods.Items {
			if p.Status.Phase == corev1.PodSucceeded || p.Status.Phase == corev1.PodFailed {
				continue
			}
			for _, v := range p.Spec.Volumes {
				if v.PersistentVolumeClaim != nil {
					mounted[v.PersistentVolumeClaim.ClaimName] = true
				}
			}
			s.Usage.PodCount++
			if p.Status.Phase == corev1.PodRunning {
				s.Usage.RunningPods++
			}
			cpu, mem := governanceRequests(p.Spec)
			s.Usage.CPURequestMilli += cpu
			s.Usage.MemRequestBytes += mem
		}
		if s.Usage.RunningPods == 0 {
			s.Candidates = append(s.Candidates, GovernanceCandidate{Kind: "no_running_instances", EvidenceAt: s.SampledAt})
		}
	}
	if ce != nil {
		s.Missing = append(s.Missing, "persistentvolumeclaims")
	} else {
		for _, v := range claims.Items {
			q := v.Spec.Resources.Requests[corev1.ResourceStorage]
			s.Usage.StorageBytes += q.Value()
			if pe == nil && !mounted[v.Name] {
				s.Candidates = append(s.Candidates, GovernanceCandidate{Kind: "unmounted_volume", Resource: v.Name, EvidenceAt: s.SampledAt})
			}
		}
	}
	if sp.Sleeping {
		if len(sp.SleepReplicas) == 0 {
			s.Missing = append(s.Missing, "sleep_baseline")
		}
		s.Candidates = append(s.Candidates, GovernanceCandidate{Kind: "sleeping", EvidenceAt: sp.UpdatedAt})
		deps, de := cs.AppsV1().Deployments(sp.Namespace).List(ctx, metav1.ListOptions{})
		sts, se := cs.AppsV1().StatefulSets(sp.Namespace).List(ctx, metav1.ListOptions{})
		if de != nil {
			s.Missing = append(s.Missing, "sleep_deployments")
		} else {
			for _, d := range deps.Items {
				cpu, mem := governanceRequests(d.Spec.Template.Spec)
				n := sp.SleepReplicas["Deployment/"+d.Name]
				if n > 0 && d.Spec.Replicas != nil && *d.Spec.Replicas == 0 {
					s.SleepingReduction.CPURequestMilli += cpu * int64(n)
					s.SleepingReduction.MemRequestBytes += mem * int64(n)
				}
			}
		}
		if se != nil {
			s.Missing = append(s.Missing, "sleep_statefulsets")
		} else {
			for _, d := range sts.Items {
				cpu, mem := governanceRequests(d.Spec.Template.Spec)
				n := sp.SleepReplicas["StatefulSet/"+d.Name]
				if n > 0 && d.Spec.Replicas != nil && *d.Spec.Replicas == 0 {
					s.SleepingReduction.CPURequestMilli += cpu * int64(n)
					s.SleepingReduction.MemRequestBytes += mem * int64(n)
				}
			}
		}
	}
	return s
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
