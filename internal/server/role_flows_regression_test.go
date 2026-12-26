package server

import (
	"archive/zip"
	"bytes"
	"encoding/base64"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
	"github.com/kubeberth/kubeberth/internal/testutil"
)

func doTestJSONRequest(t *testing.T, baseURL, method, path, tok string, payload any) *http.Response {
	t.Helper()
	var body io.Reader
	if payload != nil {
		b, err := json.Marshal(payload)
		if err != nil {
			t.Fatalf("marshal payload: %v", err)
		}
		body = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, baseURL+path, body)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	if tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s failed: %v", method, path, err)
	}
	return resp
}

func loginTestMember(t *testing.T, baseURL, username, password string) string {
	t.Helper()
	resp := doTestJSONRequest(t, baseURL, http.MethodPost, "/api/v1/auth/login", "", map[string]string{
		"username": username,
		"password": password,
	})
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("login %s failed: status=%d body=%s", username, resp.StatusCode, string(raw))
	}
	var out struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(raw, &out); err != nil || out.Token == "" {
		t.Fatalf("login %s returned empty token: %s", username, string(raw))
	}
	return out.Token
}

func readTestZipEntries(t *testing.T, raw []byte) map[string]string {
	t.Helper()
	zr, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		t.Fatalf("invalid zip: %v", err)
	}
	out := make(map[string]string, len(zr.File))
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatalf("open zip entry %s: %v", f.Name, err)
		}
		b, _ := io.ReadAll(rc)
		_ = rc.Close()
		out[f.Name] = string(b)
	}
	return out
}

