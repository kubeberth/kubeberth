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
	"github.com/kubeberth/kubeberth/internal/store"
)

func withIdentity(r *http.Request, id *ext.Identity) *http.Request {
	return r.WithContext(context.WithValue(r.Context(), identityCtxKey, id))
}

func withRouteParams(r *http.Request, kv ...string) *http.Request {
	rctx := chi.NewRouteContext()
	for i := 0; i+1 < len(kv); i += 2 {
		rctx.URLParams.Add(kv[i], kv[i+1])
	}
	return r.WithContext(context.WithValue(r.Context(), chi.RouteCtxKey, rctx))
}

func TestMultiTeamMembershipAndIsolation(t *testing.T) {
	ctx := context.Background()
	repo := store.NewMemoryStore()
	srv := &Server{store: repo}

	// Create 3 teams: order, pay, risk
	for _, tm := range []*store.Team{
		{ID: "team-order", Name: "订单业务组", Quota: store.ResourceQuotaSpec{CPULimit: "8", MemoryLimit: "16Gi", StorageLimit: "100Gi", MaxPods: 40, MaxSpaces: 3}},
		{ID: "team-pay", Name: "支付业务组", Quota: store.ResourceQuotaSpec{CPULimit: "8", MemoryLimit: "16Gi", StorageLimit: "100Gi", MaxPods: 40, MaxSpaces: 3}},
		{ID: "team-risk", Name: "风控组", Quota: store.ResourceQuotaSpec{CPULimit: "8", MemoryLimit: "16Gi", StorageLimit: "100Gi", MaxPods: 40, MaxSpaces: 3}},
	} {
		if err := repo.CreateTeam(ctx, tm); err != nil {
			t.Fatal(err)
		}
	}
	if err := repo.CreateCluster(ctx, &store.Cluster{ID: "cls-1", Name: "local", Env: "dev"}); err != nil {
		t.Fatal(err)
	}

	// Wang is lead in team-order, dev in team-pay, not in team-risk
	wang := &store.Member{
		ID:          "m-wang",
		Username:    "wang.lead",
		DisplayName: "王经理",
		CanLogin:    true,
		Memberships: []store.TeamMembership{
			{TeamID: "team-order", Role: "lead"},
			{TeamID: "team-pay", Role: "dev"},
		},
	}
	if err := repo.CreateMember(ctx, wang); err != nil {
		t.Fatal(err)
	}
	// Shared dev Chen belongs to team-order and team-pay
	chen := &store.Member{
		ID:          "m-chen",
		Username:    "chen.dev",
		DisplayName: "陈开发",
		Memberships: []store.TeamMembership{
			{TeamID: "team-order", Role: "dev"},
			{TeamID: "team-pay", Role: "qa"},
		},
	}
	if err := repo.CreateMember(ctx, chen); err != nil {
		t.Fatal(err)
	}

	// Spaces across 3 teams
	for _, sp := range []*store.Space{
		{ID: "sp-order-dev", ClusterID: "cls-1", TeamID: "team-order", Name: "order-dev", Namespace: "order-dev", Quota: store.ResourceQuotaSpec{CPULimit: "4", MemoryLimit: "8Gi", StorageLimit: "50Gi", MaxPods: 20}},
		{ID: "sp-pay-dev", ClusterID: "cls-1", TeamID: "team-pay", Name: "pay-dev", Namespace: "pay-dev", OwnerMemberID: "someone-else", Quota: store.ResourceQuotaSpec{CPULimit: "2", MemoryLimit: "4Gi", StorageLimit: "20Gi", MaxPods: 10}},
		{ID: "sp-risk-dev", ClusterID: "cls-1", TeamID: "team-risk", Name: "risk-dev", Namespace: "risk-dev", Quota: store.ResourceQuotaSpec{CPULimit: "2", MemoryLimit: "4Gi", StorageLimit: "20Gi", MaxPods: 10}},
	} {
		if err := repo.CreateSpace(ctx, sp); err != nil {
			t.Fatal(err)
		}
	}

	wangID := &ext.Identity{
		UserID:      wang.ID,
		Username:    wang.Username,
		DisplayName: wang.DisplayName,
		TeamID:      "team-order",
		Role:        "lead",
		Memberships: wang.Memberships,
	}

	// 1. GET /api/v1/teams sees team-order and team-pay, NOT team-risk
	{
		w := httptest.NewRecorder()
		req := withIdentity(httptest.NewRequest(http.MethodGet, "/api/v1/teams", nil), wangID)
		srv.handleListTeams(w, req)
		if w.Code != 200 {
			t.Fatalf("list teams status=%d body=%s", w.Code, w.Body.String())
		}
		var out struct{ Items []store.Team }
		_ = json.Unmarshal(w.Body.Bytes(), &out)
		if len(out.Items) != 2 {
			t.Fatalf("expected 2 teams for wang, got %d (%+v)", len(out.Items), out.Items)
		}
		for _, tm := range out.Items {
			if tm.ID == "team-risk" {
				t.Fatalf("wang should not see team-risk")
			}
		}
	}

	// 2. POST /api/v1/spaces in team-pay (where wang is dev, NOT lead) MUST return 403
	{
		body := `{"clusterId":"cls-1","teamId":"team-pay","name":"illegal","namespace":"pay-illegal","createNamespace":false,"quota":{"cpuLimit":"1","memoryLimit":"1Gi","storageLimit":"10Gi","maxPods":5}}`
		w := httptest.NewRecorder()
		req := withIdentity(httptest.NewRequest(http.MethodPost, "/api/v1/spaces", strings.NewReader(body)), wangID)
		srv.handleCreateSpace(w, req)
		if w.Code != http.StatusForbidden {
			t.Fatalf("expected 403 creating space in non-lead team-pay, got %d (%s)", w.Code, w.Body.String())
		}
	}

	// 3. POST /api/v1/spaces in team-order (where wang IS lead) succeeds
	{
		body := `{"clusterId":"cls-1","teamId":"team-order","name":"order-test","namespace":"order-test","createNamespace":false,"quota":{"cpuLimit":"2","memoryLimit":"4Gi","storageLimit":"20Gi","maxPods":10}}`
		w := httptest.NewRecorder()
		req := withIdentity(httptest.NewRequest(http.MethodPost, "/api/v1/spaces", strings.NewReader(body)), wangID)
		srv.handleCreateSpace(w, req)
		if w.Code != http.StatusCreated {
			t.Fatalf("expected 201 creating space in lead team-order, got %d (%s)", w.Code, w.Body.String())
		}
	}

	// 4. Multi-team active tokens: chen can hold active grants in BOTH team-order and team-pay
	tokOrder := &store.KubeconfigToken{ID: "tok-order", MemberID: chen.ID, Username: chen.Username, TeamID: "team-order", SpaceID: "sp-order-dev", ClusterID: "cls-1", Namespace: "order-dev"}
	tokPay := &store.KubeconfigToken{ID: "tok-pay", MemberID: chen.ID, Username: chen.Username, TeamID: "team-pay", SpaceID: "sp-pay-dev", ClusterID: "cls-1", Namespace: "pay-dev"}
	if !store.GrantMemberActive(ctx, repo, tokOrder) || !store.GrantMemberActive(ctx, repo, tokPay) {
		t.Fatalf("expected chen grants active in both team-order and team-pay")
	}
	spOrder, _ := repo.GetSpace(ctx, "sp-order-dev")
	spPay, _ := repo.GetSpace(ctx, "sp-pay-dev")
	if !store.GrantMatchesSpace(tokOrder, spOrder) || !store.GrantMatchesSpace(tokPay, spPay) {
		t.Fatalf("expected grants to match both primary and secondary team spaces")
	}

	// 5. Team lead cannot globally offboard a member who also belongs to another team (409)
	{
		w := httptest.NewRecorder()
		req := withIdentity(withRouteParams(httptest.NewRequest(http.MethodPost, "/api/v1/members/m-chen/offboard", nil), "id", chen.ID), wangID)
		srv.handleOffboardMember(w, req)
		if w.Code != http.StatusConflict {
			t.Fatalf("expected 409 offboarding shared member, got %d (%s)", w.Code, w.Body.String())
		}
	}

	// 6. Removing chen from team-order preserves chen's account & team-pay membership, while invalidating team-order grants
	{
		w := httptest.NewRecorder()
		req := withIdentity(withRouteParams(httptest.NewRequest(http.MethodDelete, "/api/v1/teams/team-order/members/m-chen", nil), "id", "team-order", "memberId", chen.ID), wangID)
		srv.handleRemoveTeamMember(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("expected 200 removing chen from team-order, got %d (%s)", w.Code, w.Body.String())
		}
		updated, err := repo.GetMemberByID(ctx, chen.ID)
		if err != nil {
			t.Fatalf("chen account should still exist: %v", err)
		}
		if updated.HasTeam("team-order") || !updated.HasTeam("team-pay") {
			t.Fatalf("expected chen only in team-pay, got %+v", updated.Memberships)
		}
		if store.GrantMemberActive(ctx, repo, tokOrder) {
			t.Fatalf("team-order token must be inactive after removing chen from team-order")
		}
		if !store.GrantMemberActive(ctx, repo, tokPay) {
			t.Fatalf("team-pay token must remain active after removing chen from team-order")
		}
	}

	// 7. Team lead can re-add existing user chen back into team-order via POST /api/v1/teams/{id}/members
	{
		w := httptest.NewRecorder()
		req := withIdentity(
			withRouteParams(httptest.NewRequest(http.MethodPost, "/api/v1/teams/team-order/members", bytes.NewBufferString(`{"username":"chen.dev","role":"dev"}`)), "id", "team-order"),
			wangID,
		)
		srv.handleAddTeamMember(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("expected 200 re-adding chen to team-order, got %d (%s)", w.Code, w.Body.String())
		}
		updated, _ := repo.GetMemberByID(ctx, chen.ID)
		if !updated.HasTeam("team-order") || !updated.HasTeam("team-pay") {
			t.Fatalf("expected chen in both teams again, got %+v", updated.Memberships)
		}
	}
}

