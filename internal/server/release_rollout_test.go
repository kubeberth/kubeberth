package server

import (
	"bytes"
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

func TestPromoteProdDirectExecuteAndVersionRollbackRBAC(t *testing.T) {
	repo := store.NewMemoryStore()
	ctx := context.Background()
	s := &Server{store: repo}

	_ = repo.CreateTeam(ctx, &store.Team{ID: "t1", Name: "Orders"})
	_ = repo.CreateCluster(ctx, &store.Cluster{ID: "c1", Name: "host", Env: "dev"})
	_ = repo.CreateSpace(ctx, &store.Space{ID: "sp-dev", Name: "dev", Namespace: "ns-dev", ClusterID: "c1", TeamID: "t1", Environment: "dev"})
	_ = repo.CreateSpace(ctx, &store.Space{ID: "sp-test", Name: "test", Namespace: "ns-test", ClusterID: "c1", TeamID: "t1", Environment: "test"})
	_ = repo.CreateSpace(ctx, &store.Space{ID: "sp-prod", Name: "prod", Namespace: "ns-prod", ClusterID: "c1", TeamID: "t1", Environment: "prod"})
	_ = repo.CreateReleaseTrack(ctx, &store.ReleaseTrack{
		ID:              "tr1",
		Name:            "order-desk",
		TeamID:          "t1",
		DevSpaceID:      "sp-dev",
		TestSpaceID:     "sp-test",
		ProdSpaceID:     "sp-prod",
		RequireTestPass: true,
	})
	past := time.Now().UTC().Add(-time.Hour)
	_ = repo.CreateAppRelease(ctx, &store.AppRelease{
		ID:             "rel-v1",
		TrackID:        "tr1",
		Version:        "v1.0.0",
		ManifestYAML:   "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: cfg\n",
		TestStatus:     "verified",
		ProdStatus:     "deployed",
		ProdDeployedAt: &past,
	})
	_ = repo.CreateAppRelease(ctx, &store.AppRelease{
		ID:           "rel-v2",
		TrackID:      "tr1",
		Version:      "v1.0.1",
		ManifestYAML: "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: cfg\n",
		TestStatus:   "verified",
		ProdStatus:   "pending",
	})

	lead := &ext.Identity{UserID: "lead1", Username: "wang.lead", TeamID: "t1", Role: "lead"}
	call := func(fn http.HandlerFunc, method, target, body string, id *ext.Identity, params map[string]string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, target, bytes.NewBufferString(body))
		rctx := chi.NewRouteContext()
		for k, v := range params {
			rctx.URLParams.Add(k, v)
		}
		req = req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, rctx))
		if id != nil {
			req = req.WithContext(context.WithValue(req.Context(), identityCtxKey, id))
		}
		rec := httptest.NewRecorder()
		fn(rec, req)
		return rec
	}

	// 1. Team lead cannot use executeNow=true
	rec := call(s.handlePromoteReleaseToProd, http.MethodPost, "/api/v1/releases/rel-v2/promote-prod", `{"reason":"ship","executeNow":true}`, lead, map[string]string{"id": "rel-v2"})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for lead executeNow, got %d: %s", rec.Code, rec.Body.String())
	}

	// 2. Without rollback=true, re-promoting an already deployed version returns 409
	rec = call(s.handlePromoteReleaseToProd, http.MethodPost, "/api/v1/releases/rel-v1/promote-prod", `{"reason":"redeploy"}`, lead, map[string]string{"id": "rel-v1"})
	if rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 without rollback flag, got %d: %s", rec.Code, rec.Body.String())
	}

	// 3. With rollback=true, lead can submit a rollback approval request (202 Accepted, never mutating prod directly)
	rec = call(s.handlePromoteReleaseToProd, http.MethodPost, "/api/v1/releases/rel-v1/promote-prod", `{"reason":"hotfix revert","rollback":true}`, lead, map[string]string{"id": "rel-v1"})
	if rec.Code != http.StatusAccepted {
		t.Fatalf("expected 202 for lead rollback approval request, got %d: %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Executed bool                  `json:"executed"`
		Request  store.ResourceRequest `json:"request"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Executed || resp.Request.Status != "pending" {
		t.Fatalf("expected pending approval request, got executed=%v status=%s", resp.Executed, resp.Request.Status)
	}
}
