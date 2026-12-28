package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
	"k8s.io/client-go/rest"
)

type recordingRoundTripper struct {
	mu       sync.Mutex
	requests []string
	status   int
}

func (rt *recordingRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	rt.mu.Lock()
	rt.requests = append(rt.requests, req.Method+" "+req.URL.Path)
	code := rt.status
	rt.mu.Unlock()
	if code == 0 {
		code = http.StatusOK
	}
	effectiveCode := code
	if code >= 400 && req.Method == http.MethodGet {
		effectiveCode = http.StatusOK
	}
	body := `{"kind":"List","apiVersion":"v1","items":[]}`
	if effectiveCode >= 400 {
		body = `{"kind":"Status","apiVersion":"v1","status":"Failure","message":"simulated secret sync failure","code":500}`
	} else if req.Method == http.MethodPost || req.Method == http.MethodPut {
		body = `{"kind":"Secret","apiVersion":"v1","metadata":{"name":"kubeberth-registry-pull"}}`
	} else if strings.Contains(req.URL.Path, "/secrets/") {
		body = `{"kind":"Secret","apiVersion":"v1","metadata":{"name":"kubeberth-registry-cred"}}`
	}
	return &http.Response{
		StatusCode: effectiveCode,
		Header:     http.Header{"Content-Type": []string{"application/json"}},
		Body:       io.NopCloser(strings.NewReader(body)),
		Request:    req,
	}, nil
}

func (rt *recordingRoundTripper) setStatus(code int) {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	rt.status = code
}

func (rt *recordingRoundTripper) snapshot() []string {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	out := make([]string, len(rt.requests))
	copy(out, rt.requests)
	return out
}

func (rt *recordingRoundTripper) reset() {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	rt.requests = nil
}

