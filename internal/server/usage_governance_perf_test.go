package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/rest"
)

type perfCountingRepo struct {
	store.Repository
	mu            sync.Mutex
	getCluster    int
	listAttrsByCl map[string]int
}

func newPerfCountingRepo(inner store.Repository) *perfCountingRepo {
	return &perfCountingRepo{Repository: inner, listAttrsByCl: map[string]int{}}
}

func (r *perfCountingRepo) GetCluster(ctx context.Context, id string) (*store.Cluster, error) {
	r.mu.Lock()
	r.getCluster++
	r.mu.Unlock()
	return r.Repository.GetCluster(ctx, id)
}

func (r *perfCountingRepo) ListResourceAttributions(ctx context.Context, clusterID, namespace, res string) ([]*store.ResourceAttribution, error) {
	r.mu.Lock()
	r.listAttrsByCl[clusterID]++
	r.mu.Unlock()
	return r.Repository.ListResourceAttributions(ctx, clusterID, namespace, res)
}

func (r *perfCountingRepo) getClusterCalls() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.getCluster
}

type srvRoundTripFunc func(*http.Request) (*http.Response, error)

func (f srvRoundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func mockClusterTransport(rtt time.Duration) http.RoundTripper {
	return srvRoundTripFunc(func(r *http.Request) (*http.Response, error) {
		if err := r.Context().Err(); err != nil {
			return nil, err
		}
		if rtt > 0 {
			select {
			case <-time.After(rtt):
			case <-r.Context().Done():
				return nil, r.Context().Err()
			}
		}
		rec := httptest.NewRecorder()
		rec.Header().Set("Content-Type", "application/json")
		p := r.URL.Path
		switch {
		case p == "/api/v1/nodes":
			_ = json.NewEncoder(rec).Encode(corev1.NodeList{
				TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "NodeList"},
				Items: []corev1.Node{{
					ObjectMeta: metav1.ObjectMeta{Name: "node-1"},
					Status: corev1.NodeStatus{Allocatable: corev1.ResourceList{
						corev1.ResourceCPU:    resource.MustParse("8"),
						corev1.ResourceMemory: resource.MustParse("32Gi"),
						corev1.ResourcePods:   resource.MustParse("110"),
					}},
				}},
			})
		case strings.HasPrefix(p, "/apis/metrics.k8s.io/v1beta1/"):
			_ = json.NewEncoder(rec).Encode(map[string]any{"apiVersion": "metrics.k8s.io/v1beta1", "kind": "PodMetricsList", "items": []any{}})
		case strings.HasSuffix(p, "/pods"):
			_ = json.NewEncoder(rec).Encode(corev1.PodList{TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "PodList"}})
		case strings.HasSuffix(p, "/persistentvolumeclaims"):
			_ = json.NewEncoder(rec).Encode(corev1.PersistentVolumeClaimList{TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "PersistentVolumeClaimList"}})
		case strings.HasSuffix(p, "/deployments"):
			_ = json.NewEncoder(rec).Encode(appsv1.DeploymentList{TypeMeta: metav1.TypeMeta{APIVersion: "apps/v1", Kind: "DeploymentList"}})
		case strings.HasSuffix(p, "/replicasets"):
			_ = json.NewEncoder(rec).Encode(appsv1.ReplicaSetList{TypeMeta: metav1.TypeMeta{APIVersion: "apps/v1", Kind: "ReplicaSetList"}})
		case strings.HasSuffix(p, "/statefulsets"):
			_ = json.NewEncoder(rec).Encode(appsv1.StatefulSetList{TypeMeta: metav1.TypeMeta{APIVersion: "apps/v1", Kind: "StatefulSetList"}})
		case strings.HasSuffix(p, "/daemonsets"):
			_ = json.NewEncoder(rec).Encode(appsv1.DaemonSetList{TypeMeta: metav1.TypeMeta{APIVersion: "apps/v1", Kind: "DaemonSetList"}})
		case strings.HasSuffix(p, "/cronjobs"):
			_ = json.NewEncoder(rec).Encode(batchv1.CronJobList{TypeMeta: metav1.TypeMeta{APIVersion: "batch/v1", Kind: "CronJobList"}})
		default:
			rec.WriteHeader(http.StatusNotFound)
		}
		resp := rec.Result()
		resp.Request = r
		return resp, nil
	})
}

