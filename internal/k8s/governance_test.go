package k8s

import (
	"context"
	"fmt"
	"github.com/kubeberth/kubeberth/internal/store"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"
	"testing"
	"time"
)

func TestGovernanceEvidenceAndMissingInventory(t *testing.T) {
	cs := fake.NewSimpleClientset(&corev1.PersistentVolumeClaim{ObjectMeta: metav1.ObjectMeta{Name: "reserved", Namespace: "space"}, Spec: corev1.PersistentVolumeClaimSpec{Resources: corev1.VolumeResourceRequirements{Requests: corev1.ResourceList{corev1.ResourceStorage: resource.MustParse("2Gi")}}}})
	sp := &store.Space{Namespace: "space", Sleeping: true}
	s := collectGovernance(context.Background(), cs, sp)
	if len(s.Missing) != 0 || s.Usage.PVCRequestBytes == nil || *s.Usage.PVCRequestBytes != 2<<30 || s.Usage.CPUActualMilli == nil || *s.Usage.CPUActualMilli != 0 || len(s.Candidates) != 3 {
		t.Fatalf("unexpected empty-pod snapshot: %+v", s)
	}
	cs.PrependReactor("list", "pods", func(ktesting.Action) (bool, runtime.Object, error) { return true, nil, fmt.Errorf("unavailable") })
	s = collectGovernance(context.Background(), cs, sp)
	if s.Usage.CPURequestMilli != nil || s.Usage.CPUActualMilli != nil || s.Usage.PodCount != nil {
		t.Fatal("unavailable inventory must be unknown")
	}
	for _, c := range s.Candidates {
		if c.Kind == "unmounted_volume" || c.Kind == "no_running_instances" {
			t.Fatal("missing pods must not be idle evidence")
		}
	}
}
func TestGovernancePodRequests(t *testing.T) {
	spec := corev1.PodSpec{Containers: []corev1.Container{{Resources: corev1.ResourceRequirements{Requests: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("100m")}}}}, InitContainers: []corev1.Container{{Resources: corev1.ResourceRequirements{Requests: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("900m")}}}}, Overhead: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("50m")}}
	cpu, _ := governanceRequests(spec)
	if cpu != 950 {
		t.Fatalf("init peak and overhead: got %d", cpu)
	}
}

func TestGovernanceEmptyNamespaceNeverReadsCluster(t *testing.T) {
	cs := fake.NewSimpleClientset()
	result := collectGovernance(context.Background(), cs, &store.Space{})
	if len(cs.Actions()) != 0 || len(result.Candidates) != 0 || len(result.Missing) == 0 {
		t.Fatal("empty namespace must not trigger cluster-wide collection")
	}
}

func TestGovernancePodLevelRequestsPerResource(t *testing.T) {
	// Expected values follow Kubernetes v1.32 PodRequests: per-resource pod override, then overhead.
	for _, tc := range []struct {
		name       string
		requests   corev1.ResourceList
		containers bool
		cpu, mem   int64
	}{
		{"pod_only", corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("2"), corev1.ResourceMemory: resource.MustParse("2Gi")}, false, 2050, (2 << 30) + (16 << 20)},
		{"pod_cpu_container_memory", corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("2")}, true, 2050, (1 << 30) + (16 << 20)},
		{"pod_memory_container_cpu", corev1.ResourceList{corev1.ResourceMemory: resource.MustParse("2Gi")}, true, 950, (2 << 30) + (16 << 20)},
		{"explicit_zero_overrides", corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("0"), corev1.ResourceMemory: resource.MustParse("0")}, true, 50, 16 << 20},
		{"empty_pod_resources_falls_back", corev1.ResourceList{}, true, 950, (1 << 30) + (16 << 20)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			spec := corev1.PodSpec{Resources: &corev1.ResourceRequirements{Requests: tc.requests}, Overhead: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("50m"), corev1.ResourceMemory: resource.MustParse("16Mi")}}
			if tc.containers {
				spec.Containers = []corev1.Container{{Resources: corev1.ResourceRequirements{Requests: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("100m"), corev1.ResourceMemory: resource.MustParse("1Gi")}}}}
				spec.InitContainers = []corev1.Container{{Resources: corev1.ResourceRequirements{Requests: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("900m")}}}}
			}
			cpu, mem := governanceRequests(spec)
			if cpu != tc.cpu || mem != tc.mem {
				t.Fatalf("got CPU=%d memory=%d; want CPU=%d memory=%d", cpu, mem, tc.cpu, tc.mem)
			}
		})
	}
}
func TestGovernancePodLevelLiveSnapshot(t *testing.T) {
	spec := corev1.PodSpec{Containers: []corev1.Container{{Name: "app"}}, Resources: &corev1.ResourceRequirements{Requests: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("2500m"), corev1.ResourceMemory: resource.MustParse("2Gi")}}}
	cs := fake.NewSimpleClientset(&corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "live", Namespace: "space"}, Spec: spec, Status: corev1.PodStatus{Phase: corev1.PodRunning}})
	s := collectGovernance(context.Background(), cs, &store.Space{Namespace: "space"})
	if s.Usage.CPURequestMilli == nil || *s.Usage.CPURequestMilli != 2500 || s.Usage.MemRequestBytes == nil || *s.Usage.MemRequestBytes != 2<<30 || s.Usage.CPUActualMilli != nil {
		t.Fatal("pod-only requests must not substitute for missing actual usage")
	}
}

