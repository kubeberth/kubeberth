package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/store"
)

func TestSourceRepositoriesCatalogRBACValidationConcurrencyAndRestart(t *testing.T) {
	ctx := context.Background()
	admin := &ext.Identity{UserID: "u-admin", Username: "admin", Role: "admin"}
	leadA := &ext.Identity{
		UserID:      "u-lead-a",
		Username:    "lead-a",
		Role:        "lead",
		TeamID:      "team-a",
		Memberships: []store.TeamMembership{{TeamID: "team-a", Role: "lead"}},
	}
	member := &ext.Identity{
		UserID:      "u-dev",
		Username:    "dev",
		Role:        "dev",
		TeamID:      "team-a",
		Memberships: []store.TeamMembership{{TeamID: "team-a", Role: "dev"}},
	}

	call := func(srv *Server, method, target string, body map[string]any, id *ext.Identity, idParam string) *httptest.ResponseRecorder {
		var buf *bytes.Reader
		if body != nil {
			raw, _ := json.Marshal(body)
			buf = bytes.NewReader(raw)
		} else {
			buf = bytes.NewReader(nil)
		}
		req := httptest.NewRequest(method, target, buf)
		req.Header.Set("Content-Type", "application/json")
		rctx := context.WithValue(req.Context(), identityCtxKey, id)
		if idParam != "" {
			rc := chi.NewRouteContext()
			rc.URLParams.Add("id", idParam)
			rctx = context.WithValue(rctx, chi.RouteCtxKey, rc)
		}
		req = req.WithContext(rctx)
		w := httptest.NewRecorder()
		switch {
		case method == http.MethodGet:
			srv.handleListSourceRepositories(w, req)
		case method == http.MethodPost:
			srv.handleCreateSourceRepository(w, req)
		case method == http.MethodDelete:
			srv.handleDeleteSourceRepository(w, req)
		}
		return w
	}

	runSuite := func(t *testing.T, name string, st store.Repository) {
		_ = st.CreateTeam(ctx, &store.Team{ID: "team-a", Name: "Team A"})
		_ = st.CreateTeam(ctx, &store.Team{ID: "team-b", Name: "Team B"})
		srv := &Server{store: st}

		// Create space with its own sourceRef/sourceBranch snapshot
		_ = st.CreateSpace(ctx, &store.Space{
			ID:           "sp-a",
			ClusterID:    "c1",
			TeamID:       "team-a",
			Name:         "orders",
			Namespace:    "dev-orders",
			SourceRef:    "https://github.com/org/orders.git",
			SourceBranch: "main",
		})

		// Validation checks
		secret := "glpat-super-secret-value"
		for _, bad := range []struct {
			body map[string]any
			code int
		}{
			{map[string]any{"name": "", "teamId": "team-a", "url": "https://github.com/org/a.git"}, http.StatusBadRequest},
			{map[string]any{"name": "no-team", "teamId": "", "url": "https://github.com/org/a.git"}, http.StatusBadRequest},
			{map[string]any{"name": "missing-team", "teamId": "nonexistent", "url": "https://github.com/org/a.git"}, http.StatusNotFound},
			{map[string]any{"name": "cred", "teamId": "team-a", "url": "https://bot:" + secret + "@github.com/org/a.git"}, http.StatusBadRequest},
			{map[string]any{"name": "query", "teamId": "team-a", "url": "https://github.com/org/a.git?token=" + secret}, http.StatusBadRequest},
			{map[string]any{"name": "http", "teamId": "team-a", "url": "http://github.com/org/a.git"}, http.StatusBadRequest},
			{map[string]any{"name": "bad-branch", "teamId": "team-a", "url": "https://github.com/org/a.git", "branch": "main\nevil"}, http.StatusBadRequest},
		} {
			w := call(srv, http.MethodPost, "/api/v1/source-repositories", bad.body, admin, "")
			if w.Code != bad.code {
				t.Fatalf("[%s] body=%v got %d want %d: %s", name, bad.body, w.Code, bad.code, w.Body.String())
			}
			if strings.Contains(w.Body.String(), secret) {
				t.Fatalf("[%s] leaked secret in error response", name)
			}
		}

		// RBAC: lead and member cannot create/delete
		if w := call(srv, http.MethodPost, "/api/v1/source-repositories", map[string]any{"name": "x", "teamId": "team-a", "url": "https://github.com/org/x.git"}, leadA, ""); w.Code != http.StatusForbidden {
			t.Fatalf("[%s] lead POST expected 403 got %d", name, w.Code)
		}
		if w := call(srv, http.MethodPost, "/api/v1/source-repositories", map[string]any{"name": "x", "teamId": "team-a", "url": "https://github.com/org/x.git"}, member, ""); w.Code != http.StatusForbidden {
			t.Fatalf("[%s] member POST expected 403 got %d", name, w.Code)
		}
		if w := call(srv, http.MethodGet, "/api/v1/source-repositories", nil, member, ""); w.Code != http.StatusForbidden {
			t.Fatalf("[%s] member GET expected 403 got %d", name, w.Code)
		}

		// Admin creates one repo for team-a and one for team-b
		wA := call(srv, http.MethodPost, "/api/v1/source-repositories", map[string]any{
			"name": "Orders", "teamId": "team-a", "url": "https://github.com/org/orders.git", "branch": "main",
		}, admin, "")
		if wA.Code != http.StatusCreated {
			t.Fatalf("[%s] create team-a repo got %d: %s", name, wA.Code, wA.Body.String())
		}
		var itemA sourceRepositoryItem
		_ = json.Unmarshal(wA.Body.Bytes(), &itemA)

		// Duplicates rejected with 409 (name case-insensitive & url+branch)
		if w := call(srv, http.MethodPost, "/api/v1/source-repositories", map[string]any{
			"name": "orders", "teamId": "team-a", "url": "https://github.com/org/other.git",
		}, admin, ""); w.Code != http.StatusConflict {
			t.Fatalf("[%s] duplicate name expected 409 got %d", name, w.Code)
		}
		if w := call(srv, http.MethodPost, "/api/v1/source-repositories", map[string]any{
			"name": "Orders Mirror", "teamId": "team-a", "url": "https://github.com/org/orders.git", "branch": "main",
		}, admin, ""); w.Code != http.StatusConflict {
			t.Fatalf("[%s] duplicate url+branch expected 409 got %d", name, w.Code)
		}

		wB := call(srv, http.MethodPost, "/api/v1/source-repositories", map[string]any{
			"name": "Billing", "teamId": "team-b", "url": "https://github.com/org/billing.git",
		}, admin, "")
		if wB.Code != http.StatusCreated {
			t.Fatalf("[%s] create team-b repo got %d", name, wB.Code)
		}

		// Lead scoping
		wLead := call(srv, http.MethodGet, "/api/v1/source-repositories", nil, leadA, "")
		if wLead.Code != http.StatusOK {
			t.Fatalf("[%s] lead GET expected 200 got %d", name, wLead.Code)
		}
		var leadList struct {
			Items []sourceRepositoryItem `json:"items"`
		}
		_ = json.Unmarshal(wLead.Body.Bytes(), &leadList)
		if len(leadList.Items) != 1 || leadList.Items[0].TeamID != "team-a" {
			t.Fatalf("[%s] lead isolation failed: %+v", name, leadList.Items)
		}
		if w := call(srv, http.MethodGet, "/api/v1/source-repositories?teamId=team-b", nil, leadA, ""); w.Code != http.StatusForbidden {
			t.Fatalf("[%s] lead cross-team GET expected 403 got %d", name, w.Code)
		}

		// Lead and member cannot delete
		if w := call(srv, http.MethodDelete, "/api/v1/source-repositories/"+itemA.ID, nil, leadA, itemA.ID); w.Code != http.StatusForbidden {
			t.Fatalf("[%s] lead DELETE expected 403 got %d", name, w.Code)
		}
		if w := call(srv, http.MethodDelete, "/api/v1/source-repositories/"+itemA.ID, nil, member, itemA.ID); w.Code != http.StatusForbidden {
			t.Fatalf("[%s] member DELETE expected 403 got %d", name, w.Code)
		}

		// Delete catalog item does NOT affect existing Space snapshot
		wDel := call(srv, http.MethodDelete, "/api/v1/source-repositories/"+itemA.ID, nil, admin, itemA.ID)
		if wDel.Code != http.StatusOK {
			t.Fatalf("[%s] admin DELETE expected 200 got %d", name, wDel.Code)
		}
		if w := call(srv, http.MethodDelete, "/api/v1/source-repositories/"+itemA.ID, nil, admin, itemA.ID); w.Code != http.StatusNotFound {
			t.Fatalf("[%s] second DELETE expected 404 got %d", name, w.Code)
		}
		sp, err := st.GetSpace(ctx, "sp-a")
		if err != nil || sp.SourceRef != "https://github.com/org/orders.git" || sp.SourceBranch != "main" {
			t.Fatalf("[%s] deleting catalog entry altered space snapshot: %+v err=%v", name, sp, err)
		}

		// Concurrent creates must not lose writes
		var wg sync.WaitGroup
		const n = 12
		errs := make(chan string, n)
		for i := 0; i < n; i++ {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				w := call(srv, http.MethodPost, "/api/v1/source-repositories", map[string]any{
					"name":   fmt.Sprintf("Repo-%02d", i),
					"teamId": "team-a",
					"url":    fmt.Sprintf("https://github.com/org/repo-%02d.git", i),
					"branch": "main",
				}, admin, "")
				if w.Code != http.StatusCreated {
					errs <- fmt.Sprintf("i=%d code=%d body=%s", i, w.Code, w.Body.String())
				}
			}(i)
		}
		wg.Wait()
		close(errs)
		for e := range errs {
			t.Fatalf("[%s] concurrent create failed: %s", name, e)
		}
		wAll := call(srv, http.MethodGet, "/api/v1/source-repositories?teamId=team-a", nil, admin, "")
		var allA struct {
			Items []sourceRepositoryItem `json:"items"`
		}
		_ = json.Unmarshal(wAll.Body.Bytes(), &allA)
		if len(allA.Items) != n {
			t.Fatalf("[%s] lost writes under concurrency: got %d want %d", name, len(allA.Items), n)
		}
	}

	t.Run("memory", func(t *testing.T) {
		runSuite(t, "memory", store.NewMemoryStore())
	})

	t.Run("sqlite_with_restart", func(t *testing.T) {
		dbPath := filepath.Join(t.TempDir(), "kb-src-repos.db")
		st1, err := store.OpenSQLStore("sqlite", dbPath)
		if err != nil {
			t.Fatalf("open sqlite 1: %v", err)
		}
		runSuite(t, "sqlite", st1)
		_ = st1.Close()

		// Reopen SQLite to prove persistence across restart
		st2, err := store.OpenSQLStore("sqlite", dbPath)
		if err != nil {
			t.Fatalf("open sqlite 2: %v", err)
		}
		defer st2.Close()
		srv2 := &Server{store: st2}
		w := call(srv2, http.MethodGet, "/api/v1/source-repositories", nil, admin, "")
		if w.Code != http.StatusOK {
			t.Fatalf("after restart GET got %d: %s", w.Code, w.Body.String())
		}
		var list struct {
			Items []sourceRepositoryItem `json:"items"`
		}
		_ = json.Unmarshal(w.Body.Bytes(), &list)
		if len(list.Items) != 13 { // 1 team-b + 12 concurrent team-a
			t.Fatalf("expected 13 persisted repos after restart, got %d", len(list.Items))
		}
	})
}
