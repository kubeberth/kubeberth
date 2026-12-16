package server_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/server"
	"github.com/kubeberth/kubeberth/internal/store"
)

func TestControlModeV01Workflow(t *testing.T) {
	ctx := context.Background()
	repo := store.NewMemoryStore()
	auth := ext.NewLocalAuthProvider(repo)
	if _, _, _, err := auth.EnsureDefaults(ctx, "admin", "secret123"); err != nil {
		t.Fatalf("bootstrap defaults: %v", err)
	}

	// Register a mock cluster (with GatewayPlugin disabled by default)
	_ = repo.CreateCluster(ctx, &store.Cluster{
		ID:         "c1",
		Name:       "dev-cluster",
		Env:        "dev",
		Arch:       "amd64",
		K8sVersion: "v1.30.4",
		PoolConfig: store.DefaultClusterPoolConfig(),
		Status:     "connected",
	})

	reg := ext.NewRegistry(auth)
	srv := server.New(server.Config{Mode: "control"}, repo, k8s.NewManager(), reg)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Login returns strict camelCase JSON fields.
	loginResp, err := http.Post(ts.URL+"/api/v1/auth/login", "application/json",
		bytes.NewBufferString(`{"username":"admin","password":"secret123"}`))
	if err != nil || loginResp.StatusCode != http.StatusOK {
		t.Fatalf("login failed: %v", err)
	}
	var loginPayload map[string]any
	_ = json.NewDecoder(loginResp.Body).Decode(&loginPayload)
	loginResp.Body.Close()

	adminToken, _ := loginPayload["token"].(string)
	userObj, _ := loginPayload["user"].(map[string]any)
	if userObj["role"] != "admin" || userObj["username"] != "admin" || userObj["displayName"] == "" {
		t.Fatalf("expected camelCase user identity fields, got: %#v", userObj)
	}

	doAuthJSON := func(bearer, method, path, body string) *http.Response {
		req, _ := http.NewRequest(method, ts.URL+path, bytes.NewBufferString(body))
		req.Header.Set("Authorization", "Bearer "+bearer)
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s failed: %v", method, path, err)
		}
		return resp
	}

	// 2. Create Team with Approver Contact
	teamResp := doAuthJSON(adminToken, http.MethodPost, "/api/v1/teams", `{
		"name":"AI研发组",
		"description":"AI应用团队",
		"approverName":"张工",
		"approverContact":"飞书 @zhang",
		"quota":{"cpuLimit":"8","memoryLimit":"16Gi","maxPods":40}
	}`)
	if teamResp.StatusCode != http.StatusCreated {
		t.Fatalf("create team failed: %d", teamResp.StatusCode)
	}
	var team store.Team
	_ = json.NewDecoder(teamResp.Body).Decode(&team)
	teamResp.Body.Close()

	// 3. Create no-login developer Member (no password required!)
	memResp := doAuthJSON(adminToken, http.MethodPost, "/api/v1/members", `{"username":"zhangsan","displayName":"张三","teamId":"`+team.ID+`","role":"dev","canLogin":false}`)
	if memResp.StatusCode != http.StatusCreated {
		t.Fatalf("create no-login member failed: %d", memResp.StatusCode)
	}
	var mem store.Member
	_ = json.NewDecoder(memResp.Body).Decode(&mem)
	memResp.Body.Close()

	// 4. Verify no-login member cannot log into console
	badLogin, _ := http.Post(ts.URL+"/api/v1/auth/login", "application/json",
		bytes.NewBufferString(`{"username":"zhangsan","password":""}`))
	if badLogin.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected no-login member login rejected with 401, got %d", badLogin.StatusCode)
	}
	badLogin.Body.Close()

	// 5. Create Space (createNamespace=false for pure in-memory unit test)
	spResp := doAuthJSON(adminToken, http.MethodPost, "/api/v1/spaces", `{
		"clusterId":"c1",
		"teamId":"`+team.ID+`",
		"name":"order-app",
		"namespace":"dev-order",
		"quota":{"cpuLimit":"4","memoryLimit":"8Gi","maxPods":20},
		"createNamespace":false
	}`)
	if spResp.StatusCode != http.StatusCreated {
		t.Fatalf("create space failed: %d", spResp.StatusCode)
	}
	var sp store.Space
	_ = json.NewDecoder(spResp.Body).Decode(&sp)
	spResp.Body.Close()

	// 6. Register an extensible space-tier plugin with AI Tools
	plugResp := doAuthJSON(adminToken, http.MethodPost, "/api/v1/plugins", `{
		"name":"source-builder",
		"displayName":"源码构建",
		"type":"builder-provider",
		"displayTier":"space",
		"endpoint":"https://example.com/builder",
		"uiSlots":["space-tab"],
		"aiTools":[{"name":"trigger_build","method":"POST","path":"/plugins/builder/build","description":"Trigger image build from Git"}],
		"enabled":true
	}`)
	if plugResp.StatusCode != http.StatusCreated {
		t.Fatalf("create plugin failed: %d", plugResp.StatusCode)
	}
	plugResp.Body.Close()

	// 7. Create a developer AI token directly in store & test OpenAPI closed loop
	rawAIToken := "kbtok_ai_e2e_unit_token"
	_ = repo.CreateKubeconfigToken(ctx, &store.KubeconfigToken{
		ID:          "tok-ai-1",
		Name:        "zhangsan-ai",
		MemberID:    mem.ID,
		Username:    mem.Username,
		DisplayName: mem.DisplayName,
		TeamID:      team.ID,
		ClusterID:   "c1",
		SpaceID:     sp.ID,
		Namespace:   sp.Namespace,
		Permissions: store.PermissionsFromPreset("edit"),
		TokenHash:   ext.HashToken(rawAIToken),
		TokenPrefix: "kbtok_ai_e2e...",
	})

	// 7a. AI inspects Space -> receives Approver contact + enabled Plugin AI tools
	spInfoResp := doAuthJSON(rawAIToken, http.MethodGet, "/openapi/v1/space", "")
	if spInfoResp.StatusCode != http.StatusOK {
		t.Fatalf("openapi GET /space failed: %d", spInfoResp.StatusCode)
	}
	var spInfoBuf bytes.Buffer
	_, _ = spInfoBuf.ReadFrom(spInfoResp.Body)
	spInfoResp.Body.Close()
	if !strings.Contains(spInfoBuf.String(), "飞书 @zhang") || !strings.Contains(spInfoBuf.String(), "trigger_build") {
		t.Fatalf("expected approver contact and plugin AI tool in /openapi/v1/space, got: %s", spInfoBuf.String())
	}

	// 7b. Route request blocked cleanly when no Gateway plugin is enabled on cluster!
	blockedRoute := doAuthJSON(rawAIToken, http.MethodPost, "/openapi/v1/requests", `{
		"type":"route","protocol":"http","serviceName":"web","servicePort":80,"subdomain":"order","reason":"preview"
	}`)
	if blockedRoute.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 when no gateway plugin enabled, got %d", blockedRoute.StatusCode)
	}
	blockedRoute.Body.Close()

	// 7c. NodePort request blocked cleanly when AllowEmergencyNodePort == false!
	blockedNP := doAuthJSON(rawAIToken, http.MethodPost, "/openapi/v1/requests", `{
		"type":"nodeport","serviceName":"web","servicePort":80,"reason":"preview"
	}`)
	if blockedNP.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 when emergency nodeport disabled, got %d", blockedNP.StatusCode)
	}
	blockedNP.Body.Close()

	// 7d. AI submits Quota request -> receives pending + approver contact -> Admin approves -> AI polls ready_to_use!
	qReqResp := doAuthJSON(rawAIToken, http.MethodPost, "/openapi/v1/requests", `{
		"type":"quota","targetQuota":{"cpuLimit":"8","memoryLimit":"16Gi","maxPods":40},"reason":"load test"
	}`)
	if qReqResp.StatusCode != http.StatusCreated {
		t.Fatalf("create quota request failed: %d", qReqResp.StatusCode)
	}
	var qReqBody struct {
		Request store.ResourceRequest `json:"request"`
		Status  string                `json:"status"`
	}
	_ = json.NewDecoder(qReqResp.Body).Decode(&qReqBody)
	qReqResp.Body.Close()
	if qReqBody.Status != "pending" || qReqBody.Request.ID == "" {
		t.Fatalf("unexpected quota request response: %+v", qReqBody)
	}

	appResp := doAuthJSON(adminToken, http.MethodPost, "/api/v1/requests/"+qReqBody.Request.ID+"/approve", `{}`)
	if appResp.StatusCode != http.StatusOK {
		t.Fatalf("approve quota request failed: %d", appResp.StatusCode)
	}
	appResp.Body.Close()

	pollResp := doAuthJSON(rawAIToken, http.MethodGet, "/openapi/v1/requests/"+qReqBody.Request.ID, "")
	var pollBody map[string]any
	_ = json.NewDecoder(pollResp.Body).Decode(&pollBody)
	pollResp.Body.Close()
	if pollBody["status"] != "approved" || pollBody["nextAction"] != "ready_to_use" {
		t.Fatalf("expected approved/ready_to_use, got: %#v", pollBody)
	}

	// 8. Freeze Space -> AI OpenAPI request immediately rejected with 403 Production Lock
	frzResp := doAuthJSON(adminToken, http.MethodPost, "/api/v1/spaces/"+sp.ID+"/freeze", `{"frozen":true}`)
	if frzResp.StatusCode != http.StatusOK {
		t.Fatalf("freeze space failed: %d", frzResp.StatusCode)
	}
	frzResp.Body.Close()

	frzReqResp := doAuthJSON(rawAIToken, http.MethodPost, "/openapi/v1/requests", `{"type":"quota","targetQuota":{"maxPods":50},"reason":"test"}`)
	if frzReqResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 on frozen space request, got %d", frzReqResp.StatusCode)
	}
	frzReqResp.Body.Close()

	// 9. Container Registry CRUD
	regResp := doAuthJSON(adminToken, http.MethodPost, "/api/v1/registries", `{"name":"Harbor","provider":"harbor","url":"harbor.internal","namespacePrefix":"ai"}`)
	if regResp.StatusCode != http.StatusCreated {
		t.Fatalf("create registry failed: %d", regResp.StatusCode)
	}
	regResp.Body.Close()

	// 10. MCP discovery endpoint responds cleanly with v0.2 Space + Diagnostics + Secret Vault tools
	mcpResp, err := http.Get(ts.URL + "/mcp")
	if err != nil || mcpResp.StatusCode != http.StatusOK {
		t.Fatalf("mcp GET failed: %v", err)
	}
	var buf bytes.Buffer
	_, _ = buf.ReadFrom(mcpResp.Body)
	mcpResp.Body.Close()
	if !strings.Contains(buf.String(), "diagnose_space") || !strings.Contains(buf.String(), "list_vault_secrets") {
		t.Fatalf("expected MCP v0.2 tools metadata, got: %s", buf.String())
	}
}