func TestGovernanceActualCoverage(t *testing.T) {
	now := time.Now().UTC()
	metric := func(name string, cpu, mem bool, stamp time.Time) governancePodMetric {
		item := governancePodMetric{Metadata: metav1.ObjectMeta{Name: name, Namespace: "space"}, Timestamp: stamp}
		values := corev1.ResourceList{}
		if cpu {
			values[corev1.ResourceCPU] = resource.MustParse("25m")
		}
		if mem {
			values[corev1.ResourceMemory] = resource.MustParse("64Mi")
		}
		item.Containers = append(item.Containers, struct {
			Name  string              `json:"name"`
			Usage corev1.ResourceList `json:"usage"`
		}{Name: "app", Usage: values})
		return item
	}
	for _, tc := range []struct {
		name               string
		items              []governancePodMetric
		err                error
		cpuPods, memPods   int
		cpuKnown, memKnown bool
	}{
		{"complete", []governancePodMetric{metric("one", true, true, now), metric("two", true, true, now)}, nil, 2, 2, true, true},
		{"forbidden", nil, fmt.Errorf("forbidden"), 0, 0, false, false},
		{"not_collected", nil, nil, 0, 0, false, false},
		{"partial", []governancePodMetric{metric("one", true, true, now)}, nil, 1, 1, false, false},
		{"per_dimension", []governancePodMetric{metric("one", true, true, now), metric("two", true, false, now)}, nil, 2, 1, true, false},
		{"stale", []governancePodMetric{metric("one", true, true, now.Add(-10*time.Minute)), metric("two", true, true, now)}, nil, 1, 1, false, false},
		{"missing_timestamp", []governancePodMetric{metric("one", true, true, time.Time{}), metric("two", true, true, now)}, nil, 1, 1, false, false},
		{"duplicate", []governancePodMetric{metric("one", true, true, now), metric("one", true, true, now), metric("two", true, true, now)}, nil, 1, 1, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cs := fake.NewSimpleClientset()
			for _, name := range []string{"one", "two"} {
				_, err := cs.CoreV1().Pods("space").Create(context.Background(), &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "space"}, Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "app"}}}, Status: corev1.PodStatus{Phase: corev1.PodRunning}}, metav1.CreateOptions{})
				if err != nil {
					t.Fatal(err)
				}
			}
			s := collectGovernanceWithMetrics(context.Background(), cs, &store.Space{Namespace: "space"}, func(_ context.Context, ns string) ([]governancePodMetric, error) {
				if ns != "space" {
					t.Fatal("metrics escaped authorized namespace")
				}
				return tc.items, tc.err
			})
			if (s.Usage.CPUActualMilli != nil) != tc.cpuKnown || (s.Usage.MemActualBytes != nil) != tc.memKnown || s.MetricsCoverage.CPUMeasuredPods != tc.cpuPods || s.MetricsCoverage.MemoryMeasuredPods != tc.memPods {
				t.Fatalf("unexpected actual coverage: %+v", s)
			}
			if tc.cpuKnown && *s.Usage.CPUActualMilli != 50 {
				t.Fatal("actual CPU must come from metrics, not zero requests")
			}
			if tc.memKnown && *s.Usage.MemActualBytes != 128<<20 {
				t.Fatal("actual memory must come from metrics")
			}
			if s.MetricsCoverage.ExpectedPods == nil || *s.MetricsCoverage.ExpectedPods != 2 {
				t.Fatal("missing denominator")
			}
		})
	}
}

