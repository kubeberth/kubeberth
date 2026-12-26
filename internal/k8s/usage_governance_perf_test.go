package k8s

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kubeberth/kubeberth/internal/store"
	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/rest"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

type countingK8sMock struct {
	rtt         time.Duration
	mu          sync.Mutex
	paths       map[string]int
	inflight    int64
	maxInflight int64
	handler     func(w http.ResponseWriter, r *http.Request)
}

func newCountingK8sMock(rtt time.Duration, handler func(w http.ResponseWriter, r *http.Request)) *countingK8sMock {
	return &countingK8sMock{rtt: rtt, paths: map[string]int{}, handler: handler}
}

func (m *countingK8sMock) transport() http.RoundTripper {
	return roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if err := r.Context().Err(); err != nil {
			return nil, err
		}
		cur := atomic.AddInt64(&m.inflight, 1)
		for {
			prev := atomic.LoadInt64(&m.maxInflight)
			if cur <= prev || atomic.CompareAndSwapInt64(&m.maxInflight, prev, cur) {
				break
			}
		}
		defer atomic.AddInt64(&m.inflight, -1)

		m.mu.Lock()
		m.paths[r.URL.Path]++
		m.mu.Unlock()

		if m.rtt > 0 {
			select {
			case <-time.After(m.rtt):
			case <-r.Context().Done():
				return nil, r.Context().Err()
			}
		}
		rec := httptest.NewRecorder()
		m.handler(rec, r)
		resp := rec.Result()
		resp.Request = r
		return resp, nil
	})
}

func (m *countingK8sMock) count(path string) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.paths[path]
}

func (m *countingK8sMock) total() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	n := 0
	for _, v := range m.paths {
		n += v
	}
	return n
}

func writeMockJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}

