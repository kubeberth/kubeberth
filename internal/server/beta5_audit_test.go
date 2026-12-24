package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/store"
)

func TestBeta5SecurityAndRBACGuards(t *testing.T) {
	repo := store.NewMemoryStore()
	ctx := context.Background()
	s := &Server{store: repo}

	_ = repo.CreateTeam(ctx, &store.Team{ID: "t1", Name: "Team 1"})
	_ = repo.CreateTeam(ctx, &store.Team{ID: "t2", Name: "Team 2"})
	_ = repo.CreateCluster(ctx, &store.Cluster{ID: "c1", Name: "dev-cluster", Env: "dev"})
	_ = repo.CreateSpace(ctx, &store.Space{ID: "sp-dev", Name: "dev", Namespace: "ns-dev", ClusterID: "c1", TeamID: "t1", Environment: "dev"})
	_ = repo.CreateSpace(ctx, &store.Space{ID: "sp-prod", Name: "prod", Namespace: "ns-prod", ClusterID: "c1", TeamID: "t1", Environment: "prod"})
	_ = repo.CreateMember(ctx, &store.Member{ID: "m-nopwd", Username: "victim", DisplayName: "Victim", TeamID: "t1", Role: "dev", CanLogin: true, PasswordHash: ""})
	_ = repo.CreateTeamInvite(ctx, &store.TeamInvite{ID: "inv1", Code: "kb-inv-t1", TeamID: "t1", Role: "dev", MaxUses: 5})
	_ = repo.CreateTeamInvite(ctx, &store.TeamInvite{ID: "inv2", Code: "kb-inv-t2", TeamID: "t2", Role: "dev", MaxUses: 5})

	lead := &ext.Identity{UserID: "lead1", Username: "lead1", TeamID: "t1", Role: "lead"}
	dev := &ext.Identity{UserID: "dev1", Username: "dev1", TeamID: "t1", Role: "dev"}
	admin := &ext.Identity{UserID: "admin1", Username: "admin1", TeamID: "t1", Role: "admin"}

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

	// 1. Passwordless existing member cannot be taken over via invite join
	if rec := call(s.handlePortalJoin, http.MethodPost, "/api/v1/portal/join", `{"inviteCode":"kb-inv-t1","username":"victim","password":""}`, nil, nil); rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 for passwordless takeover attempt, got %d: %s", rec.Code, rec.Body.String())
	}

	// 2. Team lead cannot create/update/delete teams
	if rec := call(s.handleCreateTeam, http.MethodPost, "/api/v1/teams", `{"name":"rogue"}`, lead, nil); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for lead create team, got %d", rec.Code)
	}
	if rec := call(s.handleUpdateTeam, http.MethodPut, "/api/v1/teams/t2", `{"name":"wiped"}`, lead, map[string]string{"id": "t2"}); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for lead update team, got %d", rec.Code)
	}
	if rec := call(s.handleDeleteTeam, http.MethodDelete, "/api/v1/teams/t2", "", lead, map[string]string{"id": "t2"}); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for lead delete team, got %d", rec.Code)
	}

	// 3. Team lead cannot delete another team's invite
	if rec := call(s.handleDeleteTeamInvite, http.MethodDelete, "/api/v1/invites/inv2", "", lead, map[string]string{"id": "inv2"}); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for lead deleting other team invite, got %d", rec.Code)
	}

	// 4. Team lead cannot create another lead
	if rec := call(s.handleCreateMember, http.MethodPost, "/api/v1/members", `{"username":"newlead","role":"lead"}`, lead, nil); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for lead creating lead, got %d", rec.Code)
	}

	// 5. Team lead cannot bind prodSpaceId when creating a release track
	if rec := call(s.handleCreateReleaseTrack, http.MethodPost, "/api/v1/release-tracks", `{"name":"app","devSpaceId":"sp-dev","prodSpaceId":"sp-prod"}`, lead, nil); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for lead binding prodSpaceId on track create, got %d", rec.Code)
	}

	// 6. RBAC on usage & pools
	if rec := call(s.handleUsageSummary, http.MethodGet, "/api/v1/usage", "", dev, nil); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for dev usage summary, got %d", rec.Code)
	}
	if rec := call(s.handleClusterStoragePool, http.MethodGet, "/api/v1/clusters/c1/pools/storage", "", dev, map[string]string{"id": "c1"}); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for dev storage pool, got %d", rec.Code)
	}
	if rec := call(s.handleClusterRoutePool, http.MethodGet, "/api/v1/clusters/c1/pools/routes", "", lead, map[string]string{"id": "c1"}); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for lead route pool, got %d", rec.Code)
	}

	// 7. SSO config rejects unsupported dingtalk/wecom and invalid OIDC issuer
	if rec := call(s.handleSaveSSOConfig, http.MethodPut, "/api/v1/sso/config", `{"provider":"dingtalk","enabled":true,"clientId":"id1"}`, admin, nil); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for unsupported dingtalk SSO, got %d", rec.Code)
	}
	if rec := call(s.handleSaveSSOConfig, http.MethodPut, "/api/v1/sso/config", `{"provider":"oidc","enabled":true,"clientId":"id1","issuerUrl":"not-a-url"}`, admin, nil); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid OIDC issuer, got %d", rec.Code)
	}

	// 8. Space update rejects bad autoSleepSchedule and clears registryUrl/secret on unbind
	_ = repo.UpdateSpace(ctx, &store.Space{ID: "sp-dev", Name: "dev", Namespace: "ns-dev", ClusterID: "c1", TeamID: "t1", Environment: "dev", RegistryID: "r1", RegistryURL: "reg.local/app", RegistrySecret: "pull-sec"})
	if rec := call(s.handleUpdateSpace, http.MethodPut, "/api/v1/spaces/sp-dev", `{"autoSleepSchedule":"2200"}`, admin, map[string]string{"id": "sp-dev"}); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid autoSleepSchedule, got %d", rec.Code)
	}
	if rec := call(s.handleUpdateSpace, http.MethodPut, "/api/v1/spaces/sp-dev", `{"registryId":""}`, admin, map[string]string{"id": "sp-dev"}); rec.Code != http.StatusOK {
		t.Fatalf("expected 200 on registry unbind, got %d: %s", rec.Code, rec.Body.String())
	}
	spAfter, _ := repo.GetSpace(ctx, "sp-dev")
	if spAfter.RegistryURL != "" || spAfter.RegistrySecret != "" {
		t.Fatalf("expected registryUrl and registrySecret cleared, got %q / %q", spAfter.RegistryURL, spAfter.RegistrySecret)
	}

	// 9. Cannot delete space linked to a ReleaseTrack
	_ = repo.CreateReleaseTrack(ctx, &store.ReleaseTrack{ID: "trk1", Name: "orders", TeamID: "t1", DevSpaceID: "sp-dev"})
	if rec := call(s.handleDeleteSpace, http.MethodDelete, "/api/v1/spaces/sp-dev", "", admin, map[string]string{"id": "sp-dev"}); rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 deleting track-linked space, got %d", rec.Code)
	}

	// 10. Team lead only sees own team in GET /api/v1/teams and cannot create space in another team
	recLeadTeams := call(s.handleListTeams, http.MethodGet, "/api/v1/teams", "", lead, nil)
	if recLeadTeams.Code != http.StatusOK {
		t.Fatalf("expected 200 for lead list teams, got %d", recLeadTeams.Code)
	}
	var leadTeamsResp struct {
		Items []store.Team `json:"items"`
	}
	if err := json.Unmarshal(recLeadTeams.Body.Bytes(), &leadTeamsResp); err != nil {
		t.Fatal(err)
	}
	if len(leadTeamsResp.Items) != 1 || leadTeamsResp.Items[0].ID != "t1" {
		t.Fatalf("expected lead to see only own team t1, got %+v", leadTeamsResp.Items)
	}

	recAdminTeams := call(s.handleListTeams, http.MethodGet, "/api/v1/teams", "", admin, nil)
	var adminTeamsResp struct {
		Items []store.Team `json:"items"`
	}
	_ = json.Unmarshal(recAdminTeams.Body.Bytes(), &adminTeamsResp)
	if len(adminTeamsResp.Items) != 2 {
		t.Fatalf("expected admin to see all 2 teams, got %d", len(adminTeamsResp.Items))
	}

	if rec := call(s.handleCreateSpace, http.MethodPost, "/api/v1/spaces", `{"clusterId":"c1","teamId":"t2","name":"cross","namespace":"dev-cross","environment":"dev","createNamespace":false}`, lead, nil); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 when lead tries to create space in another team, got %d: %s", rec.Code, rec.Body.String())
	}
}
