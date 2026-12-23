package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/store"
)

func TestValidEnvironmentAndProductionClassification(t *testing.T) {
	accepted := []string{"", "dev", "test", "staging", "prod", "uat", "联调", "灰度", "demo-1", "stage_2.0"}
	for _, env := range accepted {
		if !validEnvironment(env) {
			t.Fatalf("expected validEnvironment(%q) = true", env)
		}
	}
	rejected := []string{"bad space", "a/b", "<script>", `a"b`, strings.Repeat("a", 25), strings.Repeat("测", 25)}
	for _, env := range rejected {
		if validEnvironment(env) {
			t.Fatalf("expected validEnvironment(%q) = false", env)
		}
	}

	for _, env := range []string{"prod", "PROD", "production", " 生产 "} {
		if !store.ProductionEnv(env) {
			t.Fatalf("expected store.ProductionEnv(%q) = true", env)
		}
	}
	for _, env := range []string{"", "dev", "test", "uat", "联调", "灰度", "staging"} {
		if store.ProductionEnv(env) {
			t.Fatalf("expected store.ProductionEnv(%q) = false", env)
		}
	}
}

func TestLeadCannotSetProductionEnv(t *testing.T) {
	repo := store.NewMemoryStore()
	ctx := context.Background()
	s := &Server{store: repo}
	if err := repo.CreateCluster(ctx, &store.Cluster{ID: "c1", Name: "dev-cluster", Env: "dev"}); err != nil {
		t.Fatal(err)
	}
	sp := &store.Space{ID: "sp1", Name: "order-dev", Namespace: "dev-order", ClusterID: "c1", TeamID: "team-a", Environment: "dev"}
	if err := repo.CreateSpace(ctx, sp); err != nil {
		t.Fatal(err)
	}

	lead := &ext.Identity{UserID: "lead1", Username: "lead1", Role: "lead", TeamID: "team-a"}
	for _, target := range []string{"prod", "生产"} {
		envCopy := target
		req := httptest.NewRequest(http.MethodPatch, "/api/v1/spaces/sp1", nil)
		req = req.WithContext(context.WithValue(req.Context(), identityCtxKey, lead))
		rec := httptest.NewRecorder()
		if s.manageSpaceEnvironment(rec, req, sp, &envCopy, nil, "") {
			t.Fatalf("expected lead to be blocked from setting env=%q", target)
		}
		if rec.Code != http.StatusForbidden {
			t.Fatalf("expected 403 for env=%q, got %d", target, rec.Code)
		}
	}

	custom := "联调"
	req := httptest.NewRequest(http.MethodPatch, "/api/v1/spaces/sp1", nil)
	req = req.WithContext(context.WithValue(req.Context(), identityCtxKey, lead))
	rec := httptest.NewRecorder()
	if !s.manageSpaceEnvironment(rec, req, sp, &custom, nil, "") {
		t.Fatalf("expected lead to be allowed to set custom non-prod env, got %d: %s", rec.Code, rec.Body.String())
	}
	if sp.Environment != "联调" {
		t.Fatalf("expected sp.Environment to be updated to 联调, got %q", sp.Environment)
	}
}

func TestHandlePortalMeIncludesAuthorizedSpacesAndTeamLeads(t *testing.T) {
	repo := store.NewMemoryStore()
	ctx := context.Background()
	s := &Server{store: repo}

	if err := repo.CreateTeam(ctx, &store.Team{ID: "t1", Name: "Core"}); err != nil {
		t.Fatal(err)
	}
	if err := repo.CreateCluster(ctx, &store.Cluster{ID: "c1", Name: "dev-cluster", Env: "dev"}); err != nil {
		t.Fatal(err)
	}
	if err := repo.CreateMember(ctx, &store.Member{ID: "lead-1", Username: "wang.lead", DisplayName: "王负责人", TeamID: "t1", Role: "lead"}); err != nil {
		t.Fatal(err)
	}
	if err := repo.CreateMember(ctx, &store.Member{ID: "lead-off", Username: "old.lead", DisplayName: "离职负责人", TeamID: "t1", Role: "lead", Disabled: true}); err != nil {
		t.Fatal(err)
	}
	if err := repo.CreateMember(ctx, &store.Member{ID: "dev-1", Username: "lin.dev", DisplayName: "林开发", TeamID: "t1", Role: "dev"}); err != nil {
		t.Fatal(err)
	}
	if err := repo.CreateSpace(ctx, &store.Space{ID: "sp-team", Name: "order-dev", Namespace: "dev-order", ClusterID: "c1", TeamID: "t1", OwnerMemberID: "admin", OwnerUsername: "admin", Environment: "联调"}); err != nil {
		t.Fatal(err)
	}
	if err := repo.CreateSpace(ctx, &store.Space{ID: "sp-revoked", Name: "old-app", Namespace: "dev-old", ClusterID: "c1", TeamID: "t1", OwnerMemberID: "admin", OwnerUsername: "admin", Environment: "dev"}); err != nil {
		t.Fatal(err)
	}
	if err := repo.CreateKubeconfigToken(ctx, &store.KubeconfigToken{ID: "tk-1", Name: "order-grant", MemberID: "dev-1", SpaceID: "sp-team", ClusterID: "c1", Namespace: "dev-order", TeamID: "t1", Revoked: false}); err != nil {
		t.Fatal(err)
	}
	if err := repo.CreateKubeconfigToken(ctx, &store.KubeconfigToken{ID: "tk-2", Name: "old-grant", MemberID: "dev-1", SpaceID: "sp-revoked", ClusterID: "c1", Namespace: "dev-old", TeamID: "t1", Revoked: true}); err != nil {
		t.Fatal(err)
	}

	devID := &ext.Identity{UserID: "dev-1", Username: "lin.dev", DisplayName: "林开发", TeamID: "t1", Role: "dev"}
	req := httptest.NewRequest(http.MethodGet, "/api/v1/portal/me", nil)
	req = req.WithContext(context.WithValue(req.Context(), identityCtxKey, devID))
	rec := httptest.NewRecorder()
	s.handlePortalMe(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}

	var resp struct {
		MySpaces  []store.Space       `json:"mySpaces"`
		TeamLeads []map[string]string `json:"teamLeads"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if len(resp.MySpaces) != 1 || resp.MySpaces[0].ID != "sp-team" || resp.MySpaces[0].ClusterName != "dev-cluster" {
		t.Fatalf("expected only sp-team in mySpaces with ClusterName, got %+v", resp.MySpaces)
	}
	if len(resp.TeamLeads) != 1 || resp.TeamLeads[0]["username"] != "wang.lead" || resp.TeamLeads[0]["displayName"] != "王负责人" {
		t.Fatalf("expected only active lead wang.lead in teamLeads, got %+v", resp.TeamLeads)
	}
}