func TestHandleUsageSummaryRoleScopeAndClusterAttrPruning(t *testing.T) {
	ctx := context.Background()
	raw := store.NewMemoryStore()
	_ = raw.CreateCluster(ctx, &store.Cluster{ID: "cl-a", Name: "Cluster A"})
	_ = raw.CreateCluster(ctx, &store.Cluster{ID: "cl-b", Name: "Cluster B"})
	_ = raw.CreateTeam(ctx, &store.Team{ID: "team-a", Name: "Team A"})
	_ = raw.CreateTeam(ctx, &store.Team{ID: "team-b", Name: "Team B"})
	_ = raw.CreateMember(ctx, &store.Member{ID: "m-a", Username: "a", TeamID: "team-a"})
	_ = raw.CreateMember(ctx, &store.Member{ID: "m-b", Username: "b", TeamID: "team-b"})
	_ = raw.CreateSpace(ctx, &store.Space{ID: "sp-a", Name: "Space A", ClusterID: "cl-a", TeamID: "team-a", Namespace: "ns-a"})
	_ = raw.CreateSpace(ctx, &store.Space{ID: "sp-b", Name: "Space B", ClusterID: "cl-b", TeamID: "team-b", Namespace: "ns-b"})

	repo := newPerfCountingRepo(raw)
	mgr := k8s.NewManager()
	for _, cid := range []string{"cl-a", "cl-b"} {
		if err := mgr.RegisterRestConfig(cid, &rest.Config{
			Host: "http://mock-k8s.local", QPS: 80, Burst: 160, Transport: mockClusterTransport(0),
		}); err != nil {
			t.Fatalf("RegisterRestConfig(%s): %v", cid, err)
		}
	}
	s := &Server{store: repo, k8sMgr: mgr}

	// Dev must be forbidden.
	devReq := httptest.NewRequest(http.MethodGet, "/api/v1/usage", nil)
	devReq = devReq.WithContext(context.WithValue(devReq.Context(), identityCtxKey, &ext.Identity{Role: "dev", TeamID: "team-a", UserID: "m-a"}))
	devRec := httptest.NewRecorder()
	s.handleUsageSummary(devRec, devReq)
	if devRec.Code != http.StatusForbidden {
		t.Fatalf("dev status = %d, want 403", devRec.Code)
	}

	// Team lead of team-a only sees team-a/sp-a and must NOT query ListResourceAttributions for cl-b.
	leadReq := httptest.NewRequest(http.MethodGet, "/api/v1/usage", nil)
	leadReq = leadReq.WithContext(context.WithValue(leadReq.Context(), identityCtxKey, &ext.Identity{
		Role: "lead", TeamID: "team-a", UserID: "m-a",
		Memberships: []store.TeamMembership{{TeamID: "team-a", Role: "lead"}},
	}))
	leadRec := httptest.NewRecorder()
	s.handleUsageSummary(leadRec, leadReq)
	if leadRec.Code != http.StatusOK {
		t.Fatalf("lead status = %d, want 200", leadRec.Code)
	}
	var leadBody k8s.UsageSummary
	if err := json.Unmarshal(leadRec.Body.Bytes(), &leadBody); err != nil {
		t.Fatalf("decode lead usage: %v", err)
	}
	if len(leadBody.Teams) != 1 || leadBody.Teams[0].TeamID != "team-a" || len(leadBody.Spaces) != 1 || leadBody.Spaces[0].SpaceID != "sp-a" {
		t.Fatalf("lead scope leaked or incomplete: %+v", leadBody)
	}
	if repo.listAttrsByCl["cl-a"] != 1 || repo.listAttrsByCl["cl-b"] != 0 {
		t.Fatalf("expected ListResourceAttributions only for cl-a, got %+v", repo.listAttrsByCl)
	}
}

func TestHandleGovernanceDeduplicatesClusterLookupsAndPreservesOrder(t *testing.T) {
	ctx := context.Background()
	raw := store.NewMemoryStore()
	_ = raw.CreateCluster(ctx, &store.Cluster{ID: "cl-1", Name: "Cluster 1"})
	_ = raw.CreateCluster(ctx, &store.Cluster{ID: "cl-2", Name: "Cluster 2"})
	for i := 0; i < 6; i++ {
		cid := "cl-1"
		if i%2 == 1 {
			cid = "cl-2"
		}
		_ = raw.CreateSpace(ctx, &store.Space{
			ID: "sp-" + string(rune('a'+i)), Name: "Space " + string(rune('a'+i)),
			ClusterID: cid, TeamID: "team-1", Namespace: "ns-" + string(rune('a'+i)), OwnerMemberID: "m-1",
		})
	}

	repo := newPerfCountingRepo(raw)
	mgr := k8s.NewManager()
	for _, cid := range []string{"cl-1", "cl-2"} {
		if err := mgr.RegisterRestConfig(cid, &rest.Config{
			Host: "http://mock-k8s.local", QPS: 80, Burst: 160, Transport: mockClusterTransport(5 * time.Millisecond),
		}); err != nil {
			t.Fatalf("RegisterRestConfig(%s): %v", cid, err)
		}
	}
	s := &Server{store: repo, k8sMgr: mgr}

	req := httptest.NewRequest(http.MethodGet, "/api/v1/governance", nil)
	req = req.WithContext(context.WithValue(req.Context(), identityCtxKey, &ext.Identity{Role: "admin", UserID: "m-admin"}))
	rec := httptest.NewRecorder()
	s.handleGovernance(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if got := repo.getClusterCalls(); got != 2 {
		t.Fatalf("GetCluster calls = %d, want 2 (deduplicated per unique cluster)", got)
	}

	var body struct {
		Spaces   []governanceSpace     `json:"spaces"`
		Clusters []k8s.ClusterCapacity `json:"clusters"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode governance: %v", err)
	}
	if len(body.Spaces) != 6 {
		t.Fatalf("spaces len = %d, want 6", len(body.Spaces))
	}
	if len(body.Clusters) != 2 {
		t.Fatalf("clusters len = %d, want 2", len(body.Clusters))
	}
	// Verify deterministic order matches first-seen cluster order from spaces.
	wantFirst := body.Spaces[0].ClusterID
	if body.Clusters[0].ClusterID != wantFirst {
		t.Fatalf("cluster capacity order mismatch: got %s first, want %s", body.Clusters[0].ClusterID, wantFirst)
	}

	// Verify cancelled context does not hang or panic.
	cancelCtx, cancel := context.WithCancel(context.Background())
	cancel()
	cReq := httptest.NewRequest(http.MethodGet, "/api/v1/governance", nil).WithContext(
		context.WithValue(cancelCtx, identityCtxKey, &ext.Identity{Role: "admin", UserID: "m-admin"}),
	)
	cRec := httptest.NewRecorder()
	s.handleGovernance(cRec, cReq)
	if cRec.Code != http.StatusOK && cRec.Code != http.StatusInternalServerError {
		t.Fatalf("unexpected status on cancelled context: %d", cRec.Code)
	}
}
