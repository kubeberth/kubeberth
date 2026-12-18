package server

import (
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
	"k8s.io/client-go/rest"
)

func guardrailAdminRequest(method, body, id string) *http.Request {
	r := httptest.NewRequest(method, "/spaces/"+id, strings.NewReader(body))
	ctx := context.WithValue(r.Context(), identityCtxKey, &ext.Identity{Role: "admin", UserID: "member", Username: "member"})
	route := chi.NewRouteContext()
	route.URLParams.Add("id", id)
	return r.WithContext(context.WithValue(ctx, chi.RouteCtxKey, route))
}

func TestSpaceGuardrailsPartialSettingsPreserved(t *testing.T) {
	ctx := context.Background()
	repo := store.NewMemoryStore()
	g := store.SpaceGuardrails{RestrictSecrets: true, AllowedSecrets: []string{"app-config"}, RestrictServiceAccounts: true, AllowedServiceAccounts: []string{"default"}, DisableServiceAccountAutomount: true, BlockHostPath: true}
	if err := repo.CreateSpace(ctx, &store.Space{ID: "space", Namespace: "demo", Guardrails: g}); err != nil {
		t.Fatal(err)
	}
	s := &Server{store: repo, k8sMgr: k8s.NewManager()}
	for _, body := range []string{`{"name":"renamed"}`, `{"quota":{"cpuLimit":"4"}}`, `{"guardrails":{"blockDirectPvc":true}}`, `{"strictGuardrails":false}`} {
		w := httptest.NewRecorder()
		s.handleUpdateSpace(w, guardrailAdminRequest("PUT", body, "space"))
		if w.Code != 200 {
			t.Fatalf("update status %d", w.Code)
		}
		// Read again as a subsequent request/session would; no state held by the UI.
		sp, err := repo.GetSpace(ctx, "space")
		if err != nil {
			t.Fatal(err)
		}
		if !sp.Guardrails.RestrictSecrets || !sp.Guardrails.RestrictServiceAccounts || !sp.Guardrails.DisableServiceAccountAutomount || len(sp.Guardrails.AllowedSecrets) != 1 {
			t.Fatal("unrelated update cleared workload rules")
		}
	}
	w := httptest.NewRecorder()
	s.handleUpdateSpace(w, guardrailAdminRequest("PUT", `{"guardrails":{"restrictSecrets":false,"allowedSecrets":[]}}`, "space"))
	sp, _ := repo.GetSpace(ctx, "space")
	if w.Code != 200 || sp.Guardrails.RestrictSecrets || !sp.Guardrails.RestrictServiceAccounts {
		t.Fatal("explicit withdrawal must preserve other rules")
	}
	var legacy store.SpaceGuardrails
	if err := json.Unmarshal([]byte(`{"blockHostPath":true}`), &legacy); err != nil {
		t.Fatal(err)
	}
	if legacy.RestrictSecrets || legacy.RestrictServiceAccounts || legacy.DisableServiceAccountAutomount || legacy.RestrictEgress {
		t.Fatal("old spaces enabled new constraints")
	}
}