func TestComputeUsageSummaryDeduplicatesAliasNamespacesAndSkipsUnusedReplicaSets(t *testing.T) {
	now := metav1.NewTime(time.Now().UTC().Add(-10 * time.Minute))
	mock := newCountingK8sMock(0, func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		switch {
		case p == "/apis/metrics.k8s.io/v1beta1/pods":
			writeMockJSON(w, map[string]any{
				"apiVersion": "metrics.k8s.io/v1beta1",
				"kind":       "PodMetricsList",
				"items": []map[string]any{
					{
						"metadata": map[string]string{"name": "web-pod-1", "namespace": "ns-with-attr"},
						"containers": []map[string]any{
							{"usage": map[string]string{"cpu": "120m", "memory": "128Mi"}},
						},
					},
				},
			})
		case p == "/api/v1/namespaces/ns-with-attr/pods":
			writeMockJSON(w, corev1.PodList{
				TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "PodList"},
				Items: []corev1.Pod{{
					ObjectMeta: metav1.ObjectMeta{
						Name: "web-pod-1", Namespace: "ns-with-attr", CreationTimestamp: now,
						OwnerReferences: []metav1.OwnerReference{{Kind: "ReplicaSet", Name: "web-rs-1"}},
					},
					Spec: corev1.PodSpec{
						Containers: []corev1.Container{{
							Name: "web",
							Resources: corev1.ResourceRequirements{
								Requests: corev1.ResourceList{
									corev1.ResourceCPU:    resource.MustParse("250m"),
									corev1.ResourceMemory: resource.MustParse("256Mi"),
								},
							},
						}},
					},
					Status: corev1.PodStatus{Phase: corev1.PodRunning},
				}},
			})
		case p == "/apis/apps/v1/namespaces/ns-with-attr/replicasets":
			writeMockJSON(w, appsv1.ReplicaSetList{
				TypeMeta: metav1.TypeMeta{APIVersion: "apps/v1", Kind: "ReplicaSetList"},
				Items: []appsv1.ReplicaSet{{
					ObjectMeta: metav1.ObjectMeta{
						Name: "web-rs-1", Namespace: "ns-with-attr",
						OwnerReferences: []metav1.OwnerReference{{Kind: "Deployment", Name: "web"}},
					},
				}},
			})
		case p == "/apis/apps/v1/namespaces/ns-with-attr/deployments":
			writeMockJSON(w, appsv1.DeploymentList{
				TypeMeta: metav1.TypeMeta{APIVersion: "apps/v1", Kind: "DeploymentList"},
				Items:    []appsv1.Deployment{{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "ns-with-attr"}}},
			})
		case strings.HasSuffix(p, "/pods"):
			writeMockJSON(w, corev1.PodList{TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "PodList"}})
		case strings.HasSuffix(p, "/persistentvolumeclaims"):
			writeMockJSON(w, corev1.PersistentVolumeClaimList{TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "PersistentVolumeClaimList"}})
		case strings.HasSuffix(p, "/deployments"):
			writeMockJSON(w, appsv1.DeploymentList{TypeMeta: metav1.TypeMeta{APIVersion: "apps/v1", Kind: "DeploymentList"}})
		case strings.HasSuffix(p, "/replicasets"):
			writeMockJSON(w, appsv1.ReplicaSetList{TypeMeta: metav1.TypeMeta{APIVersion: "apps/v1", Kind: "ReplicaSetList"}})
		case strings.HasSuffix(p, "/statefulsets"):
			writeMockJSON(w, appsv1.StatefulSetList{TypeMeta: metav1.TypeMeta{APIVersion: "apps/v1", Kind: "StatefulSetList"}})
		case strings.HasSuffix(p, "/daemonsets"):
			writeMockJSON(w, appsv1.DaemonSetList{TypeMeta: metav1.TypeMeta{APIVersion: "apps/v1", Kind: "DaemonSetList"}})
		case strings.HasSuffix(p, "/cronjobs"):
			writeMockJSON(w, batchv1.CronJobList{TypeMeta: metav1.TypeMeta{APIVersion: "batch/v1", Kind: "CronJobList"}})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})

	mgr := NewManager()
	if err := mgr.RegisterRestConfig("cl-1", &rest.Config{
		Host: "http://mock-k8s.local", QPS: 80, Burst: 160, Transport: mock.transport(),
	}); err != nil {
		t.Fatalf("RegisterRestConfig: %v", err)
	}

	clusters := []*store.Cluster{{ID: "cl-1", Name: "Cluster 1"}}
	teams := []*store.Team{{ID: "t-1", Name: "Team 1"}}
	members := []*store.Member{{ID: "m-1", Username: "alice", DisplayName: "Alice", TeamID: "t-1"}}
	spaces := []*store.Space{
		{ID: "sp-1", Name: "Space A", ClusterID: "cl-1", TeamID: "t-1", Namespace: "ns-with-attr"},
		{ID: "sp-2", Name: "Space A Alias", ClusterID: "cl-1", TeamID: "t-1", Namespace: "ns-with-attr"},
		{ID: "sp-3", Name: "Space NoAttr", ClusterID: "cl-1", TeamID: "t-1", Namespace: "ns-no-attr"},
	}
	attrs := map[string][]*store.ResourceAttribution{
		"cl-1": {
			{ClusterID: "cl-1", Namespace: "ns-with-attr", APIGroup: "apps", Resource: "deployments", Name: "web", CreatedByUserID: "m-1"},
		},
	}

	summary := mgr.ComputeUsageSummary(context.Background(), "", clusters, teams, members, spaces, attrs)
	if !summary.HasLiveMetrics {
		t.Fatal("expected HasLiveMetrics=true")
	}
	// Alias spaces share one fetch per namespace.
	if got := mock.count("/api/v1/namespaces/ns-with-attr/pods"); got != 1 {
		t.Fatalf("ns-with-attr pods calls = %d, want 1", got)
	}
	// ReplicaSets fetched ONLY where deployment attribution exists.
	if got := mock.count("/apis/apps/v1/namespaces/ns-with-attr/replicasets"); got != 1 {
		t.Fatalf("ns-with-attr replicasets calls = %d, want 1", got)
	}
	if got := mock.count("/apis/apps/v1/namespaces/ns-no-attr/replicasets"); got != 0 {
		t.Fatalf("ns-no-attr replicasets calls = %d, want 0", got)
	}
	// Attribution resolved via ReplicaSet -> Deployment -> member m-1.
	if len(summary.Members) != 1 || summary.Members[0].Usage.CPUActualMilli != 240 || summary.Members[0].Usage.CPURequestMilli != 500 || summary.Members[0].Usage.WorkloadCount != 2 {
		t.Fatalf("unexpected member usage: %+v", summary.Members)
	}
	if len(summary.Spaces) != 3 {
		t.Fatalf("spaces len = %d, want 3", len(summary.Spaces))
	}
}