// TestPortalInviteLoginAndMemberIsolation validates the full ordinary-member
// onboarding and portal journey across Memory and SQLite stores:
// - Team Skill & MCP configuration and AI Access Pack / OpenAPI / Portal sync zip delivery
// - Self-service invite preview, join with password, login, and multi-team accept-invite
// - Ordinary member access to portal, grants, teams, own requests, and own-team templates
// - Isolation from other teams' members, templates, grants, and expired-token portal spaces
// - SQLite password-hash preservation on member listing and team deletion
func TestPortalInviteLoginAndMemberIsolation(t *testing.T) {
	_, kc := newMockK8sAPIServer(t)

	testutil.Stores(t, func(t *testing.T, repo, reader store.Repository) {
		ctx := t.Context()
		_ = repo.CreateTeam(ctx, &store.Team{ID: "default", Name: "默认团队"})
		_ = repo.CreateTeam(ctx, &store.Team{ID: "team-a", Name: "电商核心组"})
		_ = repo.CreateTeam(ctx, &store.Team{ID: "team-b", Name: "支付清算组"})

		_ = repo.CreateCluster(ctx, &store.Cluster{ID: "cl-dev", Name: "dev-cluster", Env: "dev", KubeconfigRaw: kc})
		_ = repo.CreateSpace(ctx, &store.Space{ID: "sp-a-dev", ClusterID: "cl-dev", ClusterEnv: "dev", Environment: "dev", TeamID: "team-a", Name: "电商-开发", Namespace: "kb-a-dev"})
		_ = repo.CreateSpace(ctx, &store.Space{ID: "sp-b-dev", ClusterID: "cl-dev", ClusterEnv: "dev", Environment: "dev", TeamID: "team-b", Name: "支付-开发", Namespace: "kb-b-dev"})

		_ = repo.CreateSpaceTemplate(ctx, &store.SpaceTemplate{ID: "tpl-global", TeamID: "", ClusterID: "cl-dev", Name: "通用研发模板"})
		_ = repo.CreateSpaceTemplate(ctx, &store.SpaceTemplate{ID: "tpl-a", TeamID: "team-a", ClusterID: "cl-dev", Name: "电商专属模板"})
		_ = repo.CreateSpaceTemplate(ctx, &store.SpaceTemplate{ID: "tpl-b", TeamID: "team-b", ClusterID: "cl-dev", Name: "支付专属模板"})

		passHash, _ := ext.HashPassword("Admin@2026")
		_ = repo.CreateMember(ctx, &store.Member{
			ID: "m-admin", Username: "admin", DisplayName: "平台管理员", TeamID: "default", Role: "admin", CanLogin: true, PasswordHash: passHash,
		})
		_ = repo.CreateMember(ctx, &store.Member{
			ID: "m-lead-a", Username: "lead.a", DisplayName: "王经理", TeamID: "team-a", Role: "lead", CanLogin: true, PasswordHash: passHash,
			Memberships: []store.TeamMembership{{TeamID: "team-a", Role: "lead"}},
		})
		_ = repo.CreateMember(ctx, &store.Member{
			ID: "m-dev-b", Username: "bob.b", DisplayName: "博支付", TeamID: "team-b", Role: "dev", CanLogin: true, PasswordHash: passHash,
			Memberships: []store.TeamMembership{{TeamID: "team-b", Role: "dev"}},
		})
		// Unrelated member token in team-b to verify GET /api/v1/tokens isolation
		_ = repo.CreateKubeconfigToken(ctx, &store.KubeconfigToken{
			ID: "tok-bob-b", Name: "bob-grant", MemberID: "m-dev-b", Username: "bob.b",
			TeamID: "team-b", ClusterID: "cl-dev", SpaceID: "sp-b-dev", Namespace: "kb-b-dev",
			TokenHash: ext.HashToken("kbtok_bob_private"),
		})

		srv := New(Config{Mode: "control", PublicURL: "https://kb.example.com"}, reader, k8s.NewManager(), ext.NewRegistry(ext.NewLocalAuthProvider(reader)))
		ts := httptest.NewServer(srv.Handler())
		defer ts.Close()

		adminTok := loginTestMember(t, ts.URL, "admin", "Admin@2026")
		leadATok := loginTestMember(t, ts.URL, "lead.a", "Admin@2026")

		// 1. Lead A configures a team-a Skill + MCP and binds them to team-a AI Kit
		resp := doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/ai-kit/skills", leadATok, map[string]any{
			"slug":        "shop-go-standard",
			"name":        "电商 Go 规范",
			"description": "电商核心组服务规范",
			"category":    "backend",
			"scope":       "team",
			"teamId":      "team-a",
			"content":     "# Shop Go Standard\nAlways define health probes.\n",
		})
		var skillA store.AISkill
		_ = json.NewDecoder(resp.Body).Decode(&skillA)
		resp.Body.Close()
		if resp.StatusCode != http.StatusCreated || skillA.ID == "" {
			t.Fatalf("lead create team-a skill failed: status=%d", resp.StatusCode)
		}

		resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/ai-kit/mcps", leadATok, map[string]any{
			"slug":      "shop-docs-mcp",
			"name":      "电商文档 MCP",
			"scope":     "team",
			"teamId":    "team-a",
			"transport": "http",
			"url":       "https://docs.internal.example.com/mcp",
			"authMode":  "env_bearer",
			"envKeys":   []map[string]any{{"name": "SHOP_DOCS_TOKEN", "required": true}},
		})
		var mcpA store.AIMCPServer
		_ = json.NewDecoder(resp.Body).Decode(&mcpA)
		resp.Body.Close()
		if resp.StatusCode != http.StatusCreated || mcpA.ID == "" {
			t.Fatalf("lead create team-a mcp failed: status=%d", resp.StatusCode)
		}

		resp = doTestJSONRequest(t, ts.URL, http.MethodPut, "/api/v1/teams/team-a/ai-kit", leadATok, map[string]any{
			"skillIds":           []string{skillA.ID},
			"mcpIds":             []string{mcpA.ID},
			"includeBuiltinMcp":  true,
			"customInstructions": "禁止在订单空间直接修改生产配置。",
		})
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("save team-a ai-kit failed: status=%d", resp.StatusCode)
		}

		// 2. Lead A creates an invite link for team-a bound to sp-a-dev
		resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/invites", leadATok, map[string]any{
			"teamId":       "team-a",
			"role":         "dev",
			"spaceIds":     []string{"sp-a-dev"},
			"grantPreset":  "deploy",
			"grantTtlDays": 14,
		})
		var invAResp struct {
			Invite store.TeamInvite `json:"invite"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&invAResp)
		resp.Body.Close()
		if resp.StatusCode != http.StatusCreated || invAResp.Invite.Code == "" {
			t.Fatalf("create team-a invite failed: status=%d", resp.StatusCode)
		}

		// Preview invite exposes skillCount & mcpCount accurately
		resp = doTestJSONRequest(t, ts.URL, http.MethodGet, "/api/v1/portal/invite/"+invAResp.Invite.Code, "", nil)
		var preview struct {
			Valid      bool `json:"valid"`
			SkillCount int  `json:"skillCount"`
			MCPCount   int  `json:"mcpCount"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&preview)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK || !preview.Valid || preview.SkillCount != 1 || preview.MCPCount != 2 {
			t.Fatalf("unexpected invite preview: status=%d preview=%+v", resp.StatusCode, preview)
		}

		// 3. New ordinary member alice.dev joins via invite code with a password
		resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/portal/join", "", map[string]any{
			"inviteCode":  invAResp.Invite.Code,
			"username":    "alice.dev",
			"displayName": "爱丽丝",
			"password":    "Alice@2026",
		})
		var joinOut struct {
			Token       string           `json:"token"`
			User        ext.Identity     `json:"user"`
			IssuedPacks []map[string]any `json:"issuedPacks"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&joinOut)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK || joinOut.Token == "" || len(joinOut.IssuedPacks) != 1 {
			t.Fatalf("portal join failed: status=%d packs=%d", resp.StatusCode, len(joinOut.IssuedPacks))
		}

		// Verify issued AI Access Pack ZIP contains team-a Skill + MCP + kubeconfig
		packB64, _ := joinOut.IssuedPacks[0]["aiAccessPackB64"].(string)
		packRaw, err := base64.StdEncoding.DecodeString(packB64)
		if err != nil {
			t.Fatalf("decode aiAccessPackB64: %v", err)
		}
		packFiles := readTestZipEntries(t, packRaw)
		for _, want := range []string{"kubeconfig.yaml", "manifest.json", "install-ai-env.sh", "skills/shop-go-standard/SKILL.md", "mcp/mcp.template.json"} {
			if _, ok := packFiles[want]; !ok {
				t.Fatalf("issued access pack missing %s", want)
			}
		}
		if !strings.Contains(packFiles["mcp/mcp.template.json"], "shop-docs-mcp") || !strings.Contains(packFiles["mcp/mcp.template.json"], "${SHOP_DOCS_TOKEN}") {
			t.Fatalf("mcp.template.json missing team-a MCP or env placeholder: %s", packFiles["mcp/mcp.template.json"])
		}

		// Verify /openapi/v1/ai-kit with issued AI token returns credential-free sync archive
		aiRawTok, _ := joinOut.IssuedPacks[0]["rawToken"].(string)
		if aiRawTok == "" {
			t.Fatalf("missing rawToken in issued pack")
		}
		resp = doTestJSONRequest(t, ts.URL, http.MethodGet, "/openapi/v1/ai-kit", aiRawTok, nil)
		var openAIKit struct {
			TeamID      string `json:"teamId"`
			KitHash     string `json:"kitHash"`
			SyncPackB64 string `json:"syncPackB64"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&openAIKit)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK || openAIKit.TeamID != "team-a" || openAIKit.KitHash == "" {
			t.Fatalf("/openapi/v1/ai-kit failed: status=%d out=%+v", resp.StatusCode, openAIKit)
		}
		syncRaw, err := base64.StdEncoding.DecodeString(openAIKit.SyncPackB64)
		if err != nil {
			t.Fatalf("decode syncPackB64: %v", err)
		}
		syncFiles := readTestZipEntries(t, syncRaw)
		if _, leaked := syncFiles["kubeconfig.yaml"]; leaked {
			t.Fatalf("credential-free sync pack must not contain kubeconfig.yaml")
		}
		if _, ok := syncFiles["skills/shop-go-standard/SKILL.md"]; !ok {
			t.Fatalf("sync pack missing team-a skill")
		}

		// 4. Logout and log back in as ordinary member via /api/v1/auth/login
		resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/auth/logout", joinOut.Token, nil)
		resp.Body.Close()
		aliceTok := loginTestMember(t, ts.URL, "alice.dev", "Alice@2026")

		// Verify ordinary member compatibility across portal, grants, teams, requests, and AI Kit endpoints
		resp = doTestJSONRequest(t, ts.URL, http.MethodGet, "/api/v1/auth/me", aliceTok, nil)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("ordinary member GET /api/v1/auth/me expected 200, got %d", resp.StatusCode)
		}

		resp = doTestJSONRequest(t, ts.URL, http.MethodGet, "/api/v1/portal/ai-kit", aliceTok, nil)
		var portalAIKit struct {
			Items []struct {
				TeamID string `json:"teamId"`
			} `json:"items"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&portalAIKit)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK || len(portalAIKit.Items) != 1 || portalAIKit.Items[0].TeamID != "team-a" {
			t.Fatalf("ordinary member GET /api/v1/portal/ai-kit unexpected: status=%d items=%+v", resp.StatusCode, portalAIKit.Items)
		}

		resp = doTestJSONRequest(t, ts.URL, http.MethodGet, "/api/v1/portal/spaces/sp-a-dev/overview", aliceTok, nil)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("authorized ordinary member GET /api/v1/portal/spaces/sp-a-dev/overview expected 200, got %d", resp.StatusCode)
		}

		// Ordinary member grant list returns only own tokens (even when querying another memberId)
		resp = doTestJSONRequest(t, ts.URL, http.MethodGet, "/api/v1/tokens?memberId=m-dev-b", aliceTok, nil)
		var tokList struct {
			Items []store.KubeconfigToken `json:"items"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&tokList)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK || len(tokList.Items) != 1 || tokList.Items[0].MemberID != joinOut.User.UserID {
			t.Fatalf("ordinary member GET /api/v1/tokens unexpected: status=%d items=%+v", resp.StatusCode, tokList.Items)
		}

		// Ordinary member team list returns only own team
		resp = doTestJSONRequest(t, ts.URL, http.MethodGet, "/api/v1/teams", aliceTok, nil)
		var teamList struct {
			Items []store.Team `json:"items"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&teamList)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK || len(teamList.Items) != 1 || teamList.Items[0].ID != "team-a" {
			t.Fatalf("ordinary member GET /api/v1/teams unexpected: status=%d items=%+v", resp.StatusCode, teamList.Items)
		}

		// Portal AI Kit zip: team-a succeeds (credential-free), team-b returns 403
		resp = doTestJSONRequest(t, ts.URL, http.MethodGet, "/api/v1/portal/teams/team-a/ai-kit.zip", aliceTok, nil)
		zipBytes, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("portal team-a ai-kit.zip expected 200, got %d", resp.StatusCode)
		}
		portalZipFiles := readTestZipEntries(t, zipBytes)
		if _, leaked := portalZipFiles["kubeconfig.yaml"]; leaked {
			t.Fatalf("portal ai-kit.zip must not contain kubeconfig.yaml")
		}
		resp = doTestJSONRequest(t, ts.URL, http.MethodGet, "/api/v1/portal/teams/team-b/ai-kit.zip", aliceTok, nil)
		resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("portal team-b ai-kit.zip expected 403 for non-member, got %d", resp.StatusCode)
		}

		// 5. Ordinary member isolation on admin/lead-only endpoints & space templates
		for _, forbiddenPath := range []string{
			"/api/v1/members",
			"/api/v1/audit",
			"/api/v1/usage",
			"/api/v1/ai-kit/skills",
			"/api/v1/release-tracks",
		} {
			r := doTestJSONRequest(t, ts.URL, http.MethodGet, forbiddenPath, aliceTok, nil)
			body, _ := io.ReadAll(r.Body)
			r.Body.Close()
			if r.StatusCode != http.StatusForbidden {
				t.Fatalf("ordinary member GET %s expected 403, got %d body=%s", forbiddenPath, r.StatusCode, string(body))
			}
		}

		resp = doTestJSONRequest(t, ts.URL, http.MethodGet, "/api/v1/space-templates", aliceTok, nil)
		var tplOut struct {
			Items []store.SpaceTemplate `json:"items"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&tplOut)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("ordinary member list space-templates status=%d", resp.StatusCode)
		}
		for _, tpl := range tplOut.Items {
			if tpl.ID == "tpl-b" {
				t.Fatalf("ordinary member leaked unrelated team-b space template: %+v", tplOut.Items)
			}
		}
		if len(tplOut.Items) != 2 {
			t.Fatalf("ordinary member expected 2 templates (tpl-global + tpl-a), got %d (%+v)", len(tplOut.Items), tplOut.Items)
		}

		// 6. Expired-token portal space consistency
		expiredAt := time.Now().UTC().Add(-2 * time.Hour)
		_ = repo.CreateKubeconfigToken(ctx, &store.KubeconfigToken{
			ID:        "tok-expired-b",
			Name:      "expired-b",
			MemberID:  joinOut.User.UserID,
			Username:  "alice.dev",
			TeamID:    "team-b",
			ClusterID: "cl-dev",
			SpaceID:   "sp-b-dev",
			Namespace: "kb-b-dev",
			TokenHash: ext.HashToken("kbtok_expired_test"),
			ExpiresAt: &expiredAt,
		})
		resp = doTestJSONRequest(t, ts.URL, http.MethodGet, "/api/v1/portal/me", aliceTok, nil)
		var portalMe struct {
			MySpaces  []store.Space           `json:"mySpaces"`
			MyTokens  []store.KubeconfigToken `json:"myTokens"`
			TeamLeads []map[string]string     `json:"teamLeads"`
			Templates []store.SpaceTemplate   `json:"templates"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&portalMe)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("portal/me status=%d", resp.StatusCode)
		}
		if len(portalMe.MyTokens) != 2 || len(portalMe.TeamLeads) != 1 || len(portalMe.Templates) != 2 {
			t.Fatalf("portal/me expected 2 tokens, 1 team lead, 2 templates; got tokens=%d leads=%d tpls=%d",
				len(portalMe.MyTokens), len(portalMe.TeamLeads), len(portalMe.Templates))
		}
		foundActiveA := false
		for _, sp := range portalMe.MySpaces {
			if sp.ID == "sp-a-dev" {
				foundActiveA = true
			}
			if sp.ID == "sp-b-dev" {
				t.Fatalf("portal/me listed sp-b-dev despite token being expired")
			}
		}
		if !foundActiveA {
			t.Fatalf("portal/me missing active authorized space sp-a-dev")
		}
		resp = doTestJSONRequest(t, ts.URL, http.MethodGet, "/api/v1/portal/spaces/sp-b-dev/overview", aliceTok, nil)
		resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("expired token should get 403 on portal space overview, got %d", resp.StatusCode)
		}

		// 7. Existing ordinary member accepts team-b invite to join second team & receive sp-b-dev pack
		resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/invites", adminTok, map[string]any{
			"teamId":   "team-b",
			"role":     "qa",
			"spaceIds": []string{"sp-b-dev"},
		})
		var invBResp struct {
			Invite store.TeamInvite `json:"invite"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&invBResp)
		resp.Body.Close()
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("create team-b invite failed: status=%d", resp.StatusCode)
		}

		resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/portal/accept-invite", aliceTok, map[string]any{
			"inviteCode": invBResp.Invite.Code,
		})
		var acceptOut struct {
			AddedTeam   bool             `json:"addedTeam"`
			IssuedPacks []map[string]any `json:"issuedPacks"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&acceptOut)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK || !acceptOut.AddedTeam || len(acceptOut.IssuedPacks) != 1 {
			t.Fatalf("accept-invite failed: status=%d out=%+v", resp.StatusCode, acceptOut)
		}

		// Verify SQLite/Memory parity for hasPassword & DeleteTeam password preservation
		resp = doTestJSONRequest(t, ts.URL, http.MethodGet, "/api/v1/members?teamId=team-a", adminTok, nil)
		var memList struct {
			Items []store.Member `json:"items"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&memList)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("admin list team-a members status=%d", resp.StatusCode)
		}
		foundAlice := false
		for _, m := range memList.Items {
			if m.Username == "alice.dev" {
				foundAlice = true
				if !m.HasPassword {
					t.Fatalf("GET /api/v1/members returned hasPassword=false for passworded member alice.dev")
				}
			}
		}
		if !foundAlice {
			t.Fatalf("alice.dev missing from admin member list")
		}

		// Deleting an extra team that alice also belongs to must preserve her password hash
		_ = repo.CreateTeam(ctx, &store.Team{ID: "team-tmp", Name: "临时项目组"})
		resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/teams/team-tmp/members", adminTok, map[string]any{
			"username": "alice.dev",
			"role":     "dev",
		})
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("add alice to team-tmp status=%d", resp.StatusCode)
		}
		resp = doTestJSONRequest(t, ts.URL, http.MethodDelete, "/api/v1/teams/team-tmp", adminTok, nil)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("delete team-tmp status=%d", resp.StatusCode)
		}
		_ = loginTestMember(t, ts.URL, "alice.dev", "Alice@2026")

		// Now alice.dev can access team-b ai-kit.zip
		resp = doTestJSONRequest(t, ts.URL, http.MethodGet, "/api/v1/portal/teams/team-b/ai-kit.zip", aliceTok, nil)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("after joining team-b, portal team-b ai-kit.zip expected 200, got %d", resp.StatusCode)
		}
	})
}