func TestGovernanceNoPodsAndMissingPVC(t *testing.T) {
	cs := fake.NewSimpleClientset()
	cs.PrependReactor("list", "persistentvolumeclaims", func(ktesting.Action) (bool, runtime.Object, error) { return true, nil, fmt.Errorf("forbidden") })
	s := collectGovernanceWithMetrics(context.Background(), cs, &store.Space{Namespace: "space"}, func(context.Context, string) ([]governancePodMetric, error) {
		t.Fatal("no active pods need no metrics request")
		return nil, nil
	})
	if s.Usage.CPUActualMilli == nil || *s.Usage.CPUActualMilli != 0 || s.Usage.MemActualBytes == nil || *s.Usage.MemActualBytes != 0 || s.Usage.PVCRequestBytes != nil {
		t.Fatal("known empty pods must be zero; inaccessible PVCs must stay unknown")
	}
}

func TestGovernancePodIdentityAndDebugCoverage(t *testing.T) {
	now := time.Now().UTC()
	created := now.Add(-time.Minute)
	for _, tc := range []struct {
		name                string
		timestamp           time.Time
		uid                 string
		debug, runningDebug bool
		known               bool
		cpu                 int64
	}{
		{"sample_before_recreation", created.Add(-time.Second), "", false, false, false, 0},
		{"different_uid", now, "previous-pod", false, false, false, 0},
		{"same_uid", now, "current-pod", false, false, true, 25},
		{"uid_not_reported", now, "", false, false, true, 25},
		{"debug_missing", now, "current-pod", false, true, false, 0},
		{"debug_counted", now, "current-pod", true, true, true, 35},
	} {
		t.Run(tc.name, func(t *testing.T) {
			pod := corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "stable-name", Namespace: "space", UID: "current-pod", CreationTimestamp: metav1.NewTime(created)}, Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "app"}}}}
			if tc.runningDebug {
				pod.Status.EphemeralContainerStatuses = []corev1.ContainerStatus{{Name: "debug", State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}}}
			}
			item := governancePodMetric{Metadata: metav1.ObjectMeta{Name: "stable-name", Namespace: "space"}, Timestamp: tc.timestamp}
			item.Metadata.UID = types.UID(tc.uid)
			item.Containers = append(item.Containers, struct {
				Name  string              `json:"name"`
				Usage corev1.ResourceList `json:"usage"`
			}{Name: "app", Usage: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("25m"), corev1.ResourceMemory: resource.MustParse("64Mi")}})
			if tc.debug {
				item.Containers = append(item.Containers, struct {
					Name  string              `json:"name"`
					Usage corev1.ResourceList `json:"usage"`
				}{Name: "debug", Usage: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("10m"), corev1.ResourceMemory: resource.MustParse("16Mi")}})
			}
			s := GovernanceSnapshot{SampledAt: now}
			applyGovernanceMetrics(&s, []corev1.Pod{pod}, []governancePodMetric{item}, "space")
			if (s.Usage.CPUActualMilli != nil) != tc.known || (s.Usage.MemActualBytes != nil) != tc.known {
				t.Fatal("stale identity or unmeasured running debug container must not report full coverage")
			}
			if tc.known && (*s.Usage.CPUActualMilli != tc.cpu || s.MetricsCoverage.CPUMeasuredPods != 1) {
				t.Fatal("all running containers must contribute to actual usage")
			}
		})
	}
}