func TestComputeUsageSummaryEmptyNamespaceNeverCallsClusterWide(t *testing.T) {
	mock := newCountingK8sMock(0, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/apis/metrics.k8s.io/v1beta1/pods" {
			writeMockJSON(w, map[string]any{"items": []any{}})
			return
		}
		t.Errorf("unexpected cluster-wide or namespace list call: %s", r.URL.Path)
		w.WriteHeader(http.StatusForbidden)
	})
	mgr := NewManager()
	if err := mgr.RegisterRestConfig("cl-1", &rest.Config{
		Host: "http://mock-k8s.local", QPS: 80, Burst: 160, Transport: mock.transport(),
	}); err != nil {
		t.Fatalf("RegisterRestConfig: %v", err)
	}

	summary := mgr.ComputeUsageSummary(
		context.Background(), "",
		[]*store.Cluster{{ID: "cl-1", Name: "Cluster 1"}},
		[]*store.Team{{ID: "t-1", Name: "Team 1"}},
		nil,
		[]*store.Space{{ID: "sp-empty", Name: "Empty NS", ClusterID: "cl-1", TeamID: "t-1", Namespace: ""}},
		nil,
	)
	if len(summary.Spaces) != 1 || summary.Spaces[0].SpaceID != "sp-empty" {
		t.Fatalf("expected empty-ns space row, got %+v", summary.Spaces)
	}
	if mock.total() != 1 {
		t.Fatalf("expected only metrics call (1), got %d calls", mock.total())
	}
}

func TestComputeUsageSummaryBoundedConcurrencyAndDeterministicOrder(t *testing.T) {
	mock := newCountingK8sMock(8*time.Millisecond, func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		switch {
		case p == "/apis/metrics.k8s.io/v1beta1/pods":
			writeMockJSON(w, map[string]any{"items": []any{}})
		case strings.HasSuffix(p, "/pods"):
			writeMockJSON(w, corev1.PodList{TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "PodList"}})
		case strings.HasSuffix(p, "/persistentvolumeclaims"):
			writeMockJSON(w, corev1.PersistentVolumeClaimList{TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "PersistentVolumeClaimList"}})
		case strings.HasSuffix(p, "/deployments"):
			writeMockJSON(w, appsv1.DeploymentList{TypeMeta: metav1.TypeMeta{APIVersion: "apps/v1", Kind: "DeploymentList"}})
		case strings.HasSuffix(p, "/statefulsets"):
			writeMockJSON(w, appsv1.StatefulSetList{TypeMeta: metav1.TypeMeta{APIVersion: "apps/v1", Kind: "StatefulSetList"}})
		case strings.HasSuffix(p, "/daemonsets"):
			writeMockJSON(w, appsv1.DaemonSetList{TypeMeta: metav1.TypeMeta{APIVersion: "apps/v1", Kind: "DaemonSetList"}})
		case strings.HasSuffix(p, "/cronjobs"):
			writeMockJSON(w, batchv1.CronJobList{TypeMeta: metav1.TypeMeta{APIVersion: "batch/v1", Kind: "CronJobList"}})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})
	mgr := NewManager()
	if err := mgr.RegisterRestConfig("cl-1", &rest.Config{
		Host: "http://mock-k8s.local", QPS: 80, Burst: 160, Transport: mock.transport(),
	}); err != nil {
		t.Fatalf("RegisterRestConfig: %v", err)
	}

	clusters := []*store.Cluster{{ID: "cl-1", Name: "Cluster 1"}}
	teams := []*store.Team{
		{ID: "t-c", Name: "Team C"},
		{ID: "t-a", Name: "Team A"},
		{ID: "t-b", Name: "Team B"},
	}
	members := []*store.Member{
		{ID: "m-2", Username: "b", TeamID: "t-b"},
		{ID: "m-1", Username: "a", TeamID: "t-a"},
	}
	var spaces []*store.Space
	for i := 0; i < 6; i++ {
		spaces = append(spaces, &store.Space{
			ID: "sp-" + string(rune('f'-i)), Name: "SameName", ClusterID: "cl-1", TeamID: "t-a",
			Namespace: "ns-" + string(rune('a'+i)),
		})
	}

	first, _ := json.Marshal(mgr.ComputeUsageSummary(context.Background(), "", clusters, teams, members, spaces, nil))
	if maxIn := atomic.LoadInt64(&mock.maxInflight); maxIn > usageMaxConcurrentK8s {
		t.Fatalf("maxInflight = %d exceeds bound %d", maxIn, usageMaxConcurrentK8s)
	}
	for i := 0; i < 5; i++ {
		next, _ := json.Marshal(mgr.ComputeUsageSummary(context.Background(), "", clusters, teams, members, spaces, nil))
		if string(next) != string(first) {
			t.Fatalf("non-deterministic ordering detected on run %d:\nfirst=%s\nnext=%s", i+1, first, next)
		}
	}
}