// TestMultiTeamLeadQuotaUsageAndRequestScopes validates two-tier team/space quotas,
// quota approvals, multi-team lead request deletion RBAC, and usage summary scoping.
func TestMultiTeamLeadQuotaUsageAndRequestScopes(t *testing.T) {
	_, kc := newMockK8sAPIServer(t)

	testutil.Stores(t, func(t *testing.T, repo, reader store.Repository) {
		ctx := t.Context()
		_ = repo.CreateTeam(ctx, &store.Team{
			ID: "team-a", Name: "团队A",
			Quota: store.ResourceQuotaSpec{CPULimit: "4", MemoryLimit: "8Gi", StorageLimit: "40Gi", MaxPods: 20, MaxSpaces: 2},
		})
		_ = repo.CreateTeam(ctx, &store.Team{
			ID: "team-b", Name: "团队B",
			Quota: store.ResourceQuotaSpec{CPULimit: "4", MemoryLimit: "8Gi", StorageLimit: "40Gi", MaxPods: 20, MaxSpaces: 2},
		})
		_ = repo.CreateTeam(ctx, &store.Team{
			ID: "team-c", Name: "团队C",
			Quota: store.ResourceQuotaSpec{CPULimit: "4", MemoryLimit: "8Gi", StorageLimit: "40Gi", MaxPods: 20, MaxSpaces: 2},
		})
		_ = repo.CreateCluster(ctx, &store.Cluster{ID: "cl-1", Name: "dev-cls", Env: "dev", KubeconfigRaw: kc})
		_ = repo.CreateSpace(ctx, &store.Space{
			ID: "sp-a-1", ClusterID: "cl-1", TeamID: "team-a", Name: "a-dev", Namespace: "ns-a-dev", Environment: "dev",
			Quota: store.ResourceQuotaSpec{CPULimit: "1", MemoryLimit: "2Gi", StorageLimit: "10Gi", MaxPods: 5},
		})
		_ = repo.CreateSpace(ctx, &store.Space{
			ID: "sp-c-1", ClusterID: "cl-1", TeamID: "team-c", Name: "c-dev", Namespace: "ns-c-dev", Environment: "dev",
			Quota: store.ResourceQuotaSpec{CPULimit: "1", MemoryLimit: "2Gi", StorageLimit: "10Gi", MaxPods: 5},
		})

		passHash, _ := ext.HashPassword("Pass@2026")
		_ = repo.CreateMember(ctx, &store.Member{
			ID: "m-admin", Username: "admin", DisplayName: "平台管理员", TeamID: "team-a", Role: "admin", CanLogin: true, PasswordHash: passHash,
		})
		// multi.lead has primary TeamID="team-a" (where role is dev), and leads team-b and team-c.
		_ = repo.CreateMember(ctx, &store.Member{
			ID: "m-multi", Username: "multi.lead", DisplayName: "跨团队负责人", TeamID: "team-a", Role: "lead", CanLogin: true, PasswordHash: passHash,
			Memberships: []store.TeamMembership{
				{TeamID: "team-a", Role: "dev"},
				{TeamID: "team-b", Role: "lead"},
				{TeamID: "team-c", Role: "lead"},
			},
		})

		srv := New(Config{Mode: "control", PublicURL: "https://kb.example.com"}, reader, k8s.NewManager(), ext.NewRegistry(ext.NewLocalAuthProvider(reader)))
		ts := httptest.NewServer(srv.Handler())
		defer ts.Close()

		adminTok := loginTestMember(t, ts.URL, "admin", "Pass@2026")
		leadTok := loginTestMember(t, ts.URL, "multi.lead", "Pass@2026")

		// 1. Space creation & two-tier quota enforcement in team-b
		createSpace := func(name, ns, cpu, mem, storage string, pods int) *http.Response {
			return doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/spaces", leadTok, map[string]any{
				"clusterId":       "cl-1",
				"teamId":          "team-b",
				"name":            name,
				"namespace":       ns,
				"createNamespace": false,
				"quota": map[string]any{
					"cpuLimit":     cpu,
					"memoryLimit":  mem,
					"storageLimit": storage,
					"maxPods":      pods,
				},
			})
		}

		resp := createSpace("b-dev-1", "ns-b-1", "2", "4Gi", "20Gi", 10)
		var spB1 store.Space
		_ = json.NewDecoder(resp.Body).Decode(&spB1)
		resp.Body.Close()
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("create sp-b-1 expected 201, got %d", resp.StatusCode)
		}

		// Exceeding team CPU cap (2 + 3 > 4) must be rejected (400)
		resp = createSpace("b-over", "ns-b-over", "3", "2Gi", "10Gi", 5)
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("over-budget space expected 400, got %d", resp.StatusCode)
		}

		resp = createSpace("b-dev-2", "ns-b-2", "1", "2Gi", "10Gi", 5)
		var spB2 store.Space
		_ = json.NewDecoder(resp.Body).Decode(&spB2)
		resp.Body.Close()
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("create sp-b-2 expected 201, got %d", resp.StatusCode)
		}

		// Exceeding MaxSpaces=2 must be rejected (400)
		resp = createSpace("b-dev-3", "ns-b-3", "500m", "1Gi", "5Gi", 2)
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("3rd space exceeding maxSpaces=2 expected 400, got %d", resp.StatusCode)
		}

		// Admin cannot downsize team-b CPU below already-allocated 3 CPU
		resp = doTestJSONRequest(t, ts.URL, http.MethodPut, "/api/v1/teams/team-b", adminTok, map[string]any{
			"name":  "团队B",
			"quota": map[string]any{"cpuLimit": "2", "memoryLimit": "8Gi", "storageLimit": "40Gi", "maxPods": 20, "maxSpaces": 2},
		})
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("team quota downsize below allocated expected 400, got %d", resp.StatusCode)
		}

		// Quota expansion request within budget succeeds when approved by multi.lead
		_ = repo.CreateResourceRequest(ctx, &store.ResourceRequest{
			ID: "req-quota-ok", Type: "quota", Status: "pending", ClusterID: "cl-1", TeamID: "team-b",
			SpaceID: spB2.ID, SpaceName: spB2.Name, Namespace: spB2.Namespace, MemberID: "m-dev", Username: "dev.b",
			TargetQuota: store.ResourceQuotaSpec{CPULimit: "2"},
		})
		resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/requests/req-quota-ok/approve", leadTok, map[string]any{})
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("approve within-budget quota request expected 200, got %d body=%s", resp.StatusCode, string(body))
		}
		updatedB2, _ := repo.GetSpace(ctx, spB2.ID)
		if updatedB2.Quota.CPULimit != "2" {
			t.Fatalf("expected updated space CPU=2, got %q", updatedB2.Quota.CPULimit)
		}

		// Quota expansion exceeding budget (2 + 3 > 4) must be blocked on approve
		_ = repo.CreateResourceRequest(ctx, &store.ResourceRequest{
			ID: "req-quota-over", Type: "quota", Status: "pending", ClusterID: "cl-1", TeamID: "team-b",
			SpaceID: spB2.ID, SpaceName: spB2.Name, Namespace: spB2.Namespace, MemberID: "m-dev", Username: "dev.b",
			TargetQuota: store.ResourceQuotaSpec{CPULimit: "3"},
		})
		resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/requests/req-quota-over/approve", leadTok, map[string]any{})
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("approve over-budget quota request expected 400, got %d", resp.StatusCode)
		}

		// 2. Multi-team lead request deletion must enforce IsLeadOf rather than primary TeamID
		_ = repo.CreateResourceRequest(ctx, &store.ResourceRequest{
			ID: "req-team-a", Type: "storage", Status: "pending", ClusterID: "cl-1", TeamID: "team-a",
			SpaceID: "sp-a-1", Namespace: "ns-a-dev", MemberID: "m-other", Username: "other.a", VolumeName: "data", Size: "5Gi",
		})
		_ = repo.CreateResourceRequest(ctx, &store.ResourceRequest{
			ID: "req-team-b", Type: "storage", Status: "pending", ClusterID: "cl-1", TeamID: "team-b",
			SpaceID: spB1.ID, Namespace: spB1.Namespace, MemberID: "m-other", Username: "other.b", VolumeName: "data", Size: "5Gi",
		})

		resp = doTestJSONRequest(t, ts.URL, http.MethodDelete, "/api/v1/requests/req-team-a", leadTok, nil)
		resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("multi.lead (dev in team-a) deleting req-team-a expected 403, got %d", resp.StatusCode)
		}
		resp = doTestJSONRequest(t, ts.URL, http.MethodDelete, "/api/v1/requests/req-team-b", leadTok, nil)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("multi.lead (lead in team-b) deleting req-team-b expected 200, got %d", resp.StatusCode)
		}

		// 3. Multi-team lead GET /api/v1/usage must cover all managed teams (team-b & team-c) and exclude team-a
		resp = doTestJSONRequest(t, ts.URL, http.MethodGet, "/api/v1/usage", leadTok, nil)
		var usageOut struct {
			Teams []struct {
				TeamID string `json:"teamId"`
			} `json:"teams"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&usageOut)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("multi.lead GET /api/v1/usage status=%d", resp.StatusCode)
		}
		seenTeams := map[string]bool{}
		for _, tm := range usageOut.Teams {
			seenTeams[tm.TeamID] = true
		}
		if seenTeams["team-a"] {
			t.Fatalf("multi.lead usage leaked unmanaged team-a: %+v", usageOut.Teams)
		}
		if !seenTeams["team-b"] || !seenTeams["team-c"] {
			t.Fatalf("multi.lead usage missing managed teams (want team-b and team-c): %+v", usageOut.Teams)
		}
	})
}

func newReleaseMockK8sServer(t *testing.T, failSnapshot, failProdDeploy *atomic.Bool) (*httptest.Server, string) {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		p := r.URL.Path

		if failSnapshot.Load() && r.Method == http.MethodGet && strings.Contains(p, "/namespaces/ns-prod/") {
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","message":"simulated snapshot error","code":500}`))
			return
		}
		if failProdDeploy.Load() && (r.Method == http.MethodPost || r.Method == http.MethodPut || r.Method == http.MethodPatch) && strings.Contains(p, "/namespaces/ns-prod/") {
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","message":"simulated prod deploy error","code":500}`))
			return
		}

		switch {
		case r.Method == http.MethodGet && strings.HasSuffix(p, "/deployments"):
			if strings.Contains(p, "/namespaces/ns-dev/") || strings.Contains(p, "/namespaces/ns-test/") || strings.Contains(p, "/namespaces/ns-prod/") {
				_, _ = w.Write([]byte(`{"apiVersion":"apps/v1","kind":"DeploymentList","items":[{"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"web","namespace":"ns-dev","uid":"uid-web","generation":2},"spec":{"replicas":1,"selector":{"matchLabels":{"app":"web"}},"template":{"metadata":{"labels":{"app":"web"}},"spec":{"containers":[{"name":"web","image":"nginx:1.25"}]}}},"status":{"observedGeneration":2,"replicas":1,"updatedReplicas":1,"readyReplicas":1,"availableReplicas":1}}]}`))
				return
			}
			_, _ = w.Write([]byte(`{"apiVersion":"apps/v1","kind":"DeploymentList","items":[]}`))
		case r.Method == http.MethodGet && strings.Contains(p, "/deployments/"):
			_, _ = w.Write([]byte(`{"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"web","uid":"uid-web","generation":2},"spec":{"replicas":1,"selector":{"matchLabels":{"app":"web"}},"template":{"metadata":{"labels":{"app":"web"}},"spec":{"containers":[{"name":"web","image":"nginx:1.25"}]}}},"status":{"observedGeneration":2,"replicas":1,"updatedReplicas":1,"readyReplicas":1,"availableReplicas":1}}`))
		case r.Method == http.MethodGet && strings.HasSuffix(p, "/statefulsets"):
			_, _ = w.Write([]byte(`{"apiVersion":"apps/v1","kind":"StatefulSetList","items":[]}`))
		case r.Method == http.MethodGet && strings.HasSuffix(p, "/daemonsets"):
			_, _ = w.Write([]byte(`{"apiVersion":"apps/v1","kind":"DaemonSetList","items":[]}`))
		case r.Method == http.MethodGet && strings.HasSuffix(p, "/replicasets"):
			if strings.Contains(p, "/namespaces/ns-dev/") || strings.Contains(p, "/namespaces/ns-test/") || strings.Contains(p, "/namespaces/ns-prod/") {
				_, _ = w.Write([]byte(`{"apiVersion":"apps/v1","kind":"ReplicaSetList","items":[{"apiVersion":"apps/v1","kind":"ReplicaSet","metadata":{"name":"web-6d8f9","uid":"uid-web-rs","labels":{"app":"web","pod-template-hash":"6d8f9"},"annotations":{"deployment.kubernetes.io/revision":"2"},"ownerReferences":[{"apiVersion":"apps/v1","kind":"Deployment","name":"web","uid":"uid-web"}]},"spec":{"replicas":1,"selector":{"matchLabels":{"app":"web","pod-template-hash":"6d8f9"}},"template":{"metadata":{"labels":{"app":"web","pod-template-hash":"6d8f9"}},"spec":{"containers":[{"name":"web","image":"nginx:1.25"}]}}},"status":{"replicas":1,"readyReplicas":1,"availableReplicas":1}}]}`))
				return
			}
			_, _ = w.Write([]byte(`{"apiVersion":"apps/v1","kind":"ReplicaSetList","items":[]}`))
		case r.Method == http.MethodGet && strings.HasSuffix(p, "/services"):
			_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"ServiceList","items":[]}`))
		case r.Method == http.MethodGet && strings.HasSuffix(p, "/configmaps"):
			_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"ConfigMapList","items":[]}`))
		case r.Method == http.MethodGet && strings.HasSuffix(p, "/ingresses"):
			_, _ = w.Write([]byte(`{"apiVersion":"networking.k8s.io/v1","kind":"IngressList","items":[]}`))
		case r.Method == http.MethodGet && strings.HasSuffix(p, "/jobs"):
			_, _ = w.Write([]byte(`{"apiVersion":"batch/v1","kind":"JobList","items":[]}`))
		case r.Method == http.MethodGet && strings.HasSuffix(p, "/cronjobs"):
			_, _ = w.Write([]byte(`{"apiVersion":"batch/v1","kind":"CronJobList","items":[]}`))
		case r.Method == http.MethodGet && strings.HasSuffix(p, "/pods"):
			if strings.Contains(p, "/namespaces/ns-dev/") || strings.Contains(p, "/namespaces/ns-test/") || strings.Contains(p, "/namespaces/ns-prod/") {
				_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"PodList","items":[{"apiVersion":"v1","kind":"Pod","metadata":{"name":"web-6d8f9-p1","uid":"uid-web-p1","labels":{"app":"web","pod-template-hash":"6d8f9"},"ownerReferences":[{"apiVersion":"apps/v1","kind":"ReplicaSet","name":"web-6d8f9","uid":"uid-web-rs"}]},"spec":{"containers":[{"name":"web","image":"nginx:1.25"}]},"status":{"phase":"Running","conditions":[{"type":"Ready","status":"True"}],"containerStatuses":[{"name":"web","image":"nginx:1.25","ready":true}]}}]}`))
				return
			}
			_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"PodList","items":[]}`))
		case r.Method == http.MethodGet && strings.HasSuffix(p, "/persistentvolumeclaims"):
			_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"PersistentVolumeClaimList","items":[]}`))
		case r.Method == http.MethodGet && strings.HasSuffix(p, "/resourcequotas"):
			_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"ResourceQuotaList","items":[]}`))
		case r.Method == http.MethodGet && strings.HasSuffix(p, "/limitranges"):
			_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"LimitRangeList","items":[]}`))
		case r.Method == http.MethodGet && strings.HasSuffix(p, "/events"):
			_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"EventList","items":[]}`))
		case r.Method == http.MethodGet && strings.HasPrefix(p, "/api/v1/namespaces/"):
			parts := strings.Split(strings.TrimPrefix(p, "/api/v1/namespaces/"), "/")
			if len(parts) == 1 {
				_, _ = fmt.Fprintf(w, `{"apiVersion":"v1","kind":"Namespace","metadata":{"name":%q}}`, parts[0])
				return
			}
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"NotFound","code":404}`))
		case r.Method == http.MethodPost || r.Method == http.MethodPut || r.Method == http.MethodPatch:
			_, _ = io.ReadAll(r.Body)
			if strings.Contains(p, "/deployments") {
				_, _ = w.Write([]byte(`{"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"web","uid":"uid-web","generation":2},"spec":{"replicas":1,"selector":{"matchLabels":{"app":"web"}},"template":{"metadata":{"labels":{"app":"web"}},"spec":{"containers":[{"name":"web","image":"nginx:1.25"}]}}},"status":{"observedGeneration":2,"replicas":1,"updatedReplicas":1,"readyReplicas":1,"availableReplicas":1}}`))
			} else {
				_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"cfg"}}`))
			}
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	kubeconfig := fmt.Sprintf(`apiVersion: v1
kind: Config
clusters:
- name: mock
  cluster:
    server: %s