func TestRegistryAndTeamConsistencyGuards(t *testing.T) {
	ctx := context.Background()
	admin := &ext.Identity{UserID: "u-admin", Username: "admin", Role: "admin"}
	lead := &ext.Identity{
		UserID:      "u-lead",
		Username:    "lead",
		Role:        "lead",
		TeamID:      "team-a",
		Memberships: []store.TeamMembership{{TeamID: "team-a", Role: "lead"}},
	}
	dev := &ext.Identity{
		UserID:      "u-dev",
		Username:    "dev",
		Role:        "dev",
		TeamID:      "team-a",
		Memberships: []store.TeamMembership{{TeamID: "team-a", Role: "dev"}},
	}

	call := func(fn http.HandlerFunc, method, target string, body map[string]any, id *ext.Identity, idParam string) *httptest.ResponseRecorder {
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
		fn(w, req)
		return w
	}

	runSuite := func(t *testing.T, st store.Repository) {
		srv := &Server{store: st}
		if err := st.CreateTeam(ctx, &store.Team{ID: "team-a", Name: "Team A"}); err != nil {
			t.Fatalf("create team-a: %v", err)
		}
		if err := st.CreateTeam(ctx, &store.Team{ID: "team-b", Name: "Team B"}); err != nil {
			t.Fatalf("create team-b: %v", err)
		}
		if err := st.CreateMember(ctx, &store.Member{ID: "u-dev", Username: "dev", Role: "dev", TeamID: "team-a"}); err != nil {
			t.Fatalf("create member: %v", err)
		}
		if err := st.CreateCluster(ctx, &store.Cluster{ID: "c1", Name: "dev-cluster", Env: "dev"}); err != nil {
			t.Fatalf("create cluster: %v", err)
		}
		if err := st.CreateRegistry(ctx, &store.RegistryConfig{ID: "reg-1", Name: "Primary", URL: "https://reg.example.com"}); err != nil {
			t.Fatalf("create reg-1: %v", err)
		}
		if err := st.CreateRegistry(ctx, &store.RegistryConfig{ID: "reg-2", Name: "Secondary", URL: "https://reg2.example.com"}); err != nil {
			t.Fatalf("create reg-2: %v", err)
		}

		// 1. CreateSpace rejects missing explicit registryId with zero K8s writes (k8sMgr is nil).
		w := call(srv.handleCreateSpace, http.MethodPost, "/api/v1/spaces", map[string]any{
			"clusterId":  "c1",
			"teamId":     "team-a",
			"name":       "bad-space",
			"namespace":  "dev-bad-space",
			"registryId": "reg-missing",
		}, admin, "")
		if w.Code != http.StatusNotFound {
			t.Fatalf("create space with missing registryId: got %d (%s), want 404", w.Code, w.Body.String())
		}
		spaces, _ := st.ListSpaces(ctx, "", "")
		if len(spaces) != 0 {
			t.Fatalf("expected 0 spaces after rejected create, got %d", len(spaces))
		}

		// Seed existing space referencing reg-1.
		if err := st.CreateSpace(ctx, &store.Space{
			ID:          "sp-1",
			ClusterID:   "c1",
			TeamID:      "team-a",
			Name:        "orders",
			Namespace:   "dev-orders",
			RegistryID:  "reg-1",
			RegistryURL: "https://reg.example.com",
		}); err != nil {
			t.Fatalf("seed space: %v", err)
		}

		// 2. UpdateSpace rejects missing explicit registryId and preserves old binding.
		w = call(srv.handleUpdateSpace, http.MethodPut, "/api/v1/spaces/sp-1", map[string]any{
			"registryId": "reg-missing",
		}, admin, "sp-1")
		if w.Code != http.StatusNotFound {
			t.Fatalf("update space with missing registryId: got %d (%s), want 404", w.Code, w.Body.String())
		}
		spAfter, _ := st.GetSpace(ctx, "sp-1")
		if spAfter.RegistryID != "reg-1" || spAfter.RegistryURL != "https://reg.example.com" {
			t.Fatalf("space registry mutated on rejected update: %+v", spAfter)
		}

		// 3. CreateSpaceTemplate rejects missing explicit registryId.
		w = call(srv.handleCreateSpaceTemplate, http.MethodPost, "/api/v1/space-templates", map[string]any{
			"name":       "bad-tpl",
			"clusterId":  "c1",
			"teamId":     "team-a",
			"registryId": "reg-missing",
		}, admin, "")
		if w.Code != http.StatusNotFound {
			t.Fatalf("create template with missing registryId: got %d (%s), want 404", w.Code, w.Body.String())
		}

		// Create valid template referencing reg-1.
		w = call(srv.handleCreateSpaceTemplate, http.MethodPost, "/api/v1/space-templates", map[string]any{
			"name":       "good-tpl",
			"clusterId":  "c1",
			"teamId":     "team-a",
			"registryId": "reg-1",
		}, admin, "")
		if w.Code != http.StatusCreated {
			t.Fatalf("create valid template: got %d (%s), want 201", w.Code, w.Body.String())
		}
		var tplCreated store.SpaceTemplate
		if err := json.Unmarshal(w.Body.Bytes(), &tplCreated); err != nil {
			t.Fatalf("decode template: %v", err)
		}

		// 4. UpdateSpaceTemplate rejects missing explicit registryId and preserves old binding.
		w = call(srv.handleUpdateSpaceTemplate, http.MethodPut, "/api/v1/space-templates/"+tplCreated.ID, map[string]any{
			"name":       "good-tpl",
			"clusterId":  "c1",
			"teamId":     "team-a",
			"registryId": "reg-missing",
		}, admin, tplCreated.ID)
		if w.Code != http.StatusNotFound {
			t.Fatalf("update template with missing registryId: got %d (%s), want 404", w.Code, w.Body.String())
		}
		tplAfter, _ := st.GetSpaceTemplate(ctx, tplCreated.ID)
		if tplAfter.RegistryID != "reg-1" {
			t.Fatalf("template registry mutated on rejected update: %q", tplAfter.RegistryID)
		}

		// 5. PortalVendSpace rejects legacy/dangling template registryId with zero K8s writes.
		if err := st.CreateSpaceTemplate(ctx, &store.SpaceTemplate{
			ID:         "tpl-dangling",
			Name:       "dangling",
			ClusterID:  "c1",
			TeamID:     "team-a",
			RegistryID: "reg-gone",
		}); err != nil {
			t.Fatalf("seed dangling template: %v", err)
		}
		w = call(srv.handlePortalVendSpace, http.MethodPost, "/api/v1/portal/spaces", map[string]any{
			"templateId": "tpl-dangling",
			"name":       "sandbox",
		}, dev, "")
		if w.Code != http.StatusNotFound {
			t.Fatalf("vend space with dangling registryId: got %d (%s), want 404", w.Code, w.Body.String())
		}

		// 6. DeleteRegistry RBAC preserved.
		w = call(srv.handleDeleteRegistry, http.MethodDelete, "/api/v1/registries/reg-1", nil, lead, "reg-1")
		if w.Code != http.StatusForbidden {
			t.Fatalf("non-admin delete registry: got %d, want 403", w.Code)
		}

		// 7. DeleteRegistry blocked with 409 when referenced by space and template.
		w = call(srv.handleDeleteRegistry, http.MethodDelete, "/api/v1/registries/reg-1", nil, admin, "reg-1")
		if w.Code != http.StatusConflict {
			t.Fatalf("delete referenced registry (both): got %d (%s), want 409", w.Code, w.Body.String())
		}
		if !strings.Contains(w.Body.String(), "1 space") || !strings.Contains(w.Body.String(), "1 space template") {
			t.Fatalf("expected actionable ref counts in 409 message, got: %s", w.Body.String())
		}

		// Unbind space, still blocked by template.
		empty := ""
		w = call(srv.handleUpdateSpace, http.MethodPut, "/api/v1/spaces/sp-1", map[string]any{
			"registryId": empty,
		}, admin, "sp-1")
		if w.Code != http.StatusOK {
			t.Fatalf("unbind space registry: got %d (%s), want 200", w.Code, w.Body.String())
		}
		w = call(srv.handleDeleteRegistry, http.MethodDelete, "/api/v1/registries/reg-1", nil, admin, "reg-1")
		if w.Code != http.StatusConflict {
			t.Fatalf("delete template-referenced registry: got %d (%s), want 409", w.Code, w.Body.String())
		}

		// Unbind template, now delete succeeds.
		w = call(srv.handleUpdateSpaceTemplate, http.MethodPut, "/api/v1/space-templates/"+tplCreated.ID, map[string]any{
			"name":       "good-tpl",
			"clusterId":  "c1",
			"teamId":     "team-a",
			"registryId": "",
		}, admin, tplCreated.ID)
		if w.Code != http.StatusOK {
			t.Fatalf("unbind template registry: got %d (%s), want 200", w.Code, w.Body.String())
		}
		w = call(srv.handleDeleteRegistry, http.MethodDelete, "/api/v1/registries/reg-1", nil, admin, "reg-1")
		if w.Code != http.StatusOK {
			t.Fatalf("delete unreferenced registry: got %d (%s), want 200", w.Code, w.Body.String())
		}

		// 8. DeleteTeam blocked when source repository preset exists for that team.
		w = call(srv.handleCreateSourceRepository, http.MethodPost, "/api/v1/source-repositories", map[string]any{
			"name":   "orders-repo",
			"teamId": "team-b",
			"url":    "https://github.com/org/orders.git",
			"branch": "main",
		}, admin, "")
		if w.Code != http.StatusCreated {
			t.Fatalf("create source repo preset: got %d (%s), want 201", w.Code, w.Body.String())
		}
		var preset sourceRepositoryItem
		if err := json.Unmarshal(w.Body.Bytes(), &preset); err != nil {
			t.Fatalf("decode preset: %v", err)
		}
		w = call(srv.handleDeleteTeam, http.MethodDelete, "/api/v1/teams/team-b", nil, admin, "team-b")
		if w.Code != http.StatusConflict {
			t.Fatalf("delete team with preset: got %d (%s), want 409", w.Code, w.Body.String())
		}
		w = call(srv.handleDeleteSourceRepository, http.MethodDelete, "/api/v1/source-repositories/"+preset.ID, nil, admin, preset.ID)
		if w.Code != http.StatusOK {
			t.Fatalf("delete source repo preset: got %d (%s), want 200", w.Code, w.Body.String())
		}
		w = call(srv.handleDeleteTeam, http.MethodDelete, "/api/v1/teams/team-b", nil, admin, "team-b")
		if w.Code != http.StatusOK {
			t.Fatalf("delete team after preset removal: got %d (%s), want 200", w.Code, w.Body.String())
		}

		// 9. Concurrency: create template referencing reg-2 vs delete reg-2.
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			call(srv.handleCreateSpaceTemplate, http.MethodPost, "/api/v1/space-templates", map[string]any{
				"name":       "race-tpl",
				"clusterId":  "c1",
				"teamId":     "team-a",
				"registryId": "reg-2",
			}, admin, "")
		}()
		go func() {
			defer wg.Done()
			call(srv.handleDeleteRegistry, http.MethodDelete, "/api/v1/registries/reg-2", nil, admin, "reg-2")
		}()
		wg.Wait()
		if _, err := st.GetRegistry(ctx, "reg-2"); err != nil {
			// Registry was deleted; no template may still reference it.
			tpls, _ := st.ListSpaceTemplates(ctx, "")
			for _, tpl := range tpls {
				if tpl.RegistryID == "reg-2" {
					t.Fatalf("race created dangling template %s referencing deleted reg-2", tpl.ID)
				}
			}
		}

		// 10. Concurrency: create source repository preset for team-c vs delete team-c.
		if err := st.CreateTeam(ctx, &store.Team{ID: "team-c", Name: "Team C"}); err != nil {
			t.Fatalf("create team-c: %v", err)
		}
		wg.Add(2)
		go func() {
			defer wg.Done()
			call(srv.handleCreateSourceRepository, http.MethodPost, "/api/v1/source-repositories", map[string]any{
				"name":   "race-repo",
				"teamId": "team-c",
				"url":    "https://github.com/org/race.git",
			}, admin, "")
		}()
		go func() {
			defer wg.Done()
			call(srv.handleDeleteTeam, http.MethodDelete, "/api/v1/teams/team-c", nil, admin, "team-c")
		}()
		wg.Wait()
		if _, err := st.GetTeam(ctx, "team-c"); err != nil {
			presets, _ := srv.loadSourceRepositories(ctx)
			for _, p := range presets {
				if p.TeamID == "team-c" {
					t.Fatalf("race created dangling source preset %s referencing deleted team-c", p.ID)
				}
			}
		}
	}

	t.Run("memory", func(t *testing.T) {
		runSuite(t, store.NewMemoryStore())
	})

	t.Run("sqlite", func(t *testing.T) {
		dbPath := filepath.Join(t.TempDir(), "guard.db")
		st, err := store.OpenSQLStore("sqlite", dbPath)
		if err != nil {
			t.Fatalf("open sqlite: %v", err)
		}
		defer st.Close()
		runSuite(t, st)
	})
}