func TestTeamQuotaDownsizeRejectedBelowAllocated(t *testing.T) {
	ctx := context.Background()
	repo := store.NewMemoryStore()
	srv := &Server{store: repo}

	_ = repo.CreateTeam(ctx, &store.Team{
		ID:   "team-a",
		Name: "Team A",
		Quota: store.ResourceQuotaSpec{
			CPULimit: "16", MemoryLimit: "32Gi", StorageLimit: "200Gi", MaxPods: 80, MaxSpaces: 5,
		},
	})
	_ = repo.CreateSpace(ctx, &store.Space{
		ID: "sp-1", ClusterID: "c1", TeamID: "team-a", Name: "s1", Namespace: "s1",
		Quota: store.ResourceQuotaSpec{CPULimit: "4", MemoryLimit: "8Gi", StorageLimit: "50Gi", MaxPods: 20},
	})
	_ = repo.CreateSpace(ctx, &store.Space{
		ID: "sp-2", ClusterID: "c1", TeamID: "team-a", Name: "s2", Namespace: "s2",
		Quota: store.ResourceQuotaSpec{CPULimit: "6", MemoryLimit: "8Gi", StorageLimit: "100Gi", MaxPods: 30},
	})

	adminID := &ext.Identity{UserID: "u-admin", Username: "admin", Role: "admin"}

	// Try lowering storage below 150Gi -> MUST fail 400
	{
		body := `{"name":"Team A","quota":{"cpuLimit":"16","memoryLimit":"32Gi","storageLimit":"100Gi","maxPods":80,"maxSpaces":5}}`
		w := httptest.NewRecorder()
		req := withIdentity(withRouteParams(httptest.NewRequest(http.MethodPut, "/api/v1/teams/team-a", strings.NewReader(body)), "id", "team-a"), adminID)
		srv.handleUpdateTeam(w, req)
		if w.Code != http.StatusBadRequest || !strings.Contains(strings.ToLower(w.Body.String()), "storage") {
			t.Fatalf("expected 400 storage downsize error, got %d (%s)", w.Code, w.Body.String())
		}
	}

	// Try lowering maxSpaces below 2 -> MUST fail 400
	{
		body := `{"name":"Team A","quota":{"cpuLimit":"16","memoryLimit":"32Gi","storageLimit":"200Gi","maxPods":80,"maxSpaces":1}}`
		w := httptest.NewRecorder()
		req := withIdentity(withRouteParams(httptest.NewRequest(http.MethodPut, "/api/v1/teams/team-a", strings.NewReader(body)), "id", "team-a"), adminID)
		srv.handleUpdateTeam(w, req)
		if w.Code != http.StatusBadRequest || !strings.Contains(strings.ToLower(w.Body.String()), "space count") {
			t.Fatalf("expected 400 space count downsize error, got %d (%s)", w.Code, w.Body.String())
		}
	}

	// Lowering to exact allocated total (10 CPU, 16Gi Mem, 150Gi Storage, 50 Pods, 2 Spaces) -> MUST succeed 200
	{
		body := `{"name":"Team A","quota":{"cpuLimit":"10","memoryLimit":"16Gi","storageLimit":"150Gi","maxPods":50,"maxSpaces":2}}`
		w := httptest.NewRecorder()
		req := withIdentity(withRouteParams(httptest.NewRequest(http.MethodPut, "/api/v1/teams/team-a", strings.NewReader(body)), "id", "team-a"), adminID)
		srv.handleUpdateTeam(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("expected 200 exact allocated budget update, got %d (%s)", w.Code, w.Body.String())
		}
	}
}
