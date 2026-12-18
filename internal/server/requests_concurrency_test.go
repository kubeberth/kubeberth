package server

import (
	"context"
	"encoding/json"
	"github.com/kubeberth/kubeberth/internal/provider"
	"k8s.io/client-go/rest"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
	"github.com/kubeberth/kubeberth/internal/testutil"
)

func reviewCall(handler http.HandlerFunc, id, role, team string) int {
	r := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{}`))
	route := chi.NewRouteContext()
	route.URLParams.Add("id", id)
	ctx := context.WithValue(r.Context(), chi.RouteCtxKey, route)
	ctx = context.WithValue(ctx, identityCtxKey, &ext.Identity{UserID: "reviewer", Username: "reviewer", Role: role, TeamID: team})
	w := httptest.NewRecorder()
	handler(w, r.WithContext(ctx))
	return w.Code
}

func TestConcurrentManualDecisions(t *testing.T) {
	testutil.Stores(t, func(t *testing.T, a, b store.Repository) {
		ctx := context.Background()
		must := func(err error) {
			t.Helper()
			if err != nil {
				t.Fatal(err)
			}
		}
		must(a.CreateCluster(ctx, &store.Cluster{ID: "c"}))
		must(a.CreateSpace(ctx, &store.Space{ID: "s", ClusterID: "c", TeamID: "team-a"}))
		servers := []*Server{{store: a, k8sMgr: k8s.NewManager()}, {store: b, k8sMgr: k8s.NewManager()}}
		for _, mode := range []string{"approve", "mixed"} {
			id := "decision-" + mode
			must(a.CreateResourceRequest(ctx, &store.ResourceRequest{ID: id, Status: "pending", Type: "quota", ClusterID: "c", SpaceID: "s", TeamID: "team-a", TargetQuota: store.ResourceQuotaSpec{CPULimit: "4"}}))
			if code := reviewCall(servers[0].handleRejectRequest, id, "lead", "other-team"); code != 403 {
				t.Fatalf("foreign team returned %d", code)
			}
			var wg sync.WaitGroup
			codes := make(chan int, 16)
			for i := 0; i < 16; i++ {
				wg.Add(1)
				go func(i int) {
					defer wg.Done()
					handler := servers[i%2].handleApproveRequest
					if mode == "mixed" && i%2 == 1 {
						handler = servers[i%2].handleRejectRequest
					}
					codes <- reviewCall(handler, id, "admin", "")
				}(i)
			}
			wg.Wait()
			close(codes)
			success := 0
			for code := range codes {
				if code == 200 {
					success++
				} else if code != 400 {
					t.Errorf("unexpected decision status %d", code)
				}
			}
			if success != 1 {
				t.Fatalf("%s produced %d successful decisions", mode, success)
			}
			got, err := a.GetResourceRequest(ctx, id)
			must(err)
			if got.Status != "approved" && got.Status != "rejected" {
				t.Fatal("decision not terminal")
			}
		}
	})
}

func TestConcurrentProdPromotion(t *testing.T) {
	testutil.Stores(t, func(t *testing.T, a, b store.Repository) {
		ctx := context.Background()
		must := func(err error) {
			t.Helper()
			if err != nil {
				t.Fatal(err)
			}
		}
		must(a.CreateCluster(ctx, &store.Cluster{ID: "c"}))
		must(a.CreateSpace(ctx, &store.Space{ID: "prod", ClusterID: "c", TeamID: "team-a"}))
		must(a.CreateReleaseTrack(ctx, &store.ReleaseTrack{ID: "track", TeamID: "team-a", ProdSpaceID: "prod"}))
		must(a.CreateAppRelease(ctx, &store.AppRelease{ID: "release", TrackID: "track", ProdStatus: "pending"}))
		servers := []*Server{{store: a}, {store: b}}
		var wg sync.WaitGroup
		codes := make(chan int, 12)
		for i := 0; i < 12; i++ {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				codes <- reviewCall(servers[i%2].handlePromoteReleaseToProd, "release", "admin", "")
			}(i)
		}
		wg.Wait()
		close(codes)
		for code := range codes {
			if code != 202 {
				t.Errorf("promotion returned %d", code)
			}
		}
		items, err := a.ListResourceRequests(ctx, "c", "prod", "")
		must(err)
		if len(items) != 1 {
			t.Fatalf("created %d production approvals", len(items))
		}
		rel, err := a.GetAppRelease(ctx, "release")
		must(err)
		if rel.ProdApprovalRequestID != items[0].ID {
			t.Fatal("release points at wrong approval")
		}
		if err := servers[0].executeApprovedProdRelease(ctx, &store.ResourceRequest{ID: "stale", ReleaseID: rel.ID}, "reviewer"); err == nil {
			t.Fatal("stale approval executed")
		}
		must(a.CreateResourceRequest(ctx, &store.ResourceRequest{ID: "old", Type: "release_prod", Status: "pending", ClusterID: "c", SpaceID: "prod", ReleaseID: rel.ID}))
		if code := reviewCall(servers[0].handleRejectRequest, "old", "admin", ""); code != 200 {
			t.Fatalf("old rejection returned %d", code)
		}
		rel, err = a.GetAppRelease(ctx, "release")
		must(err)
		if rel.ProdApprovalRequestID != items[0].ID || rel.ProdStatus != "approval_pending" {
			t.Fatal("stale rejection cleared current approval")
		}
		if code := reviewCall(servers[0].handleDeleteRequest, items[0].ID, "lead", "other-team"); code != 403 {
			t.Fatal("foreign team deleted approval")
		}
		if code := reviewCall(servers[0].handleDeleteRequest, items[0].ID, "admin", ""); code != 200 {
			t.Fatal("cannot delete pending approval")
		}
		rel, err = a.GetAppRelease(ctx, "release")
		must(err)
		if rel.ProdApprovalRequestID != "" || rel.ProdStatus != "pending" {
			t.Fatal("deleted approval left release stuck")
		}
		if code := reviewCall(servers[1].handlePromoteReleaseToProd, "release", "admin", ""); code != 202 {
			t.Fatal("cannot resubmit after deleting approval")
		}
		rel, err = a.GetAppRelease(ctx, "release")
		must(err)
		rel.ProdStatus = "deployed"
		must(a.UpdateAppRelease(ctx, rel))
		if code := reviewCall(servers[0].handlePromoteReleaseToProd, "release", "admin", ""); code != 409 {
			t.Fatal("already deployed release accepted again")
		}
	})
}

func TestConcurrentStorageAllocation(t *testing.T) {
	testutil.Stores(t, func(t *testing.T, a, b store.Repository) {
		ctx := context.Background()
		must := func(err error) {
			t.Helper()
			if err != nil {
				t.Fatal(err)
			}
		}
		var writes atomic.Int32
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost || !strings.HasSuffix(r.URL.Path, "/persistentvolumeclaims") {
				w.WriteHeader(404)
				return
			}
			writes.Add(1)
			var pvc map[string]any
			if err := json.NewDecoder(r.Body).Decode(&pvc); err != nil {
				w.WriteHeader(400)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(201)
			json.NewEncoder(w).Encode(pvc)
		}))
		defer upstream.Close()
		must(a.CreateCluster(ctx, &store.Cluster{ID: "c"}))
		must(a.CreateSpace(ctx, &store.Space{ID: "s", ClusterID: "c", Namespace: "isolated"}))
		for _, id := range []string{"storage-a", "storage-b"} {
			must(a.CreateResourceRequest(ctx, &store.ResourceRequest{ID: id, MemberID: id, Type: "storage", Status: "pending", ClusterID: "c", SpaceID: "s", Namespace: "isolated", VolumeName: "data", Size: "1Gi"}))
		}
		mgr := k8s.NewManager()
		must(mgr.RegisterRestConfig("c", &rest.Config{Host: upstream.URL, ContentConfig: rest.ContentConfig{ContentType: "application/json", AcceptContentTypes: "application/json"}}))
		servers := []*Server{{store: a, k8sMgr: mgr, providers: provider.NewRegistry()}, {store: b, k8sMgr: mgr, providers: provider.NewRegistry()}}
		var wg sync.WaitGroup
		codes := make(chan int, 12)
		for i := 0; i < 12; i++ {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				codes <- reviewCall(servers[i%2].handleApproveRequest, "storage-a", "admin", "")
			}(i)
		}
		wg.Wait()
		close(codes)
		success := 0
		for code := range codes {
			if code == 200 {
				success++
			} else if code != 400 {
				t.Errorf("allocation returned %d", code)
			}
		}
		if success != 1 || writes.Load() != 1 {
			t.Fatalf("approval success=%d, Kubernetes creates=%d", success, writes.Load())
		}
		if code := reviewCall(servers[1].handleApproveRequest, "storage-b", "admin", ""); code != 409 {
			t.Fatalf("another member's conflicting request returned %d", code)
		}
		if writes.Load() != 1 {
			t.Fatal("conflicting member allocated same resource again")
		}
		attrs, err := a.ListResourceAttributions(ctx, "c", "isolated", "")
		must(err)
		if len(attrs) != 1 || attrs[0].CreatedByUserID != "storage-a" {
			t.Fatal("resource attribution was transferred")
		}
	})
}
