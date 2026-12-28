package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
)

func TestSpaceCreateAndUpdateSourceRepoValidation(t *testing.T) {
	st := store.NewMemoryStore()
	srv := &Server{store: st, k8sMgr: k8s.NewManager()}
	ctx := context.Background()

	_ = st.CreateTeam(ctx, &store.Team{ID: "default", Name: "Default Team"})
	if err := st.CreateCluster(ctx, &store.Cluster{
		ID:     "c1",
		Name:   "dev-cluster",
		Env:    "dev",
		Status: "connected",
	}); err != nil {
		t.Fatalf("create cluster: %v", err)
	}

	makeReq := func(method, path string, body map[string]any, role, idParam string) *http.Request {
		raw, _ := json.Marshal(body)
		req := httptest.NewRequest(method, path, bytes.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		rctx := context.WithValue(req.Context(), identityCtxKey, &ext.Identity{
			UserID:   "u1",
			Username: role,
			Role:     role,
			TeamID:   "default",
		})
		if idParam != "" {
			route := chi.NewRouteContext()
			route.URLParams.Add("id", idParam)
			rctx = context.WithValue(rctx, chi.RouteCtxKey, route)
		}
		return req.WithContext(rctx)
	}

	// 1. Optional skip: create space with no sourceRef/sourceBranch
	w := httptest.NewRecorder()
	srv.handleCreateSpace(w, makeReq(http.MethodPost, "/api/v1/spaces", map[string]any{
		"clusterId":       "c1",
		"teamId":          "default",
		"name":            "no-repo",
		"namespace":       "dev-no-repo",
		"createNamespace": false,
	}, "admin", ""))
	if w.Code != http.StatusCreated {
		t.Fatalf("expected 201 for space without repo, got %d: %s", w.Code, w.Body.String())
	}

	// 2. Reject credential-bearing sourceRef without echoing credential
	secret := "glpat-secret-99999"
	w = httptest.NewRecorder()
	srv.handleCreateSpace(w, makeReq(http.MethodPost, "/api/v1/spaces", map[string]any{
		"clusterId":       "c1",
		"teamId":          "default",
		"name":            "bad-repo",
		"namespace":       "dev-bad-repo",
		"sourceRef":       "https://user:" + secret + "@gitlab.example.com/org/app.git",
		"createNamespace": false,
	}, "admin", ""))
	if w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for credential-bearing sourceRef, got %d: %s", w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), secret) {
		t.Fatalf("error response leaked credential")
	}

	// 3. Reject orphan sourceBranch without sourceRef
	w = httptest.NewRecorder()
	srv.handleCreateSpace(w, makeReq(http.MethodPost, "/api/v1/spaces", map[string]any{
		"clusterId":       "c1",
		"teamId":          "default",
		"name":            "orphan-branch",
		"namespace":       "dev-orphan-branch",
		"sourceBranch":    "main",
		"createNamespace": false,
	}, "admin", ""))
	if w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for orphan sourceBranch, got %d: %s", w.Code, w.Body.String())
	}

	// 4. Create space with valid HTTPS repo and branch
	w = httptest.NewRecorder()
	srv.handleCreateSpace(w, makeReq(http.MethodPost, "/api/v1/spaces", map[string]any{
		"clusterId":       "c1",
		"teamId":          "default",
		"name":            "with-repo",
		"namespace":       "dev-with-repo",
		"sourceRef":       "https://github.com/example/app.git",
		"sourceBranch":    "main",
		"createNamespace": false,
	}, "admin", ""))
	if w.Code != http.StatusCreated {
		t.Fatalf("expected 201 for valid repo space, got %d: %s", w.Code, w.Body.String())
	}
	var created store.Space
	if err := json.Unmarshal(w.Body.Bytes(), &created); err != nil {
		t.Fatalf("unmarshal created space: %v", err)
	}
	if created.SourceRef != "https://github.com/example/app.git" || created.SourceBranch != "main" {
		t.Fatalf("unexpected saved repo metadata: %q / %q", created.SourceRef, created.SourceBranch)
	}

	// 5. Regular member cannot update space repo metadata (no extra permissions)
	w = httptest.NewRecorder()
	srv.handleUpdateSpace(w, makeReq(http.MethodPut, "/api/v1/spaces/"+created.ID, map[string]any{
		"sourceRef":    "https://github.com/example/other.git",
		"sourceBranch": "dev",
	}, "dev", created.ID))
	if w.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for non-admin update, got %d: %s", w.Code, w.Body.String())
	}

	// 6. Reject invalid branch on update
	w = httptest.NewRecorder()
	srv.handleUpdateSpace(w, makeReq(http.MethodPut, "/api/v1/spaces/"+created.ID, map[string]any{
		"sourceBranch": "main\n--upload-pack",
	}, "admin", created.ID))
	if w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid branch, got %d: %s", w.Code, w.Body.String())
	}

	// 7. Clearing sourceRef also clears sourceBranch
	w = httptest.NewRecorder()
	srv.handleUpdateSpace(w, makeReq(http.MethodPut, "/api/v1/spaces/"+created.ID, map[string]any{
		"sourceRef": "",
	}, "admin", created.ID))
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 when clearing sourceRef, got %d: %s", w.Code, w.Body.String())
	}
	var updated store.Space
	if err := json.Unmarshal(w.Body.Bytes(), &updated); err != nil {
		t.Fatalf("unmarshal updated space: %v", err)
	}
	if updated.SourceRef != "" || updated.SourceBranch != "" {
		t.Fatalf("expected both sourceRef and sourceBranch cleared, got %q / %q", updated.SourceRef, updated.SourceBranch)
	}

	// 8. Legacy dirty sourceRef is sanitized in API responses AND preserved when saving unrelated fields
	legacySecret := "legacy-cred-do-not-expose"
	legacyRawURL := "https://bot:" + legacySecret + "@git.example.com/team/legacy.git"
	if err := st.CreateSpace(ctx, &store.Space{
		ID:           "sp-legacy-dirty",
		ClusterID:    "c1",
		TeamID:       "default",
		Name:         "legacy-dirty",
		Namespace:    "dev-legacy-dirty",
		SourceRef:    legacyRawURL,
		SourceBranch: "main%0abad",
	}); err != nil {
		t.Fatalf("seed legacy dirty space: %v", err)
	}

	// Saving unrelated field ("name") succeeds, sanitizes response, and preserves stored legacy value
	w = httptest.NewRecorder()
	srv.handleUpdateSpace(w, makeReq(http.MethodPut, "/api/v1/spaces/sp-legacy-dirty", map[string]any{
		"name": "legacy-renamed",
	}, "admin", "sp-legacy-dirty"))
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 updating unrelated field on legacy space, got %d: %s", w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), legacySecret) || strings.Contains(w.Body.String(), "main%0abad") {
		t.Fatalf("update response leaked legacy dirty repo fields: %s", w.Body.String())
	}
	storedLegacy, err := st.GetSpace(ctx, "sp-legacy-dirty")
	if err != nil {
		t.Fatalf("get legacy space: %v", err)
	}
	if storedLegacy.SourceRef != legacyRawURL || storedLegacy.SourceBranch != "main%0abad" {
		t.Fatalf("unrelated update unexpectedly cleared legacy dirty fields: %q / %q", storedLegacy.SourceRef, storedLegacy.SourceBranch)
	}

	// List spaces also sanitizes legacy dirty fields in response
	w = httptest.NewRecorder()
	srv.handleListSpaces(w, makeReq(http.MethodGet, "/api/v1/spaces", nil, "admin", ""))
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 listing spaces, got %d: %s", w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), legacySecret) || strings.Contains(w.Body.String(), "main%0abad") {
		t.Fatalf("list spaces response leaked legacy dirty repo fields: %s", w.Body.String())
	}
}