func TestTemplateEgressSubmissionFailureIsRecoverable(t *testing.T) {
	ctx := context.Background()
	repo := store.NewMemoryStore()
	mgr := k8s.NewManager()
	networkPosts := 0
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if strings.Contains(r.URL.Path, "networkpolicies") {
			if r.Method == "GET" {
				w.WriteHeader(404)
				_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","reason":"NotFound","code":404}`))
				return
			}
			networkPosts++
			w.WriteHeader(403)
			_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","reason":"Forbidden","code":403}`))
			return
		}
		_, _ = w.Write([]byte(`{}`))
	}))
	defer upstream.Close()
	if err := mgr.RegisterRestConfig("cluster", &rest.Config{Host: upstream.URL}); err != nil {
		t.Fatal(err)
	}
	_ = repo.CreateCluster(ctx, &store.Cluster{ID: "cluster"})
	_ = repo.CreateMember(ctx, &store.Member{ID: "member", Username: "member"})
	g := store.SpaceGuardrails{RestrictEgress: true, RestrictSecrets: true, AllowedSecrets: []string{"app-config"}}
	_ = repo.CreateSpaceTemplate(ctx, &store.SpaceTemplate{ID: "template", ClusterID: "cluster", Guardrails: g})
	s := &Server{store: repo, k8sMgr: mgr}
	w := httptest.NewRecorder()
	s.handlePortalVendSpace(w, guardrailAdminRequest("POST", `{"templateId":"template","name":"sandbox"}`, ""))
	if w.Code != 502 || networkPosts != 1 {
		t.Fatalf("expected actual network submission and recoverable error: status=%d posts=%d", w.Code, networkPosts)
	}
	spaces, _ := repo.ListSpaces(ctx, "cluster", "")
	if len(spaces) != 1 {
		t.Fatal("failed sandbox must remain visible for repair")
	}
	sp := spaces[0]
	if sp.Guardrails.EgressPolicyStatus != "submission-failed" || !sp.Guardrails.RestrictSecrets {
		t.Fatal("failure status or inherited constraints missing")
	}
	w = httptest.NewRecorder()
	s.handleUpdateSpace(w, guardrailAdminRequest("PUT", `{"guardrails":{"restrictEgress":true}}`, sp.ID))
	if w.Code != 502 || networkPosts != 2 {
		t.Fatal("saving same config must retry submission")
	}
}

func TestTemplateValidatesWorkloadRules(t *testing.T) {
	s := &Server{store: store.NewMemoryStore()}
	w := httptest.NewRecorder()
	s.handleCreateSpaceTemplate(w, guardrailAdminRequest("POST", `{"name":"template","clusterId":"cluster","guardrails":{"allowedSecrets":["invalid name"]}}`, ""))
	if w.Code != 400 {
		t.Fatalf("invalid template rules accepted: %d", w.Code)
	}
}

func TestSpaceEgressDisableFailureCanRetryFalse(t *testing.T) {
	ctx := context.Background()
	repo := store.NewMemoryStore()
	mgr := k8s.NewManager()
	deletes := 0
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == "DELETE" {
			deletes++
			if deletes == 1 {
				w.WriteHeader(403)
				_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","reason":"Forbidden","code":403}`))
				return
			}
			_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Success"}`))
			return
		}
		_, _ = w.Write([]byte(`{"apiVersion":"networking.k8s.io/v1","kind":"NetworkPolicy","metadata":{"name":"kubeberth-space-egress","uid":"policy-id","labels":{"kubeberth.io/space-id":"space"}}}`))
	}))
	defer upstream.Close()
	if err := mgr.RegisterRestConfig("cluster", &rest.Config{Host: upstream.URL}); err != nil {
		t.Fatal(err)
	}
	_ = repo.CreateCluster(ctx, &store.Cluster{ID: "cluster"})
	_ = repo.CreateSpace(ctx, &store.Space{ID: "space", Namespace: "demo", ClusterID: "cluster", Guardrails: store.SpaceGuardrails{RestrictEgress: true, EgressPolicyStatus: "submitted-enforcement-unverified"}})
	s := &Server{store: repo, k8sMgr: mgr}
	w := httptest.NewRecorder()
	s.handleUpdateSpace(w, guardrailAdminRequest("PUT", `{"guardrails":{"restrictEgress":false}}`, "space"))
	sp, _ := repo.GetSpace(ctx, "space")
	if w.Code != 502 || sp.Guardrails.RestrictEgress || sp.Guardrails.EgressPolicyStatus != "submission-failed" {
		t.Fatal("failed disable must show desired false and unknown actual state")
	}
	w = httptest.NewRecorder()
	s.handleUpdateSpace(w, guardrailAdminRequest("PUT", `{"guardrails":{"restrictEgress":false}}`, "space"))
	sp, _ = repo.GetSpace(ctx, "space")
	if w.Code != 200 || deletes != 2 || sp.Guardrails.EgressPolicyStatus != "disabled" {
		t.Fatal("saving false again did not retry deletion")
	}
}
