package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/store"
)

func TestPortalSpaceReadOnlyAccess(t *testing.T) {
	repo := store.NewMemoryStore()
	ctx := context.Background()
	s := &Server{store: repo}

	_ = repo.CreateTeam(ctx, &store.Team{ID: "t1", Name: "订单业务组"})
	_ = repo.CreateTeam(ctx, &store.Team{ID: "t2", Name: "其他团队"})
	_ = repo.CreateCluster(ctx, &store.Cluster{ID: "c1", Name: "host-cluster", Env: "dev"})
	sp := &store.Space{ID: "sp1", Name: "订单中心-开发", Namespace: "kb-order-dev", ClusterID: "c1", TeamID: "t1", OwnerMemberID: "admin", OwnerUsername: "admin", Environment: "dev"}
	_ = repo.CreateSpace(ctx, sp)

	future := time.Now().Add(24 * time.Hour)
	past := time.Now().Add(-1 * time.Hour)
	_ = repo.CreateKubeconfigToken(ctx, &store.KubeconfigToken{ID: "tk-ok", MemberID: "dev-ok", SpaceID: "sp1", ClusterID: "c1", Namespace: "kb-order-dev", TeamID: "t1", ExpiresAt: &future})
	_ = repo.CreateKubeconfigToken(ctx, &store.KubeconfigToken{ID: "tk-rev", MemberID: "dev-rev", SpaceID: "sp1", ClusterID: "c1", Namespace: "kb-order-dev", TeamID: "t1", Revoked: true})
	_ = repo.CreateKubeconfigToken(ctx, &store.KubeconfigToken{ID: "tk-exp", MemberID: "dev-exp", SpaceID: "sp1", ClusterID: "c1", Namespace: "kb-order-dev", TeamID: "t1", ExpiresAt: &past})

	_ = repo.CreateResourceRequest(ctx, &store.ResourceRequest{ID: "rq-route", Type: "route", SpaceID: "sp1", ClusterID: "c1", Namespace: "kb-order-dev", Status: "approved", AccessURL: "https://order.dev.local"})
	_ = repo.CreateResourceRequest(ctx, &store.ResourceRequest{ID: "rq-pvc", Type: "storage", SpaceID: "sp1", ClusterID: "c1", Namespace: "kb-order-dev", Status: "pending", Size: "15Gi", VolumeName: "order-data"})
	_ = repo.RecordAuditEvent(ctx, &store.AuditEvent{SpaceID: "sp1", ClusterID: "c1", Namespace: "kb-order-dev", Username: "lin.dev", Verb: "create", Resource: "persistentvolumeclaims", Denied: true, Detail: "PVC 被护栏拦截"})

	callOverview := func(id *ext.Identity) *httptest.ResponseRecorder {
		rctx := chi.NewRouteContext()
		rctx.URLParams.Add("id", "sp1")
		req := httptest.NewRequest(http.MethodGet, "/api/v1/portal/spaces/sp1/overview", nil)
		req = req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, rctx))
		req = req.WithContext(context.WithValue(req.Context(), identityCtxKey, id))
		rec := httptest.NewRecorder()
		s.handlePortalSpaceOverview(rec, req)
		return rec
	}

	// Authorized member with active grant
	recOK := callOverview(&ext.Identity{UserID: "dev-ok", Username: "lin.dev", TeamID: "t1", Role: "dev"})
	if recOK.Code != http.StatusOK {
		t.Fatalf("expected 200 for authorized member, got %d: %s", recOK.Code, recOK.Body.String())
	}
	var payload struct {
		AccessURLs    []string `json:"accessUrls"`
		Requests      []any    `json:"requests"`
		BlockedEvents []any    `json:"blockedEvents"`
	}
	if err := json.Unmarshal(recOK.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if len(payload.AccessURLs) != 1 || payload.AccessURLs[0] != "https://order.dev.local" {
		t.Fatalf("unexpected accessUrls: %+v", payload.AccessURLs)
	}
	if len(payload.Requests) != 2 || len(payload.BlockedEvents) != 1 {
		t.Fatalf("expected 2 requests and 1 blocked event, got %d and %d", len(payload.Requests), len(payload.BlockedEvents))
	}

	// Denied cases: revoked, expired, unrelated same team, other team
	denied := []*ext.Identity{
		{UserID: "dev-rev", Username: "rev", TeamID: "t1", Role: "dev"},
		{UserID: "dev-exp", Username: "exp", TeamID: "t1", Role: "dev"},
		{UserID: "dev-none", Username: "none", TeamID: "t1", Role: "dev"},
		{UserID: "other-lead", Username: "other", TeamID: "t2", Role: "lead"},
	}
	for _, id := range denied {
		if rec := callOverview(id); rec.Code != http.StatusForbidden {
			t.Fatalf("expected 403 for %s, got %d", id.UserID, rec.Code)
		}
	}

	// Pod logs endpoint enforces same guard
	rctx := chi.NewRouteContext()
	rctx.URLParams.Add("id", "sp1")
	rctx.URLParams.Add("pod", "web-0")
	req := httptest.NewRequest(http.MethodGet, "/api/v1/portal/spaces/sp1/pods/web-0/logs", nil)
	req = req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, rctx))
	req = req.WithContext(context.WithValue(req.Context(), identityCtxKey, &ext.Identity{UserID: "dev-none", Username: "none", TeamID: "t1", Role: "dev"}))
	rec := httptest.NewRecorder()
	s.handlePortalPodLogs(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 on unauthorized pod logs, got %d", rec.Code)
	}
}