func TestDeletePluginLocalRegistryGuards(t *testing.T) {
	ctx := context.Background()
	admin := &ext.Identity{UserID: "u-admin", Username: "admin", Role: "admin"}
	lead := &ext.Identity{
		UserID:      "u-lead",
		Username:    "lead",
		Role:        "lead",
		TeamID:      "team-a",
		Memberships: []store.TeamMembership{{TeamID: "team-a", Role: "lead"}},
	}

	callDelete := func(srv *Server, id string, query string, identity *ext.Identity) *httptest.ResponseRecorder {
		target := "/api/v1/plugins/" + id
		if query != "" {
			target += "?" + query
		}
		req := httptest.NewRequest(http.MethodDelete, target, nil)
		rctx := context.WithValue(req.Context(), identityCtxKey, identity)
		rc := chi.NewRouteContext()
		rc.URLParams.Add("id", id)
		rctx = context.WithValue(rctx, chi.RouteCtxKey, rc)
		req = req.WithContext(rctx)
		w := httptest.NewRecorder()
		srv.handleDeletePlugin(w, req)
		return w
	}

	newEnv := func(t *testing.T) (*Server, store.Repository, *recordingRoundTripper) {
		t.Helper()
		st := store.NewMemoryStore()
		mgr := k8s.NewManager()
		rt := &recordingRoundTripper{}
		for _, cid := range []string{"c1", "c2"} {
			if err := st.CreateCluster(ctx, &store.Cluster{ID: cid, Name: "cluster-" + cid, Env: "dev"}); err != nil {
				t.Fatalf("create cluster %s: %v", cid, err)
			}
			if err := mgr.RegisterRestConfig(cid, &rest.Config{
				Host:      "https://fake-k8s.invalid",
				Transport: rt,
			}); err != nil {
				t.Fatalf("register fake rest config for %s: %v", cid, err)
			}
		}
		return &Server{store: st, k8sMgr: mgr}, st, rt
	}

	t.Run("url parser rejects fuzzy and manual forms", func(t *testing.T) {
		valid := map[string]string{
			"kubeberth-registry.kubeberth-system.svc.cluster.local:5000":   "kubeberth-system",
			"kubeberth-registry.kubeberth-system-2.svc.cluster.local:5000": "kubeberth-system-2",
		}
		for raw, wantNS := range valid {
			ns, ok := parseAutoRegisteredZotNamespace(raw)
			if !ok || ns != wantNS {
				t.Fatalf("parse(%q) = (%q, %v), want (%q, true)", raw, ns, ok, wantNS)
			}
		}
		for _, bad := range []string{
			"https://kubeberth-registry.example.com",
			"http://kubeberth-registry.kubeberth-system.svc.cluster.local:5000",
			"kubeberth-registry.kubeberth-system.svc.cluster.local:5000/ns",
			"kubeberth-registry.a.b.svc.cluster.local:5000",
			"kubeberth-registry.kubeberth-system.svc.cluster.local:99999",
			"kubeberth-registry.kubeberth-system.svc.cluster.local:abc",
			"kubeberth-registry.kubeberth-system.svc.cluster.local",
		} {
			if ns, ok := parseAutoRegisteredZotNamespace(bad); ok {
				t.Fatalf("expected parse(%q) to fail, got ns=%q", bad, ns)
			}
		}
	})

	t.Run("rbac preserved", func(t *testing.T) {
		srv, st, rt := newEnv(t)
		_ = st.CreatePlugin(ctx, &store.Plugin{ID: "pl-1", Name: "local-registry", Config: map[string]string{"clusterId": "c1"}})
		w := callDelete(srv, "pl-1", "cleanupK8s=true", lead)
		if w.Code != http.StatusForbidden {
			t.Fatalf("non-admin delete plugin: got %d, want 403", w.Code)
		}
		if len(rt.snapshot()) != 0 {
			t.Fatalf("expected zero k8s calls on 403, got %v", rt.snapshot())
		}
	})

	t.Run("referenced by space blocks before any k8s or plugin delete", func(t *testing.T) {
		srv, st, rt := newEnv(t)
		_ = st.CreatePlugin(ctx, &store.Plugin{ID: "pl-1", Name: "local-registry", Config: map[string]string{"clusterId": "c1"}})
		_ = st.CreateRegistry(ctx, &store.RegistryConfig{
			ID:          "reg-zot",
			Name:        "In-Cluster Zot Registry",
			URL:         "kubeberth-registry.kubeberth-system.svc.cluster.local:5000",
			Description: autoRegisteredZotDescription,
		})
		_ = st.CreateSpace(ctx, &store.Space{ID: "sp-1", ClusterID: "c1", TeamID: "default", Name: "orders", Namespace: "dev-orders", RegistryID: "reg-zot"})

		w := callDelete(srv, "pl-1", "cleanupK8s=true&deletePvc=true", admin)
		if w.Code != http.StatusConflict {
			t.Fatalf("delete referenced local-registry plugin: got %d (%s), want 409", w.Code, w.Body.String())
		}
		if len(rt.snapshot()) != 0 {
			t.Fatalf("expected ZERO k8s calls when blocked, got %v", rt.snapshot())
		}
		if _, err := st.GetPlugin(ctx, "pl-1"); err != nil {
			t.Fatalf("plugin record was deleted despite 409: %v", err)
		}
		if _, err := st.GetRegistry(ctx, "reg-zot"); err != nil {
			t.Fatalf("registry record was deleted despite 409: %v", err)
		}
	})

	t.Run("referenced by template blocks before any k8s or plugin delete", func(t *testing.T) {
		srv, st, rt := newEnv(t)
		_ = st.CreatePlugin(ctx, &store.Plugin{ID: "pl-1", Name: "local-registry", Config: map[string]string{"clusterId": "c1"}})
		_ = st.CreateRegistry(ctx, &store.RegistryConfig{
			ID:          "reg-zot",
			Name:        "In-Cluster Zot Registry",
			URL:         "kubeberth-registry.kubeberth-system.svc.cluster.local:5000",
			Description: autoRegisteredZotDescription,
		})
		_ = st.CreateSpaceTemplate(ctx, &store.SpaceTemplate{ID: "tpl-1", Name: "t", ClusterID: "c1", RegistryID: "reg-zot"})

		w := callDelete(srv, "pl-1", "cleanupK8s=true", admin)
		if w.Code != http.StatusConflict {
			t.Fatalf("delete template-referenced plugin: got %d (%s), want 409", w.Code, w.Body.String())
		}
		if len(rt.snapshot()) != 0 {
			t.Fatalf("expected ZERO k8s calls when blocked by template, got %v", rt.snapshot())
		}
		if _, err := st.GetPlugin(ctx, "pl-1"); err != nil {
			t.Fatalf("plugin record was deleted despite 409: %v", err)
		}
	})

	t.Run("manual and similar-prefix registries are never deleted", func(t *testing.T) {
		srv, st, rt := newEnv(t)
		_ = st.CreatePlugin(ctx, &store.Plugin{
			ID:     "pl-1",
			Name:   "local-registry",
			Config: map[string]string{"clusterId": "c1", "targetNamespace": "kubeberth-system"},
		})
		_ = st.CreateRegistry(ctx, &store.RegistryConfig{
			ID:          "reg-manual",
			Name:        "Manual External",
			URL:         "https://kubeberth-registry.example.com",
			Description: "Manually registered for cluster-c1",
		})
		_ = st.CreateRegistry(ctx, &store.RegistryConfig{
			ID:          "reg-prefix",
			Name:        "Other Namespace Zot",
			URL:         "kubeberth-registry.kubeberth-system-2.svc.cluster.local:5000",
			Description: autoRegisteredZotDescription,
		})
		_ = st.CreateRegistry(ctx, &store.RegistryConfig{
			ID:          "reg-owned",
			Name:        "In-Cluster Zot Registry",
			URL:         "kubeberth-registry.kubeberth-system.svc.cluster.local:5000",
			Description: autoRegisteredZotDescription,
		})

		w := callDelete(srv, "pl-1", "cleanupK8s=true", admin)
		if w.Code != http.StatusOK {
			t.Fatalf("uninstall unreferenced local-registry: got %d (%s), want 200", w.Code, w.Body.String())
		}
		if len(rt.snapshot()) == 0 {
			t.Fatalf("expected fake k8s cleanup requests when uninstall allowed")
		}
		if _, err := st.GetRegistry(ctx, "reg-manual"); err != nil {
			t.Fatalf("manual registry must NOT be deleted: %v", err)
		}
		if _, err := st.GetRegistry(ctx, "reg-prefix"); err != nil {
			t.Fatalf("similar-prefix namespace registry must NOT be deleted: %v", err)
		}
		if _, err := st.GetRegistry(ctx, "reg-owned"); err == nil {
			t.Fatalf("expected confirmed owned unreferenced registry to be deleted")
		}
	})

	t.Run("multi-cluster ambiguous ownership protects registry", func(t *testing.T) {
		srv, st, rt := newEnv(t)
		_ = st.CreatePlugin(ctx, &store.Plugin{ID: "pl-1", Name: "local-registry", Config: map[string]string{"clusterId": "c1"}})
		_ = st.CreatePlugin(ctx, &store.Plugin{ID: "pl-2", Name: "local-registry", Config: map[string]string{"clusterId": "c2"}})
		_ = st.CreateRegistry(ctx, &store.RegistryConfig{
			ID:          "reg-shared",
			Name:        "In-Cluster Zot Registry",
			URL:         "kubeberth-registry.kubeberth-system.svc.cluster.local:5000",
			Description: autoRegisteredZotDescription,
		})

		// First, referenced by space on c1 -> must 409 before any K8s call.
		_ = st.CreateSpace(ctx, &store.Space{ID: "sp-c1", ClusterID: "c1", TeamID: "default", Name: "orders", Namespace: "dev-orders", RegistryID: "reg-shared"})
		w := callDelete(srv, "pl-1", "cleanupK8s=true", admin)
		if w.Code != http.StatusConflict {
			t.Fatalf("multi-cluster uninstall with c1 space ref: got %d (%s), want 409", w.Code, w.Body.String())
		}
		if len(rt.snapshot()) != 0 {
			t.Fatalf("expected zero k8s calls on multi-cluster 409, got %v", rt.snapshot())
		}

		// Remove c1 space ref; ownership is still ambiguous (2 plugins), so registry MUST be preserved.
		_ = st.DeleteSpace(ctx, "sp-c1")
		rt.reset()
		w = callDelete(srv, "pl-1", "cleanupK8s=true", admin)
		if w.Code != http.StatusOK {
			t.Fatalf("multi-cluster uninstall without c1 ref: got %d (%s), want 200", w.Code, w.Body.String())
		}
		if _, err := st.GetRegistry(ctx, "reg-shared"); err != nil {
			t.Fatalf("ambiguous multi-cluster registry must be preserved: %v", err)
		}
	})

	t.Run("non-cleanup uninstall leaves registry and k8s untouched", func(t *testing.T) {
		srv, st, rt := newEnv(t)
		_ = st.CreatePlugin(ctx, &store.Plugin{ID: "pl-1", Name: "local-registry", Config: map[string]string{"clusterId": "c1"}})
		_ = st.CreateRegistry(ctx, &store.RegistryConfig{
			ID:          "reg-zot",
			Name:        "In-Cluster Zot Registry",
			URL:         "kubeberth-registry.kubeberth-system.svc.cluster.local:5000",
			Description: autoRegisteredZotDescription,
		})
		_ = st.CreateSpace(ctx, &store.Space{ID: "sp-1", ClusterID: "c1", TeamID: "default", Name: "orders", Namespace: "dev-orders", RegistryID: "reg-zot"})

		w := callDelete(srv, "pl-1", "", admin)
		if w.Code != http.StatusOK {
			t.Fatalf("non-cleanup uninstall: got %d (%s), want 200", w.Code, w.Body.String())
		}
		if len(rt.snapshot()) != 0 {
			t.Fatalf("expected zero k8s calls without cleanupK8s, got %v", rt.snapshot())
		}
		if _, err := st.GetRegistry(ctx, "reg-zot"); err != nil {
			t.Fatalf("registry must remain untouched on non-cleanup uninstall: %v", err)
		}
		if _, err := st.GetPlugin(ctx, "pl-1"); err == nil {
			t.Fatalf("expected plugin record to be deleted on non-cleanup uninstall")
		}
	})
}