contexts:
- name: mock
  context:
    cluster: mock
    user: mock
current-context: mock
users:
- name: mock
  user:
    token: mock-token
`, srv.URL)
	return srv, kubeconfig
}

// TestReleasePromotionAndRollbackStateConsistency validates that current production
// versions and candidate/historical versions maintain consistent states across:
// - Candidate approval reject/delete and prod deployment failures (current prod stays deployed)
// - executeNow pre-deploy snapshot failure vs deploy failure
// - Rejecting a re-deploy approval on the current live production version (stays deployed)
// - Rollback failure, rollback success, and rejecting/deleting a rolled-back version's request
func TestReleasePromotionAndRollbackStateConsistency(t *testing.T) {
	var failSnapshot, failProdDeploy atomic.Bool
	_, kc := newReleaseMockK8sServer(t, &failSnapshot, &failProdDeploy)

	testutil.Stores(t, func(t *testing.T, repo, reader store.Repository) {
		ctx := t.Context()
		failSnapshot.Store(false)
		failProdDeploy.Store(false)

		_ = repo.CreateTeam(ctx, &store.Team{ID: "team-a", Name: "电商核心组"})
		_ = repo.CreateCluster(ctx, &store.Cluster{ID: "cl-1", Name: "host", Env: "dev", KubeconfigRaw: kc})
		_ = repo.CreateSpace(ctx, &store.Space{ID: "sp-dev", ClusterID: "cl-1", TeamID: "team-a", Name: "dev", Namespace: "ns-dev", Environment: "dev"})
		_ = repo.CreateSpace(ctx, &store.Space{ID: "sp-test", ClusterID: "cl-1", TeamID: "team-a", Name: "test", Namespace: "ns-test", Environment: "test"})
		_ = repo.CreateSpace(ctx, &store.Space{ID: "sp-prod", ClusterID: "cl-1", TeamID: "team-a", Name: "prod", Namespace: "ns-prod", Environment: "prod"})

		passHash, _ := ext.HashPassword("Pass@2026")
		_ = repo.CreateMember(ctx, &store.Member{ID: "m-admin", Username: "admin", DisplayName: "管理员", TeamID: "team-a", Role: "admin", CanLogin: true, PasswordHash: passHash})
		_ = repo.CreateMember(ctx, &store.Member{
			ID: "m-lead", Username: "wang.lead", DisplayName: "王经理", TeamID: "team-a", Role: "lead", CanLogin: true, PasswordHash: passHash,
			Memberships: []store.TeamMembership{{TeamID: "team-a", Role: "lead"}},
		})

		srv := New(Config{Mode: "control", PublicURL: "https://kb.example.com"}, reader, k8s.NewManager(), ext.NewRegistry(ext.NewLocalAuthProvider(reader)))
		ts := httptest.NewServer(srv.Handler())
		defer ts.Close()

		adminTok := loginTestMember(t, ts.URL, "admin", "Pass@2026")
		leadTok := loginTestMember(t, ts.URL, "wang.lead", "Pass@2026")

		// Admin creates Dev -> Test -> Prod release track
		resp := doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/release-tracks", adminTok, map[string]any{
			"name":            "shop-api",
			"teamId":          "team-a",
			"devSpaceId":      "sp-dev",
			"testSpaceId":     "sp-test",
			"prodSpaceId":     "sp-prod",
			"requireTestPass": true,
			"autoFreezeProd":  true,
		})
		var tr store.ReleaseTrack
		_ = json.NewDecoder(resp.Body).Decode(&tr)
		resp.Body.Close()
		if resp.StatusCode != http.StatusCreated || tr.ID == "" {
			t.Fatalf("create track failed: status=%d", resp.StatusCode)
		}

		cutAndVerify := func(ver string) store.AppRelease {
			time.Sleep(2 * time.Millisecond)
			r := doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/release-tracks/"+tr.ID+"/cut", leadTok, map[string]any{"version": ver})
			var rel store.AppRelease
			_ = json.NewDecoder(r.Body).Decode(&rel)
			r.Body.Close()
			if r.StatusCode != http.StatusCreated {
				t.Fatalf("cut %s status=%d", ver, r.StatusCode)
			}
			r = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/releases/"+rel.ID+"/promote-test", leadTok, nil)
			b, _ := io.ReadAll(r.Body)
			r.Body.Close()
			if r.StatusCode != http.StatusOK {
				t.Fatalf("promote-test %s status=%d body=%s", ver, r.StatusCode, string(b))
			}
			r = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/releases/"+rel.ID+"/verify-test", leadTok, nil)
			b, _ = io.ReadAll(r.Body)
			r.Body.Close()
			if r.StatusCode != http.StatusOK {
				t.Fatalf("verify-test %s status=%d body=%s", ver, r.StatusCode, string(b))
			}
			got, _ := repo.GetAppRelease(ctx, rel.ID)
			return *got
		}

		v1 := cutAndVerify("v1.0.0")

		// Lead submits v1.0.0 for prod -> lead cannot approve (403) -> admin approves -> deployed + auto-frozen
		resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/releases/"+v1.ID+"/promote-prod", leadTok, map[string]any{"reason": "ship v1"})
		var prom1 struct {
			Request store.ResourceRequest `json:"request"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&prom1)
		resp.Body.Close()
		if resp.StatusCode != http.StatusAccepted || prom1.Request.ID == "" {
			t.Fatalf("lead promote-prod v1 expected 202, got %d", resp.StatusCode)
		}
		resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/requests/"+prom1.Request.ID+"/approve", leadTok, map[string]any{})
		resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("lead approving release_prod expected 403, got %d", resp.StatusCode)
		}
		resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/requests/"+prom1.Request.ID+"/approve", adminTok, map[string]any{})
		raw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("admin approve v1 expected 200, got %d body=%s", resp.StatusCode, string(raw))
		}
		v1Fresh, _ := repo.GetAppRelease(ctx, v1.ID)
		if v1Fresh.ProdStatus != "deployed" || v1Fresh.ProdDeployedAt == nil {
			t.Fatalf("expected v1 deployed, got status=%s deployedAt=%v", v1Fresh.ProdStatus, v1Fresh.ProdDeployedAt)
		}
		prodSp, _ := repo.GetSpace(ctx, "sp-prod")
		if !prodSp.Frozen {
			t.Fatalf("expected sp-prod auto-frozen after prod deploy")
		}

		// Cut candidate v1.0.1 while v1.0.0 is current production version
		v2 := cutAndVerify("v1.0.1")

		// Candidate v2 rejected and deleted: v2 -> pending, current prod v1 stays deployed
		for _, action := range []string{"reject", "delete"} {
			resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/releases/"+v2.ID+"/promote-prod", leadTok, map[string]any{"reason": "candidate v2 " + action})
			var candReq struct {
				Request store.ResourceRequest `json:"request"`
			}
			_ = json.NewDecoder(resp.Body).Decode(&candReq)
			resp.Body.Close()
			if resp.StatusCode != http.StatusAccepted {
				t.Fatalf("candidate v2 promote (%s) expected 202, got %d", action, resp.StatusCode)
			}
			if action == "reject" {
				resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/requests/"+candReq.Request.ID+"/reject", adminTok, map[string]any{"reason": "defer"})
			} else {
				resp = doTestJSONRequest(t, ts.URL, http.MethodDelete, "/api/v1/requests/"+candReq.Request.ID, adminTok, nil)
			}
			resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("%s candidate v2 expected 200, got %d", action, resp.StatusCode)
			}
			v1Now, _ := repo.GetAppRelease(ctx, v1.ID)
			v2Now, _ := repo.GetAppRelease(ctx, v2.ID)
			if v1Now.ProdStatus != "deployed" || v2Now.ProdStatus != "pending" || v2Now.ProdApprovalRequestID != "" {
				t.Fatalf("after %s candidate v2: expected v1=deployed v2=pending, got v1=%q v2=%q req=%q", action, v1Now.ProdStatus, v2Now.ProdStatus, v2Now.ProdApprovalRequestID)
			}
		}

		// Candidate v2 executeNow fails pre-deploy snapshot: v2 restored to pending, current prod v1 stays deployed
		failSnapshot.Store(true)
		resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/releases/"+v2.ID+"/promote-prod", adminTok, map[string]any{
			"reason":     "direct ship v2",
			"executeNow": true,
		})
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadGateway {
			t.Fatalf("expected 502 on snapshot failure, got %d", resp.StatusCode)
		}
		v1Now, _ := repo.GetAppRelease(ctx, v1.ID)
		v2Now, _ := repo.GetAppRelease(ctx, v2.ID)
		if v1Now.ProdStatus != "deployed" || v2Now.ProdStatus != "pending" || v2Now.ProdApprovalRequestID != "" {
			t.Fatalf("after executeNow snapshot failure: expected v1=deployed v2=pending, got v1=%q v2=%q req=%q", v1Now.ProdStatus, v2Now.ProdStatus, v2Now.ProdApprovalRequestID)
		}

		// Candidate v2 executeNow fails prod deploy: v2=failed (cleared req link), current prod v1 stays deployed
		failSnapshot.Store(false)
		failProdDeploy.Store(true)
		resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/releases/"+v2.ID+"/promote-prod", adminTok, map[string]any{
			"reason":     "direct ship v2 deploy-fail",
			"executeNow": true,
		})
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadGateway {
			t.Fatalf("expected 502 on executeNow deploy failure, got %d", resp.StatusCode)
		}
		v1Now, _ = repo.GetAppRelease(ctx, v1.ID)
		v2Now, _ = repo.GetAppRelease(ctx, v2.ID)
		if v1Now.ProdStatus != "deployed" || v2Now.ProdStatus != "failed" || v2Now.ProdApprovalRequestID != "" {
			t.Fatalf("after executeNow deploy failure: expected v1=deployed v2=failed, got v1=%q v2=%q req=%q", v1Now.ProdStatus, v2Now.ProdStatus, v2Now.ProdApprovalRequestID)
		}
		failProdDeploy.Store(false)

		// Candidate v2 approved deploy fails: v2=failed & req=failed, current prod v1 stays deployed
		failSnapshot.Store(false)
		resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/releases/"+v2.ID+"/promote-prod", leadTok, map[string]any{"reason": "candidate v2 deploy-fail"})
		var candFailReq struct {
			Request store.ResourceRequest `json:"request"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&candFailReq)
		resp.Body.Close()
		failProdDeploy.Store(true)
		resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/requests/"+candFailReq.Request.ID+"/approve", adminTok, map[string]any{})
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadGateway {
			t.Fatalf("candidate deploy failure expected 502, got %d", resp.StatusCode)
		}
		reqAfterCandFail, _ := repo.GetResourceRequest(ctx, candFailReq.Request.ID)
		v1Now, _ = repo.GetAppRelease(ctx, v1.ID)
		v2Now, _ = repo.GetAppRelease(ctx, v2.ID)
		if reqAfterCandFail.Status != "failed" || v2Now.ProdStatus != "failed" || v2Now.ProdApprovalRequestID != "" || v1Now.ProdStatus != "deployed" {
			t.Fatalf("after candidate deploy failure: expected req=failed v2=failed v1=deployed, got req=%q v2=%q(%q) v1=%q",
				reqAfterCandFail.Status, v2Now.ProdStatus, v2Now.ProdApprovalRequestID, v1Now.ProdStatus)
		}

		// Recover and ship v2 directly -> v2 becomes the latest deployed production version
		failProdDeploy.Store(false)
		time.Sleep(2 * time.Millisecond)
		resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/releases/"+v2.ID+"/promote-prod", adminTok, map[string]any{
			"reason":     "direct ship v2 retry",
			"executeNow": true,
		})
		raw, _ = io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("direct ship v2 retry expected 200, got %d body=%s", resp.StatusCode, string(raw))
		}

		// Rejecting a re-deploy approval on the current live production version (v2) keeps v2 as deployed
		resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/releases/"+v2.ID+"/promote-prod", leadTok, map[string]any{
			"reason":   "reapply live v2",
			"rollback": true,
		})
		var liveRejectReq struct {
			Request store.ResourceRequest `json:"request"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&liveRejectReq)
		resp.Body.Close()
		if resp.StatusCode != http.StatusAccepted {
			t.Fatalf("submit reapply on live v2 expected 202, got %d", resp.StatusCode)
		}
		resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/requests/"+liveRejectReq.Request.ID+"/reject", adminTok, map[string]any{"reason": "not needed"})
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("reject reapply on live v2 expected 200, got %d", resp.StatusCode)
		}
		v2Now, _ = repo.GetAppRelease(ctx, v2.ID)
		if v2Now.ProdStatus != "deployed" || v2Now.ProdApprovalRequestID != "" {
			t.Fatalf("current live prod v2 must remain deployed after rejected re-apply, got status=%q req=%q", v2Now.ProdStatus, v2Now.ProdApprovalRequestID)
		}

		// Rejecting a rollback approval to superseded v1 restores v1 to deployed (not pending or rolled_back), leaving v2 live
		resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/releases/"+v1.ID+"/promote-prod", leadTok, map[string]any{
			"reason":   "rollback to v1",
			"rollback": true,
		})
		var rbRejectV1 struct {
			Request store.ResourceRequest `json:"request"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&rbRejectV1)
		resp.Body.Close()
		resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/requests/"+rbRejectV1.Request.ID+"/reject", adminTok, map[string]any{"reason": "hold"})
		resp.Body.Close()
		v1Now, _ = repo.GetAppRelease(ctx, v1.ID)
		v2Now, _ = repo.GetAppRelease(ctx, v2.ID)
		if v1Now.ProdStatus != "deployed" || v2Now.ProdStatus != "deployed" || !v2Now.ProdDeployedAt.After(*v1Now.ProdDeployedAt) {
			t.Fatalf("after rejecting rollback to superseded v1: expected v1=deployed(older) v2=deployed(live), got v1=%q v2=%q", v1Now.ProdStatus, v2Now.ProdStatus)
		}

		// Failed rollback deploy to v1 marks v1=failed and request=failed while current live prod v2 stays deployed
		resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/releases/"+v1.ID+"/promote-prod", leadTok, map[string]any{
			"reason":   "rollback to v1 deploy-fail",
			"rollback": true,
		})
		var rbFailV1 struct {
			Request store.ResourceRequest `json:"request"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&rbFailV1)
		resp.Body.Close()
		failProdDeploy.Store(true)
		resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/requests/"+rbFailV1.Request.ID+"/approve", adminTok, map[string]any{})
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadGateway {
			t.Fatalf("failed rollback deploy expected 502, got %d", resp.StatusCode)
		}
		failProdDeploy.Store(false)
		rbFailReqState, _ := repo.GetResourceRequest(ctx, rbFailV1.Request.ID)
		v1Now, _ = repo.GetAppRelease(ctx, v1.ID)
		v2Now, _ = repo.GetAppRelease(ctx, v2.ID)
		if rbFailReqState.Status != "failed" || v1Now.ProdStatus != "failed" || v1Now.ProdApprovalRequestID != "" || v2Now.ProdStatus != "deployed" {
			t.Fatalf("after failed rollback to v1: expected req=failed v1=failed v2=deployed, got req=%q v1=%q(%q) v2=%q",
				rbFailReqState.Status, v1Now.ProdStatus, v1Now.ProdApprovalRequestID, v2Now.ProdStatus)
		}

		// Execute rollback to v1 -> v1 becomes deployed (newest) and v2 transitions to rolled_back
		time.Sleep(2 * time.Millisecond)
		resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/releases/"+v1.ID+"/promote-prod", leadTok, map[string]any{
			"reason":   "rollback to v1 final",
			"rollback": true,
		})
		var rbFinalReq struct {
			Request store.ResourceRequest `json:"request"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&rbFinalReq)
		resp.Body.Close()
		resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/requests/"+rbFinalReq.Request.ID+"/approve", adminTok, map[string]any{})
		raw, _ = io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("approve rollback to v1 expected 200, got %d body=%s", resp.StatusCode, string(raw))
		}
		v1Now, _ = repo.GetAppRelease(ctx, v1.ID)
		v2Now, _ = repo.GetAppRelease(ctx, v2.ID)
		if v1Now.ProdStatus != "deployed" || v2Now.ProdStatus != "rolled_back" {
			t.Fatalf("rollback final state mismatch: v1=%q v2=%q", v1Now.ProdStatus, v2Now.ProdStatus)
		}

		// Rejecting and deleting a subsequent approval for rolled-back v2 restores v2 to rolled_back while v1 stays deployed
		for _, action := range []string{"reject", "delete"} {
			resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/releases/"+v2.ID+"/promote-prod", leadTok, map[string]any{
				"reason":   "retry v2 " + action,
				"rollback": true,
			})
			var reqOut struct {
				Request store.ResourceRequest `json:"request"`
			}
			_ = json.NewDecoder(resp.Body).Decode(&reqOut)
			resp.Body.Close()
			if resp.StatusCode != http.StatusAccepted {
				t.Fatalf("submit rolled-back v2 (%s) expected 202, got %d", action, resp.StatusCode)
			}
			if action == "reject" {
				resp = doTestJSONRequest(t, ts.URL, http.MethodPost, "/api/v1/requests/"+reqOut.Request.ID+"/reject", adminTok, map[string]any{"reason": "abort"})
			} else {
				resp = doTestJSONRequest(t, ts.URL, http.MethodDelete, "/api/v1/requests/"+reqOut.Request.ID, adminTok, nil)
			}
			resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("%s rolled-back v2 request expected 200, got %d", action, resp.StatusCode)
			}
			v1Now, _ = repo.GetAppRelease(ctx, v1.ID)
			v2Now, _ = repo.GetAppRelease(ctx, v2.ID)
			if v1Now.ProdStatus != "deployed" || v2Now.ProdStatus != "rolled_back" || v2Now.ProdApprovalRequestID != "" {
				t.Fatalf("after %s on rolled-back v2: expected v1=deployed v2=rolled_back, got v1=%q v2=%q req=%q",
					action, v1Now.ProdStatus, v2Now.ProdStatus, v2Now.ProdApprovalRequestID)
			}
		}
	})
}

// TestAuditTimeFilterBlockedStatsAndMultiTeamScope validates SQLite/Memory parity
// for historical timestamp preservation, hours/since/source/denied/failed filters,
// multi-team lead audit feed & CSV export scoping under cross-team traffic, and
// 2000-row limit parity across stores.
func TestAuditTimeFilterBlockedStatsAndMultiTeamScope(t *testing.T) {
	testutil.Stores(t, func(t *testing.T, repo, reader store.Repository) {
		ctx := t.Context()
		_ = repo.CreateTeam(ctx, &store.Team{ID: "team-a", Name: "团队A"})
		_ = repo.CreateTeam(ctx, &store.Team{ID: "team-b", Name: "团队B"})
		_ = repo.CreateTeam(ctx, &store.Team{ID: "team-c", Name: "团队C"})

		passHash, _ := ext.HashPassword("Pass@2026")
		_ = repo.CreateMember(ctx, &store.Member{ID: "m-admin", Username: "admin", DisplayName: "管理员", TeamID: "team-a", Role: "admin", CanLogin: true, PasswordHash: passHash})
		_ = repo.CreateMember(ctx, &store.Member{
			ID: "m-lead", Username: "multi.lead", DisplayName: "多团队经理", TeamID: "team-a", Role: "lead", CanLogin: true, PasswordHash: passHash,
			Memberships: []store.TeamMembership{{TeamID: "team-a", Role: "lead"}, {TeamID: "team-b", Role: "lead"}},
		})

		now := time.Now().UTC()
		seed := []*store.AuditEvent{
			{TeamID: "team-a", SpaceID: "sp-a", Username: "alice", Source: "proxy", Verb: "delete", Resource: "persistentvolumeclaims", StatusCode: 403, Denied: true, CreatedAt: now.Add(-48 * time.Hour)},
			{TeamID: "team-a", SpaceID: "sp-a", Username: "alice", Source: "proxy", Verb: "create", Resource: "deployments", StatusCode: 201, Denied: false, CreatedAt: now.Add(-3 * time.Hour)},
			{TeamID: "team-a", SpaceID: "sp-a", Username: "alice", Source: "mcp", Verb: "call", Resource: "tools", Name: "request_storage", StatusCode: 403, Denied: true, CreatedAt: now.Add(-2 * time.Hour)},
			{TeamID: "team-b", SpaceID: "sp-b", Username: "bob", Source: "console", Verb: "approve", Resource: "requests", StatusCode: 200, Denied: false, CreatedAt: now.Add(-90 * time.Minute)},
			{TeamID: "team-b", SpaceID: "sp-b", Username: "bob", Source: "proxy", Verb: "patch", Resource: "deployments", StatusCode: 502, Denied: false, CreatedAt: now.Add(-30 * time.Minute)},
		}
		for _, ev := range seed {
			if err := repo.RecordAuditEvent(ctx, ev); err != nil {
				t.Fatalf("record seed audit: %v", err)
			}
		}

		// Record 25 newer events in unrelated team-c (exceeds limit=12 used by Workbench)
		for i := 0; i < 25; i++ {
			if err := repo.RecordAuditEvent(ctx, &store.AuditEvent{
				TeamID: "team-c", SpaceID: "sp-c", Username: "charlie", Source: "proxy",
				Verb: "create", Resource: "pods", StatusCode: 403, Denied: true,
				CreatedAt: now.Add(-time.Duration(25-i) * time.Second),
			}); err != nil {
				t.Fatalf("record noise audit: %v", err)
			}
		}

		srv := New(Config{Mode: "control", PublicURL: "https://kb.example.com"}, reader, k8s.NewManager(), ext.NewRegistry(ext.NewLocalAuthProvider(reader)))
		ts := httptest.NewServer(srv.Handler())
		defer ts.Close()

		adminTok := loginTestMember(t, ts.URL, "admin", "Pass@2026")
		leadTok := loginTestMember(t, ts.URL, "multi.lead", "Pass@2026")

		queryAudit := func(tok, rawQuery string) []*store.AuditEvent {
			t.Helper()
			resp := doTestJSONRequest(t, ts.URL, http.MethodGet, "/api/v1/audit?"+rawQuery, tok, nil)
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				raw, _ := io.ReadAll(resp.Body)
				t.Fatalf("GET /api/v1/audit?%s status=%d body=%s", rawQuery, resp.StatusCode, string(raw))
			}
			var out struct {
				Items []*store.AuditEvent `json:"items"`
			}
			_ = json.NewDecoder(resp.Body).Decode(&out)
			return out.Items
		}

		// Time filters (hours=24 & since) must exclude -48h event on both Memory and SQLite
		recentA := queryAudit(adminTok, "teamId=team-a&hours=24")
		if len(recentA) != 2 {
			t.Fatalf("team-a hours=24 expected 2 events (excluding -48h), got %d", len(recentA))
		}
		sinceParam := url.QueryEscape(now.Add(-2*time.Hour - 30*time.Minute).Format(time.RFC3339))
		sinceA := queryAudit(adminTok, "teamId=team-a&since="+sinceParam)
		if len(sinceA) != 1 || sinceA[0].Source != "mcp" {
			t.Fatalf("team-a since filter expected 1 mcp event, got %d", len(sinceA))
		}

		// Source & blocked/failed stats
		deniedRecentA := queryAudit(adminTok, "teamId=team-a&hours=24&onlyDenied=true")
		if len(deniedRecentA) != 1 || !deniedRecentA[0].Denied {
			t.Fatalf("team-a 24h onlyDenied expected 1, got %d", len(deniedRecentA))
		}
		aiA := queryAudit(adminTok, "teamId=team-a&hours=24&source=ai")
		if len(aiA) != 2 {
			t.Fatalf("team-a 24h source=ai expected 2 (proxy+mcp), got %d", len(aiA))
		}
		failedB := queryAudit(adminTok, "teamId=team-b&hours=24&onlyFailed=true")
		if len(failedB) != 1 || failedB[0].StatusCode != 502 {
			t.Fatalf("team-b 24h onlyFailed expected 1 (502), got %d", len(failedB))
		}

		// Multi-team lead (team-a + team-b) with limit=12 must not be pushed out by team-c traffic
		leadRecent := queryAudit(leadTok, "hours=24&limit=12")
		if len(leadRecent) != 4 {
			t.Fatalf("multi-team lead hours=24&limit=12 expected 4 events across team-a+team-b, got %d", len(leadRecent))
		}
		for _, ev := range leadRecent {
			if ev.TeamID == "team-c" {
				t.Fatalf("multi-team lead leaked team-c audit event")
			}
		}

		// Multi-team lead 24h blocked stats must include team-a's blocked mcp event
		leadBlocked := queryAudit(leadTok, "hours=24&onlyDenied=true&limit=12")
		if len(leadBlocked) != 1 || leadBlocked[0].TeamID != "team-a" {
			t.Fatalf("multi-team lead 24h onlyDenied expected 1 team-a event, got %d", len(leadBlocked))
		}

		// Multi-team lead CSV export returns header + 4 rows (team-a + team-b in 24h), zero team-c
		resp := doTestJSONRequest(t, ts.URL, http.MethodGet, "/api/v1/audit/export?hours=24", leadTok, nil)
		csvRaw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("multi-team lead CSV export status=%d", resp.StatusCode)
		}
		csvText := strings.TrimPrefix(string(csvRaw), "\xef\xbb\xbf")
		rows, err := csv.NewReader(strings.NewReader(csvText)).ReadAll()
		if err != nil {
			t.Fatalf("parse audit CSV: %v", err)
		}
		if len(rows) != 5 {
			t.Fatalf("multi-team lead CSV expected 5 rows (header+4), got %d", len(rows))
		}
	})

	// MemoryStore Limit=1200 must match SQLStore cap (2000) rather than falling back to 200
	mem := store.NewMemoryStore()
	ctx := t.Context()
	for i := 0; i < 250; i++ {
		_ = mem.RecordAuditEvent(ctx, &store.AuditEvent{TeamID: "t1", Username: "u1", Verb: "create"})
	}
	got, err := mem.ListAuditEvents(ctx, store.AuditFilter{TeamID: "t1", Limit: 1200})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 250 {
		t.Fatalf("MemoryStore ListAuditEvents(Limit: 1200) expected 250, got %d", len(got))
	}
}