func TestComputeUsageSummaryRespectsContextCancel(t *testing.T) {
	mock := newCountingK8sMock(0, func(w http.ResponseWriter, r *http.Request) {
		writeMockJSON(w, map[string]any{"items": []any{}})
	})
	mgr := NewManager()
	if err := mgr.RegisterRestConfig("cl-1", &rest.Config{
		Host: "http://mock-k8s.local", QPS: 80, Burst: 160, Transport: mock.transport(),
	}); err != nil {
		t.Fatalf("RegisterRestConfig: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	_ = mgr.ComputeUsageSummary(
		ctx, "",
		[]*store.Cluster{{ID: "cl-1", Name: "Cluster 1"}},
		[]*store.Team{{ID: "t-1", Name: "Team 1"}},
		nil,
		[]*store.Space{{ID: "sp-1", Name: "S1", ClusterID: "cl-1", TeamID: "t-1", Namespace: "ns-1"}},
		nil,
	)
	if mock.total() != 0 {
		t.Fatalf("cancelled context still issued %d K8s calls", mock.total())
	}
}

func TestCollectGovernanceParallelizesPodsAndPVCsWithoutSkippingMissing(t *testing.T) {
	now := time.Now().UTC()
	mock := newCountingK8sMock(25*time.Millisecond, func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		switch p {
		case "/api/v1/namespaces/ns-a/pods":
			writeMockJSON(w, corev1.PodList{
				TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "PodList"},
				Items: []corev1.Pod{{
					ObjectMeta: metav1.ObjectMeta{Name: "p1", Namespace: "ns-a", UID: types.UID("u1"), CreationTimestamp: metav1.NewTime(now.Add(-time.Minute))},
					Spec: corev1.PodSpec{
						Containers: []corev1.Container{{
							Name: "app",
							Resources: corev1.ResourceRequirements{
								Requests: corev1.ResourceList{
									corev1.ResourceCPU:    resource.MustParse("100m"),
									corev1.ResourceMemory: resource.MustParse("64Mi"),
								},
							},
						}},
					},
					Status: corev1.PodStatus{Phase: corev1.PodRunning},
				}},
			})
		case "/api/v1/namespaces/ns-a/persistentvolumeclaims":
			writeMockJSON(w, corev1.PersistentVolumeClaimList{
				TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "PersistentVolumeClaimList"},
				Items: []corev1.PersistentVolumeClaim{{
					ObjectMeta: metav1.ObjectMeta{Name: "orphan-pvc", Namespace: "ns-a"},
					Spec: corev1.PersistentVolumeClaimSpec{
						Resources: corev1.VolumeResourceRequirements{
							Requests: corev1.ResourceList{corev1.ResourceStorage: resource.MustParse("5Gi")},
						},
					},
				}},
			})
		case "/apis/metrics.k8s.io/v1beta1/namespaces/ns-a/pods":
			writeMockJSON(w, map[string]any{
				"apiVersion": "metrics.k8s.io/v1beta1",
				"kind":       "PodMetricsList",
				"items": []map[string]any{{
					"metadata":  map[string]string{"name": "p1", "namespace": "ns-a", "uid": "u1"},
					"timestamp": now.Format(time.RFC3339),
					"containers": []map[string]any{{
						"name":  "app",
						"usage": map[string]string{"cpu": "40m", "memory": "32Mi"},
					}},
				}},
			})
		default:
			t.Errorf("unexpected K8s path (must stay namespace-scoped): %s", p)
			w.WriteHeader(http.StatusNotFound)
		}
	})

	mgr := NewManager()
	if err := mgr.RegisterRestConfig("cl-1", &rest.Config{
		Host: "http://mock-k8s.local", QPS: 80, Burst: 160, Transport: mock.transport(),
	}); err != nil {
		t.Fatalf("RegisterRestConfig: %v", err)
	}

	snap := mgr.CollectGovernance(context.Background(), &store.Cluster{ID: "cl-1"}, &store.Space{Namespace: "ns-a"})

	if atomic.LoadInt64(&mock.maxInflight) < 2 {
		t.Fatalf("expected Pods and PVCs lists to overlap concurrently, maxInflight=%d", mock.maxInflight)
	}
	if len(snap.Missing) != 0 {
		t.Fatalf("unexpected missing: %+v", snap.Missing)
	}
	if snap.Usage.CPUActualMilli == nil || *snap.Usage.CPUActualMilli != 40 || snap.Usage.PVCRequestBytes == nil || *snap.Usage.PVCRequestBytes != 5<<30 {
		t.Fatalf("unexpected usage: %+v", snap.Usage)
	}
	if len(snap.Candidates) != 1 || snap.Candidates[0].Kind != "unmounted_volume" || snap.Candidates[0].Resource != "orphan-pvc" {
		t.Fatalf("unexpected candidates: %+v", snap.Candidates)
	}
}