func TestUpdateSpaceRegistrySecretAndURLConsistency(t *testing.T) {
	ctx := context.Background()
	admin := &ext.Identity{UserID: "u-admin", Username: "admin", Role: "admin"}

	callUpdate := func(srv *Server, id string, body map[string]any) *httptest.ResponseRecorder {
		raw, _ := json.Marshal(body)
		req := httptest.NewRequest(http.MethodPut, "/api/v1/spaces/"+id, bytes.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		rctx := context.WithValue(req.Context(), identityCtxKey, admin)
		rc := chi.NewRouteContext()
		rc.URLParams.Add("id", id)
		rctx = context.WithValue(rctx, chi.RouteCtxKey, rc)
		req = req.WithContext(rctx)
		w := httptest.NewRecorder()
		srv.handleUpdateSpace(w, req)
		return w
	}

	newEnv := func(t *testing.T) (*Server, store.Repository, *recordingRoundTripper) {
		t.Helper()
		st := store.NewMemoryStore()
		mgr := k8s.NewManager()
		rt := &recordingRoundTripper{}
		if err := st.CreateCluster(ctx, &store.Cluster{ID: "c1", Name: "cluster-c1", Env: "dev"}); err != nil {
			t.Fatalf("create cluster: %v", err)
		}
		if err := mgr.RegisterRestConfig("c1", &rest.Config{Host: "https://fake-k8s.invalid", Transport: rt}); err != nil {
			t.Fatalf("register rest config: %v", err)
		}
		_ = st.CreateRegistry(ctx, &store.RegistryConfig{ID: "reg-auth", Name: "Auth", URL: "https://auth.example.com", NamespacePrefix: "team", Username: "u", Password: "p"})
		_ = st.CreateRegistry(ctx, &store.RegistryConfig{ID: "reg-anon", Name: "Anon", URL: "https://anon.example.com"})
		_ = st.CreateSpace(ctx, &store.Space{
			ID:             "sp-1",
			ClusterID:      "c1",
			TeamID:         "default",
			Name:           "orders",
			Namespace:      "dev-orders",
			RegistryID:     "reg-auth",
			RegistryURL:    "https://auth.example.com/team",
			RegistrySecret: "old-pull-secret",
		})
		return &Server{store: st, k8sMgr: mgr}, st, rt
	}

	assertNoSecretDelete := func(t *testing.T, reqs []string) {
		t.Helper()
		for _, req := range reqs {
			if strings.HasPrefix(req, "DELETE ") && strings.Contains(req, "/secrets") {
				t.Fatalf("must not delete existing cluster secret: %s", req)
			}
		}
	}

	t.Run("switch to anonymous registry clears pull secret without deleting cluster secret", func(t *testing.T) {
		srv, st, rt := newEnv(t)
		w := callUpdate(srv, "sp-1", map[string]any{"registryId": "reg-anon"})
		if w.Code != http.StatusOK {
			t.Fatalf("got %d (%s), want 200", w.Code, w.Body.String())
		}
		sp, _ := st.GetSpace(ctx, "sp-1")
		if sp.RegistryID != "reg-anon" || sp.RegistryURL != "https://anon.example.com" || sp.RegistrySecret != "" {
			t.Fatalf("unexpected space after switching to anon registry: %+v", sp)
		}
		assertNoSecretDelete(t, rt.snapshot())
	})

	t.Run("unbind clears id url and pull secret without deleting cluster secret", func(t *testing.T) {
		srv, st, rt := newEnv(t)
		w := callUpdate(srv, "sp-1", map[string]any{"registryId": ""})
		if w.Code != http.StatusOK {
			t.Fatalf("got %d (%s), want 200", w.Code, w.Body.String())
		}
		sp, _ := st.GetSpace(ctx, "sp-1")
		if sp.RegistryID != "" || sp.RegistryURL != "" || sp.RegistrySecret != "" {
			t.Fatalf("unexpected space after unbind: %+v", sp)
		}
		assertNoSecretDelete(t, rt.snapshot())
	})

	t.Run("unbind with legacy non-empty registryUrl clears old pull secret", func(t *testing.T) {
		srv, st, rt := newEnv(t)
		w := callUpdate(srv, "sp-1", map[string]any{"registryId": "", "registryUrl": "https://legacy.example.com/ns"})
		if w.Code != http.StatusOK {
			t.Fatalf("got %d (%s), want 200", w.Code, w.Body.String())
		}
		sp, _ := st.GetSpace(ctx, "sp-1")
		if sp.RegistryID != "" || sp.RegistryURL != "https://legacy.example.com/ns" || sp.RegistrySecret != "" {
			t.Fatalf("unexpected space after legacy registryUrl switch: %+v", sp)
		}
		assertNoSecretDelete(t, rt.snapshot())
	})

	t.Run("legacy registryUrl without registryId clears old secret when URL differs", func(t *testing.T) {
		srv, st, _ := newEnv(t)
		w := callUpdate(srv, "sp-1", map[string]any{"registryUrl": "https://different.example.com/ns"})
		if w.Code != http.StatusOK {
			t.Fatalf("got %d (%s), want 200", w.Code, w.Body.String())
		}
		sp, _ := st.GetSpace(ctx, "sp-1")
		if sp.RegistryURL != "https://different.example.com/ns" || sp.RegistrySecret != "" {
			t.Fatalf("old secret must be cleared when registryUrl changes: %+v", sp)
		}
	})

	t.Run("explicit registryId with different registryUrl is rejected with zero k8s calls", func(t *testing.T) {
		srv, st, rt := newEnv(t)
		w := callUpdate(srv, "sp-1", map[string]any{
			"registryId":  "reg-auth",
			"registryUrl": "https://other.example.com/team",
		})
		if w.Code != http.StatusBadRequest {
			t.Fatalf("got %d (%s), want 400", w.Code, w.Body.String())
		}
		if len(rt.snapshot()) != 0 {
			t.Fatalf("expected zero k8s calls on mismatch, got %v", rt.snapshot())
		}
		sp, _ := st.GetSpace(ctx, "sp-1")
		if sp.RegistryID != "reg-auth" || sp.RegistryURL != "https://auth.example.com/team" || sp.RegistrySecret != "old-pull-secret" {
			t.Fatalf("space must remain unchanged on rejected mismatch: %+v", sp)
		}
	})

	t.Run("explicit registryId with matching registryUrl stays compatible", func(t *testing.T) {
		srv, st, _ := newEnv(t)
		w := callUpdate(srv, "sp-1", map[string]any{
			"registryId":  "reg-auth",
			"registryUrl": "https://auth.example.com/team/",
		})
		if w.Code != http.StatusOK {
			t.Fatalf("got %d (%s), want 200", w.Code, w.Body.String())
		}
		sp, _ := st.GetSpace(ctx, "sp-1")
		if sp.RegistryID != "reg-auth" || sp.RegistryURL != "https://auth.example.com/team" {
			t.Fatalf("unexpected space after matching update: %+v", sp)
		}
	})

	t.Run("auth pull secret sync failure stops and preserves original binding", func(t *testing.T) {
		srv, st, rt := newEnv(t)
		_ = st.CreateRegistry(ctx, &store.RegistryConfig{ID: "reg-auth-2", Name: "Auth2", URL: "https://auth2.example.com", Username: "u2", Password: "p2"})
		rt.setStatus(http.StatusInternalServerError)
		w := callUpdate(srv, "sp-1", map[string]any{"registryId": "reg-auth-2"})
		if w.Code != http.StatusBadGateway {
			t.Fatalf("got %d (%s), want 502", w.Code, w.Body.String())
		}
		sp, _ := st.GetSpace(ctx, "sp-1")
		if sp.RegistryID != "reg-auth" || sp.RegistryURL != "https://auth.example.com/team" || sp.RegistrySecret != "old-pull-secret" {
			t.Fatalf("original binding must be preserved on sync failure: %+v", sp)
		}
	})

	t.Run("unrelated edit preserves historical dangling registryId and secret", func(t *testing.T) {
		srv, st, rt := newEnv(t)
		_ = st.UpdateSpace(ctx, &store.Space{
			ID:             "sp-1",
			ClusterID:      "c1",
			TeamID:         "default",
			Name:           "orders",
			Namespace:      "dev-orders",
			RegistryID:     "reg-deleted-historical",
			RegistryURL:    "https://old.example.com",
			RegistrySecret: "hist-secret",
		})
		w := callUpdate(srv, "sp-1", map[string]any{"description": "updated note"})
		if w.Code != http.StatusOK {
			t.Fatalf("unrelated edit should succeed: got %d (%s), want 200", w.Code, w.Body.String())
		}
		if len(rt.snapshot()) != 0 {
			t.Fatalf("expected zero k8s calls on unrelated edit, got %v", rt.snapshot())
		}
		sp, _ := st.GetSpace(ctx, "sp-1")
		if sp.Description != "updated note" || sp.RegistryID != "reg-deleted-historical" || sp.RegistrySecret != "hist-secret" {
			t.Fatalf("unrelated edit mutated registry fields: %+v", sp)
		}
	})
}
