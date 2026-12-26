package server

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"strings"
	"testing"

	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
)

func TestTeamAIKitRBACSecretGuardsAndAccessPack(t *testing.T) {
	st := store.NewMemoryStore()
	k8sMgr := k8s.NewManager()
	reg := ext.NewRegistry(ext.NewLocalAuthProvider(st))
	srv := New(Config{Mode: "control", PublicURL: "https://kb.example.com"}, st, k8sMgr, reg)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	ctx := context.Background()
	// Create two teams, admin, lead of teamA (also dev of teamB), dev of teamA
	_ = st.CreateTeam(ctx, &store.Team{ID: "default", Name: "Default Team"})
	_ = st.CreateTeam(ctx, &store.Team{ID: "team-a", Name: "电商核心组"})
	_ = st.CreateTeam(ctx, &store.Team{ID: "team-b", Name: "支付清算组"})

	adminHash, _ := ext.HashPassword("Pass@1234")
	_ = st.CreateMember(ctx, &store.Member{ID: "m-admin", Username: "admin", DisplayName: "平台管理员", TeamID: "default", Role: "admin", CanLogin: true, PasswordHash: adminHash})
	_ = st.CreateMember(ctx, &store.Member{
		ID: "m-lead", Username: "lead.a", DisplayName: "王经理", TeamID: "team-a", Role: "lead", CanLogin: true, PasswordHash: adminHash,
		Memberships: []store.TeamMembership{{TeamID: "team-a", Role: "lead"}, {TeamID: "team-b", Role: "dev"}},
	})
	_ = st.CreateMember(ctx, &store.Member{
		ID: "m-dev", Username: "dev.a", DisplayName: "林研发", TeamID: "team-a", Role: "dev", CanLogin: true, PasswordHash: adminHash,
		Memberships: []store.TeamMembership{{TeamID: "team-a", Role: "dev"}},
	})

	login := func(user string) string {
		body, _ := json.Marshal(map[string]string{"username": user, "password": "Pass@1234"})
		resp, err := http.Post(ts.URL+"/api/v1/auth/login", "application/json", bytes.NewReader(body))
		if err != nil || resp.StatusCode != 200 {
			t.Fatalf("login %s failed: err=%v status=%v", user, err, resp)
		}
		defer resp.Body.Close()
		var out struct {
			Token string `json:"token"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return out.Token
	}

	reqJSON := func(method, path, tok string, payload any) *http.Response {
		var r io.Reader
		if payload != nil {
			b, _ := json.Marshal(payload)
			r = bytes.NewReader(b)
		}
		req, _ := http.NewRequest(method, ts.URL+path, r)
		req.Header.Set("Authorization", "Bearer "+tok)
		if payload != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s err: %v", method, path, err)
		}
		return resp
	}

	adminTok := login("admin")
	leadTok := login("lead.a")
	devTok := login("dev.a")

	// 1. Built-in 6 skills are auto-seeded and visible to admin and lead
	resp := reqJSON("GET", "/api/v1/ai-kit/skills", leadTok, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("expected 200 listing skills, got %d", resp.StatusCode)
	}
	var skillsRes struct {
		Items []store.AISkill `json:"items"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&skillsRes)
	resp.Body.Close()
	if len(skillsRes.Items) < 6 {
		t.Fatalf("expected >= 6 builtin skills, got %d", len(skillsRes.Items))
	}

	// 2. Built-in skills cannot be deleted even by admin
	resp = reqJSON("DELETE", "/api/v1/ai-kit/skills/builtin-dockerfile-production-ready", adminTok, nil)
	resp.Body.Close()
	if resp.StatusCode != 403 {
		t.Fatalf("expected 403 deleting builtin skill, got %d", resp.StatusCode)
	}

	// 3. Team lead cannot create enterprise global skill or another team's skill (where lead is only dev)
	resp = reqJSON("POST", "/api/v1/ai-kit/skills", leadTok, map[string]any{
		"slug": "global-attempt", "name": "Global", "scope": "global", "content": "# test",
	})
	resp.Body.Close()
	if resp.StatusCode != 403 {
		t.Fatalf("expected 403 for lead creating global skill, got %d", resp.StatusCode)
	}
	resp = reqJSON("POST", "/api/v1/ai-kit/skills", leadTok, map[string]any{
		"slug": "team-b-attempt", "name": "B", "scope": "team", "teamId": "team-b", "content": "# test",
	})
	resp.Body.Close()
	if resp.StatusCode != 403 {
		t.Fatalf("expected 403 for lead creating skill in dev-only team-b, got %d", resp.StatusCode)
	}

	// 4. Team lead CAN create team-a skill
	resp = reqJSON("POST", "/api/v1/ai-kit/skills", leadTok, map[string]any{
		"slug":        "shop-go-conventions",
		"name":        "电商 Go 服务约定",
		"description": "电商组 Go 微服务错误码与幂等键规范",
		"category":    "backend",
		"scope":       "team",
		"teamId":      "team-a",
		"content":     "# 电商 Go 服务约定\n\n所有下单接口必须校验 `X-Idempotency-Key`。\n",
	})
	if resp.StatusCode != 201 {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("expected 201 creating team-a skill, got %d: %s", resp.StatusCode, string(b))
	}
	var teamSkill store.AISkill
	_ = json.NewDecoder(resp.Body).Decode(&teamSkill)
	resp.Body.Close()

	// 5. MCP registration rejects plaintext credentials & accepts placeholder env templates
	resp = reqJSON("POST", "/api/v1/ai-kit/mcps", leadTok, map[string]any{
		"slug":            "bad-mcp",
		"name":            "Bad MCP",
		"scope":           "team",
		"teamId":          "team-a",
		"transport":       "http",
		"url":             "https://mcp.internal.example/logs",
		"authMode":        "env_headers",
		"headersTemplate": map[string]string{"Authorization": "Bearer sk-real-leaked-secret-123456"},
	})
	resp.Body.Close()
	if resp.StatusCode != 400 {
		t.Fatalf("expected 400 rejecting plaintext token in MCP headersTemplate, got %d", resp.StatusCode)
	}

	resp = reqJSON("POST", "/api/v1/ai-kit/mcps", leadTok, map[string]any{
		"slug":        "loki-logs",
		"name":        "Loki 只读日志 MCP",
		"description": "按 TraceID 查询开发/测试空间日志",
		"scope":       "team",
		"teamId":      "team-a",
		"transport":   "http",
		"url":         "https://mcp.shop.example.com/loki",
		"authMode":    "env_bearer",
		"envKeys":     []store.EnvKeySpec{{Name: "LOKI_MCP_TOKEN", Description: "在内部日志平台申请只读 Token", Required: true}},
	})
	if resp.StatusCode != 201 {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("expected 201 creating valid MCP, got %d: %s", resp.StatusCode, string(b))
	}
	var teamMCP store.AIMCPServer
	_ = json.NewDecoder(resp.Body).Decode(&teamMCP)
	resp.Body.Close()

	// 6. SSRF check rejects localhost / private IPs / non-https
	for _, badURL := range []string{
		"http://example.com/SKILL.md",
		"https://127.0.0.1/SKILL.md",
		"https://169.254.169.254/latest/meta-data",
		"https://10.0.0.5/SKILL.md",
		"https://localhost/SKILL.md",
	} {
		resp = reqJSON("POST", "/api/v1/ai-kit/skills/import", adminTok, map[string]string{"url": badURL})
		resp.Body.Close()
		if resp.StatusCode != 400 {
			t.Fatalf("expected 400 SSRF block for %s, got %d", badURL, resp.StatusCode)
		}
	}

	// 7. Lead binds skills + MCP + custom instructions for team-a, blocked on team-b
	resp = reqJSON("PUT", "/api/v1/teams/team-b/ai-kit", leadTok, map[string]any{
		"skillIds": []string{"builtin-dockerfile-production-ready"},
	})
	resp.Body.Close()
	if resp.StatusCode != 403 {
		t.Fatalf("expected 403 saving team-b kit as dev-only member, got %d", resp.StatusCode)
	}

	resp = reqJSON("PUT", "/api/v1/teams/team-a/ai-kit", leadTok, map[string]any{
		"skillIds":           []string{"builtin-dockerfile-production-ready", teamSkill.ID},
		"mcpIds":             []string{teamMCP.ID},
		"includeBuiltinMcp":  true,
		"customInstructions": "所有 Go 服务必须提供 /healthz 并设置优雅退出。",
	})
	if resp.StatusCode != 200 {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("expected 200 saving team-a AI kit, got %d: %s", resp.StatusCode, string(b))
	}
	var savedKit map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&savedKit)
	resp.Body.Close()
	if !strings.Contains(savedKit["mcpTemplateJson"].(string), `"loki-logs"`) || !strings.Contains(savedKit["mcpTemplateJson"].(string), `${LOKI_MCP_TOKEN}`) {
		t.Fatalf("expected mcpTemplateJson to include loki-logs with env placeholder: %v", savedKit["mcpTemplateJson"])
	}

	// 8. Portal dev can read team-a AI kit and download credential-free sync ZIP, cannot access team-b
	resp = reqJSON("GET", "/api/v1/portal/ai-kit", devTok, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("expected 200 on portal/ai-kit for dev, got %d", resp.StatusCode)
	}
	resp.Body.Close()

	resp = reqJSON("GET", "/api/v1/portal/teams/team-b/ai-kit.zip", devTok, nil)
	resp.Body.Close()
	if resp.StatusCode != 403 {
		t.Fatalf("expected 403 for dev downloading unrelated team-b sync zip, got %d", resp.StatusCode)
	}

	resp = reqJSON("GET", "/api/v1/portal/teams/team-a/ai-kit.zip", devTok, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("expected 200 downloading team-a sync zip, got %d", resp.StatusCode)
	}
	syncBytes, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	zr, err := zip.NewReader(bytes.NewReader(syncBytes), int64(len(syncBytes)))
	if err != nil {
		t.Fatalf("invalid sync zip: %v", err)
	}
	foundFiles := map[string]string{}
	for _, f := range zr.File {
		rc, _ := f.Open()
		b, _ := io.ReadAll(rc)
		rc.Close()
		foundFiles[f.Name] = string(b)
	}
	for _, want := range []string{
		"manifest.json",
		"install-ai-env.sh",
		"mcp/mcp.template.json",
		"skills/dockerfile-production-ready/SKILL.md",
		"skills/shop-go-conventions/SKILL.md",
	} {
		if _, ok := foundFiles[want]; !ok {
			t.Fatalf("missing %s in sync zip", want)
		}
	}
	if _, hasKC := foundFiles["kubeconfig.yaml"]; hasKC {
		t.Fatal("credential-free sync zip must not contain kubeconfig.yaml")
	}

	// 9. Validate generated install-ai-env.sh passes bash -n syntax check!
	bashCmd := exec.Command("bash", "-n")
	bashCmd.Stdin = strings.NewReader(foundFiles["install-ai-env.sh"])
	if out, err := bashCmd.CombinedOutput(); err != nil {
		t.Fatalf("install-ai-env.sh failed bash -n: %v\n%s", err, string(out))
	}

	// 10. OpenAPI /openapi/v1/ai-kit works with Space Bearer Token & never leaks token into sync ZIP
	_ = st.CreateCluster(ctx, &store.Cluster{ID: "cl-1", Name: "dev", Env: "dev", PoolConfig: store.DefaultClusterPoolConfig()})
	_ = st.CreateSpace(ctx, &store.Space{ID: "sp-1", ClusterID: "cl-1", TeamID: "team-a", TeamName: "电商核心组", Name: "shop-dev", Namespace: "kb-shop-dev", Environment: "dev"})
	rawBearer := "kbtok_" + ext.RandomHex(20)
	_ = st.CreateKubeconfigToken(ctx, &store.KubeconfigToken{
		ID: "tok-1", Name: "dev-tok", MemberID: "m-dev", Username: "dev.a", DisplayName: "林研发",
		TeamID: "team-a", ClusterID: "cl-1", SpaceID: "sp-1", Namespace: "kb-shop-dev",
		Permissions: store.PermissionsFromPreset("deploy"),
		TokenHash:   ext.HashToken(rawBearer), TokenPrefix: rawBearer[:14] + "...",
	})
	resp = reqJSON("GET", "/openapi/v1/ai-kit", rawBearer, nil)
	if resp.StatusCode != 200 {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("expected 200 on /openapi/v1/ai-kit, got %d: %s", resp.StatusCode, string(b))
	}
	var oaKit struct {
		KitHash     string `json:"kitHash"`
		SyncPackB64 string `json:"syncPackB64"`
		Summary     struct {
			SkillCount int `json:"skillCount"`
			MCPCount   int `json:"mcpCount"`
		} `json:"summary"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&oaKit)
	resp.Body.Close()
	if oaKit.KitHash == "" || oaKit.Summary.SkillCount != 2 || oaKit.Summary.MCPCount != 2 {
		t.Fatalf("unexpected /openapi/v1/ai-kit summary: %+v", oaKit)
	}
	decodedSync, err := base64.StdEncoding.DecodeString(oaKit.SyncPackB64)
	if err != nil {
		t.Fatalf("invalid base64 syncPackB64: %v", err)
	}
	if bytes.Contains(decodedSync, []byte(rawBearer)) {
		t.Fatal("sync archive leaked bearer token")
	}
}
