package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/store"
)

func TestCreateRegistryValidation(t *testing.T) {
	admin := &ext.Identity{UserID: "u-admin", Username: "admin", Role: "admin"}
	lead := &ext.Identity{
		UserID:      "u-lead",
		Username:    "lead",
		Role:        "lead",
		TeamID:      "team-a",
		Memberships: []store.TeamMembership{{TeamID: "team-a", Role: "lead"}},
	}

	callCreate := func(srv *Server, id *ext.Identity, body map[string]any) *httptest.ResponseRecorder {
		raw, _ := json.Marshal(body)
		req := httptest.NewRequest(http.MethodPost, "/api/v1/registries", bytes.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		req = req.WithContext(context.WithValue(req.Context(), identityCtxKey, id))
		w := httptest.NewRecorder()
		srv.handleCreateRegistry(w, req)
		return w
	}

	t.Run("rbac preserved", func(t *testing.T) {
		srv := &Server{store: store.NewMemoryStore()}
		w := callCreate(srv, lead, map[string]any{"name": "r", "url": "https://reg.example.com"})
		if w.Code != http.StatusForbidden {
			t.Fatalf("got %d, want 403", w.Code)
		}
	})

	t.Run("rejects unsafe urls without echoing input", func(t *testing.T) {
		secret := "super-secret-token-value"
		badURLs := []string{
			"https://user:" + secret + "@reg.example.com",
			"user:" + secret + "@reg.example.com:5000",
			"https://reg.example.com?token=" + secret,
			"https://reg.example.com#" + secret,
			"https://reg.example.com\nX-Injected: " + secret,
			"https://reg.example.com\r" + secret,
			"https://reg.example.com/\x00" + secret,
			"https://reg.example.com/../" + secret,
			"https://reg.example.com/%2e%2e/" + secret,
			"https://reg.example.com/a/./b",
			"https://reg.example.com\\path",
			"ftp://reg.example.com",
			"javascript:alert(1)",
			"https://reg.example.com:99999",
			"https://reg.example.com:abc",
			"https://reg.example.com:",
			"https://-bad.example.com",
			"https://bad..example.com",
			"https://reg example.com",
			"https:///nohost",
		}
		st := store.NewMemoryStore()
		srv := &Server{store: st}
		for _, u := range badURLs {
			w := callCreate(srv, admin, map[string]any{"name": "bad", "url": u})
			if w.Code != http.StatusBadRequest {
				t.Fatalf("url %q: got %d (%s), want 400", u, w.Code, w.Body.String())
			}
			if strings.Contains(w.Body.String(), secret) || strings.Contains(w.Body.String(), u) {
				t.Fatalf("url %q: error response echoed input: %s", u, w.Body.String())
			}
		}
		regs, _ := st.ListRegistries(context.Background())
		if len(regs) != 0 {
			t.Fatalf("expected 0 registries stored after rejected creates, got %d", len(regs))
		}
	})

	t.Run("rejects unsafe namespacePrefix without echoing input", func(t *testing.T) {
		secret := "prefix-secret-123"
		badPrefixes := []string{
			"user:" + secret + "@team",
			"team?token=" + secret,
			"team#" + secret,
			"team\n" + secret,
			"team/%0a" + secret,
			"../" + secret,
			"team/%2e%2e/" + secret,
			"team/./sub",
			"team//sub",
			"team\\sub",
			"https://reg.example.com/team",
			"team:5000",
			"team name",
			"/",
		}
		st := store.NewMemoryStore()
		srv := &Server{store: st}
		for _, p := range badPrefixes {
			w := callCreate(srv, admin, map[string]any{
				"name":            "bad-prefix",
				"url":             "https://reg.example.com",
				"namespacePrefix": p,
			})
			if w.Code != http.StatusBadRequest {
				t.Fatalf("prefix %q: got %d (%s), want 400", p, w.Code, w.Body.String())
			}
			if strings.Contains(w.Body.String(), secret) || strings.Contains(w.Body.String(), p) {
				t.Fatalf("prefix %q: error response echoed input: %s", p, w.Body.String())
			}
		}
	})

	t.Run("allows valid urls ports paths schemes and separate auth fields", func(t *testing.T) {
		cases := []struct {
			name   string
			url    string
			prefix string
			user   string
			pass   string
		}{
			{"bare host", "reg.example.com", "", "", ""},
			{"host with port", "reg.example.com:5000", "team-a/app_1", "", ""},
			{"zot cluster dns", "kubeberth-registry.kubeberth-system.svc.cluster.local:5000", "", "", ""},
			{"https with path", "https://harbor.example.com:8443/library", "org-1", "robot", "secret-pass"},
			{"http ipv4 port", "http://10.0.0.10:5000", "ns1", "", ""},
			{"http ipv6 port", "http://[::1]:5000/team", "v1.0", "", ""},
		}
		st := store.NewMemoryStore()
		srv := &Server{store: st}
		for _, tc := range cases {
			w := callCreate(srv, admin, map[string]any{
				"name":            tc.name,
				"url":             tc.url,
				"namespacePrefix": tc.prefix,
				"username":        tc.user,
				"password":        tc.pass,
			})
			if w.Code != http.StatusCreated {
				t.Fatalf("case %q: got %d (%s), want 201", tc.name, w.Code, w.Body.String())
			}
		}
		regs, _ := st.ListRegistries(context.Background())
		if len(regs) != len(cases) {
			t.Fatalf("expected %d registries stored, got %d", len(cases), len(regs))
		}
	})
}
