package k8s

import (
	"context"
	"fmt"
	"github.com/kubeberth/kubeberth/internal/store"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"
	"testing"
)

func TestGovernanceEvidenceAndSleepReduction(t *testing.T) {
	zero := int32(0)
	cs := fake.NewSimpleClientset(
		&corev1.PersistentVolumeClaim{ObjectMeta: metav1.ObjectMeta{Name: "reserved", Namespace: "space"}, Spec: corev1.PersistentVolumeClaimSpec{Resources: corev1.VolumeResourceRequirements{Requests: corev1.ResourceList{corev1.ResourceStorage: resource.MustParse("2Gi")}}}},
		&appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: "app", Namespace: "space"}, Spec: appsv1.DeploymentSpec{Replicas: &zero, Template: corev1.PodTemplateSpec{Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "app", Resources: corev1.ResourceRequirements{Requests: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("500m"), corev1.ResourceMemory: resource.MustParse("1Gi")}}}}}}}},
	)
	sp := &store.Space{Namespace: "space", Sleeping: true, SleepReplicas: map[string]int32{"Deployment/app": 2}}
	s := collectGovernance(context.Background(), cs, sp)
	if len(s.Missing) != 0 || s.Usage.StorageBytes != 2<<30 || s.SleepingReduction.CPURequestMilli != 1000 || s.SleepingReduction.MemRequestBytes != 2<<30 {
		t.Fatalf("unexpected snapshot coverage or reduction: %+v", s)
	}
	if len(s.Candidates) != 3 {
		t.Fatalf("expected volume, no running, sleeping evidence; got %d", len(s.Candidates))
	}
	cs.PrependReactor("list", "pods", func(ktesting.Action) (bool, runtime.Object, error) { return true, nil, fmt.Errorf("unavailable") })
	s = collectGovernance(context.Background(), cs, sp)
	for _, c := range s.Candidates {
		if c.Kind == "unmounted_volume" || c.Kind == "no_running_instances" {
			t.Fatal("missing pods must not be treated as evidence of idle resources")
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
func TestGovernancePodLevelLiveAndSleepingSnapshot(t *testing.T) {
	zero := int32(0)
	spec := corev1.PodSpec{Resources: &corev1.ResourceRequirements{Requests: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("2500m"), corev1.ResourceMemory: resource.MustParse("2Gi")}}}
	cs := fake.NewSimpleClientset(
		&corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "live", Namespace: "space"}, Spec: spec, Status: corev1.PodStatus{Phase: corev1.PodRunning}},
		&appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: "sleeping-app", Namespace: "space"}, Spec: appsv1.DeploymentSpec{Replicas: &zero, Template: corev1.PodTemplateSpec{Spec: spec}}},
	)
	s := collectGovernance(context.Background(), cs, &store.Space{Namespace: "space", Sleeping: true, SleepReplicas: map[string]int32{"Deployment/sleeping-app": 3}})
	if s.Usage.CPURequestMilli != 2500 || s.Usage.MemRequestBytes != 2<<30 || s.SleepingReduction.CPURequestMilli != 7500 || s.SleepingReduction.MemRequestBytes != 6<<30 {
		t.Fatalf("pod-only budgets must reach current and sleep estimate inputs: %+v", s)
	}
}
