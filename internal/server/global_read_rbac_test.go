package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
	"k8s.io/client-go/rest"
)

func TestGlobalManagementEndpointsRBACAndMinimization(t *testing.T) {
	ctx := context.Background()
	st := store.NewMemoryStore()

	fakeK8s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		p := r.URL.Path
		switch {
		case p == "/api/v1/namespaces" && r.Method == http.MethodGet:
			_ = json.NewEncoder(w).Encode(map[string]any{
				"apiVersion": "v1",
				"kind":       "NamespaceList",
				"items": []map[string]any{
					{"metadata": map[string]any{"name": "kube-system"}},
					{"metadata": map[string]any{"name": "team-a-orders"}},
					{"metadata": map[string]any{"name": "team-b-billing"}},
				},
			})
		case p == "/apis/storage.k8s.io/v1/storageclasses" && r.Method == http.MethodGet:
			_ = json.NewEncoder(w).Encode(map[string]any{
				"apiVersion": "storage.k8s.io/v1",
				"kind":       "StorageClassList",
				"items":      []map[string]any{},
			})
		case p == "/api/v1/persistentvolumes" && r.Method == http.MethodGet:
			_ = json.NewEncoder(w).Encode(map[string]any{
				"apiVersion": "v1",
				"kind":       "PersistentVolumeList",
				"items":      []map[string]any{},
			})
		case strings.HasSuffix(p, "/persistentvolumeclaims") && r.Method == http.MethodGet:
			_ = json.NewEncoder(w).Encode(map[string]any{
				"apiVersion": "v1",
				"kind":       "PersistentVolumeClaimList",
				"items":      []map[string]any{},
			})
		case strings.HasSuffix(p, "/secrets") && r.Method == http.MethodGet:
			_ = json.NewEncoder(w).Encode(map[string]any{
				"apiVersion": "v1",
				"kind":       "SecretList",
				"items":      []map[string]any{},
			})
		default:
			_ = json.NewEncoder(w).Encode(map[string]any{"apiVersion": "v1", "kind": "List", "items": []map[string]any{}})
		}
	}))
	defer fakeK8s.Close()

	if err := st.CreateTeam(ctx, &store.Team{ID: "team-a", Name: "Team A"}); err != nil {
		t.Fatal(err)
	}
	if err := st.CreateTeam(ctx, &store.Team{ID: "team-b", Name: "Team B"}); err != nil {
		t.Fatal(err)
	}
	if err := st.CreateCluster(ctx, &store.Cluster{
		ID:                  "c1",
		Name:                "dev-cluster",
		Env:                 "dev",
		Description:         "dev",
		APIServerURL:        "https://10.0.0.10:6443",
		K8sVersion:          "v1.31.0",
		Arch:                "amd64",
		DefaultStorageClass: "standard",
		DefaultIngressClass: "nginx",
		HasMetricsServer:    true,
		Status:              "connected",
		LastError:           "internal-diag-detail",
		PoolConfig: store.ClusterPoolConfig{
			GatewayPlugin:          "envoy-gateway",
			GatewayClassName:       "eg",
			GatewayName:            "kubeberth-gateway",
			GatewayNamespace:       "kubeberth-system",
			GatewayHTTPPort:        80,
			AllowEmergencyNodePort: false,
			NodePortStart:          30100,
			NodePortEnd:            30500,
			BaseDomain:             "dev.local",
			PublicHost:             "203.0.113.10",
			RouteProvider:          "envoy-gateway",
			DefaultContainerCPU:    "500m",
			DefaultContainerMemory: "512Mi",
			ApprovalPolicy:         store.DefaultApprovalPolicy(),
		},
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.CreateRegistry(ctx, &store.RegistryConfig{
		ID:              "reg-1",
		Name:            "private-harbor",
		Provider:        "harbor",
		URL:             "harbor.internal.example",
		NamespacePrefix: "team-a",
		Username:        "robot-deployer",
		Password:        "super-secret-reg-pass",
		HasAuth:         true,
		Insecure:        true,
		IsDefault:       true,
		Description:     "Internal Harbor",
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.CreatePlugin(ctx, &store.Plugin{
		ID:          "pl-1",
		Name:        "internal-ext",
		DisplayName: "Internal Ext",
		Type:        "ui-page",
		DisplayTier: "global",
		Description: "Internal extension",
		Endpoint:    "https://internal-plugin.svc.cluster.local:8443/api",
		SecretToken: "super-secret-plugin-token",
		HasSecret:   true,
		Enabled:     true,
		Config:      map[string]string{"apiKey": "secret-config-val"},
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.CreateSpace(ctx, &store.Space{
		ID:        "sp-1",
		ClusterID: "c1",
		TeamID:    "team-a",
		Name:      "orders",
		Namespace: "team-a-orders",
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.CreateSpace(ctx, &store.Space{
		ID:        "sp-b",
		ClusterID: "c1",
		TeamID:    "team-b",
		Name:      "billing",
		Namespace: "team-b-billing",
	}); err != nil {
		t.Fatal(err)
	}

	makeUser := func(id, username, role string, memberships []store.TeamMembership) string {
		m := &store.Member{
			ID:          id,
			Username:    username,
			DisplayName: username,
			TeamID:      "team-a",
			Role:        role,
			Memberships: memberships,
			CanLogin:    true,
		}
		m.NormalizeMemberships()
		if err := st.CreateMember(ctx, m); err != nil {
			t.Fatal(err)
		}
		tok := "sess_" + username
		if err := st.CreateSession(ctx, ext.HashToken(tok), id, time.Now().Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
		return tok
	}

	adminTok := makeUser("u-admin", "admin", "admin", []store.TeamMembership{{TeamID: "team-a", Role: "lead"}})
	leadTok := makeUser("u-lead", "lead", "lead", []store.TeamMembership{{TeamID: "team-a", Role: "lead"}})
	devTok := makeUser("u-dev", "dev", "dev", []store.TeamMembership{{TeamID: "team-a", Role: "dev"}})
	qaTok := makeUser("u-qa", "qa", "qa", []store.TeamMembership{{TeamID: "team-a", Role: "qa"}})
	pmTok := makeUser("u-pm", "pm", "pm", []store.TeamMembership{{TeamID: "team-a", Role: "pm"}})

	rawKubeTok := "kbtok_dev_openapi"
	if err := st.CreateKubeconfigToken(ctx, &store.KubeconfigToken{
		ID:          "tok-dev-1",
		Name:        "dev-ai",
		MemberID:    "u-dev",
		Username:    "dev",
		DisplayName: "dev",
		TeamID:      "team-a",
		ClusterID:   "c1",
		SpaceID:     "sp-1",
		Namespace:   "team-a-orders",
		Permissions: store.PermissionsFromPreset("deploy"),
		TokenHash:   ext.HashToken(rawKubeTok),
		TokenPrefix: "kbtok_dev...",
	}); err != nil {
		t.Fatal(err)
	}

	k8sMgr := k8s.NewManager()
	if err := k8sMgr.RegisterRestConfig("c1", &rest.Config{Host: fakeK8s.URL}); err != nil {
		t.Fatal(err)
	}

	srv := New(
		Config{Mode: "control", PublicURL: "http://kb.example.com"},
		st,
		k8sMgr,
		ext.NewRegistry(ext.NewLocalAuthProvider(st)),
	)
	handler := srv.Handler()

	doReq := func(method, path, token, body string) *httptest.ResponseRecorder {
		var r *http.Request
		if body != "" {
			r = httptest.NewRequest(method, path, strings.NewReader(body))
			r.Header.Set("Content-Type", "application/json")
		} else {
			r = httptest.NewRequest(method, path, nil)
		}
		if token != "" {
			r.Header.Set("Authorization", "Bearer "+token)
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, r)
		return rec
	}

	// 1. Ordinary members (dev, qa, pm) are denied 403 on all global management read/write endpoints.
	deniedRoutes := []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/api/v1/clusters", ""},
		{http.MethodGet, "/api/v1/registries", ""},
		{http.MethodPost, "/api/v1/registries", `{"name":"evil","url":"evil.local"}`},
		{http.MethodDelete, "/api/v1/registries/reg-1", ""},
		{http.MethodGet, "/api/v1/plugins", ""},
		{http.MethodGet, "/api/v1/clusters/c1/gateways", ""},
		{http.MethodPost, "/api/v1/clusters/c1/gateways/bootstrap", `{"gatewayPlugin":"traefik"}`},
		{http.MethodGet, "/api/v1/clusters/c1/pools/storage", ""},
		{http.MethodGet, "/api/v1/clusters/c1/pools/ports", ""},
		{http.MethodGet, "/api/v1/clusters/c1/pools/routes", ""},
		{http.MethodGet, "/api/v1/clusters/c1/namespaces", ""},
		{http.MethodPost, "/api/v1/clusters/c1/refresh", ""},
	}
	for _, member := range []struct {
		role  string
		token string
	}{
		{"dev", devTok},
		{"qa", qaTok},
		{"pm", pmTok},
	} {
		for _, rt := range deniedRoutes {
			rec := doReq(rt.method, rt.path, member.token, rt.body)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("role %s %s %s: expected 403, got %d: %s", member.role, rt.method, rt.path, rec.Code, rec.Body.String())
			}
		}
	}

	// 2. Ordinary member Portal and authorized OpenAPI remain accessible.
	if rec := doReq(http.MethodGet, "/api/v1/portal/me", devTok, ""); rec.Code != http.StatusOK {
		t.Fatalf("dev GET /api/v1/portal/me: expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	if rec := doReq(http.MethodGet, "/openapi/v1/space", rawKubeTok, ""); rec.Code != http.StatusOK {
		t.Fatalf("dev GET /openapi/v1/space: expected 200, got %d: %s", rec.Code, rec.Body.String())
	}

	// 3. Team lead receives minimized global summaries for loadGlobal(), strictly scoped spaces,
	// and 403 on all global cluster/namespace/storage/gateway/registry mutation endpoints.
	if rec := doReq(http.MethodGet, "/api/v1/clusters", leadTok, ""); rec.Code != http.StatusOK {
		t.Fatalf("lead GET /api/v1/clusters: expected 200, got %d: %s", rec.Code, rec.Body.String())
	} else {
		body := rec.Body.String()
		for _, forbidden := range []string{"apiServerUrl", "10.0.0.10", "lastError", "internal-diag-detail", "defaultIngressClass", "publicHost", "203.0.113.10", "approvalPolicy", "nodePortStart"} {
			if strings.Contains(body, forbidden) {
				t.Fatalf("lead GET /api/v1/clusters leaked %q: %s", forbidden, body)
			}
		}
		if !strings.Contains(body, "dev-cluster") || !strings.Contains(body, "dev.local") {
			t.Fatalf("lead GET /api/v1/clusters missing expected summary fields: %s", body)
		}
	}

	if rec := doReq(http.MethodGet, "/api/v1/registries", leadTok, ""); rec.Code != http.StatusOK {
		t.Fatalf("lead GET /api/v1/registries: expected 200, got %d: %s", rec.Code, rec.Body.String())
	} else {
		body := rec.Body.String()
		for _, forbidden := range []string{"robot-deployer", "super-secret-reg-pass", "hasAuth", "insecure"} {
			if strings.Contains(body, forbidden) {
				t.Fatalf("lead GET /api/v1/registries leaked %q: %s", forbidden, body)
			}
		}
		if !strings.Contains(body, "private-harbor") {
			t.Fatalf("lead GET /api/v1/registries missing expected registry name: %s", body)
		}
	}

	if rec := doReq(http.MethodGet, "/api/v1/plugins", leadTok, ""); rec.Code != http.StatusOK {
		t.Fatalf("lead GET /api/v1/plugins: expected 200, got %d: %s", rec.Code, rec.Body.String())
	} else {
		body := rec.Body.String()
		for _, forbidden := range []string{"endpoint", "internal-plugin.svc.cluster.local", "super-secret-plugin-token", "secret-config-val", "hasSecret"} {
			if strings.Contains(body, forbidden) {
				t.Fatalf("lead GET /api/v1/plugins leaked %q: %s", forbidden, body)
			}
		}
		if !strings.Contains(body, "internal-ext") {
			t.Fatalf("lead GET /api/v1/plugins missing expected plugin name: %s", body)
		}
	}

	for _, rt := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/api/v1/clusters/c1/namespaces", ""},
		{http.MethodGet, "/api/v1/clusters/c1/pools/storage", ""},
		{http.MethodGet, "/api/v1/clusters/c1/gateways", ""},
		{http.MethodGet, "/api/v1/clusters/c1/pools/ports", ""},
		{http.MethodGet, "/api/v1/clusters/c1/pools/routes", ""},
		{http.MethodPost, "/api/v1/clusters/c1/refresh", ""},
		{http.MethodPost, "/api/v1/clusters/c1/gateways/bootstrap", `{"gatewayPlugin":"traefik"}`},
		{http.MethodPost, "/api/v1/registries", `{"name":"evil","url":"evil.local"}`},
		{http.MethodDelete, "/api/v1/registries/reg-1", ""},
	} {
		rec := doReq(rt.method, rt.path, leadTok, rt.body)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("lead %s %s: expected 403, got %d: %s", rt.method, rt.path, rec.Code, rec.Body.String())
		}
	}

	// Team lead cross-team space isolation.
	if rec := doReq(http.MethodGet, "/api/v1/spaces", leadTok, ""); rec.Code != http.StatusOK {
		t.Fatalf("lead GET /api/v1/spaces: expected 200, got %d: %s", rec.Code, rec.Body.String())
	} else {
		body := rec.Body.String()
		if !strings.Contains(body, "team-a-orders") || strings.Contains(body, "team-b-billing") {
			t.Fatalf("lead GET /api/v1/spaces violated team isolation: %s", body)
		}
	}
	if rec := doReq(http.MethodGet, "/api/v1/spaces/sp-b/topology", leadTok, ""); rec.Code != http.StatusForbidden {
		t.Fatalf("lead cross-team GET /api/v1/spaces/sp-b/topology: expected 403, got %d: %s", rec.Code, rec.Body.String())
	}
	if rec := doReq(http.MethodGet, "/api/v1/spaces/sp-1/secrets", leadTok, ""); rec.Code != http.StatusOK {
		t.Fatalf("lead own-team GET /api/v1/spaces/sp-1/secrets: expected 200, got %d: %s", rec.Code, rec.Body.String())
	}

	// 4. Global admin continues to receive full management data across all teams.
	for _, check := range []struct {
		path string
		want string
	}{
		{"/api/v1/clusters", "apiServerUrl"},
		{"/api/v1/registries", "robot-deployer"},
		{"/api/v1/plugins", "internal-plugin.svc.cluster.local"},
		{"/api/v1/clusters/c1/namespaces", "team-b-billing"},
		{"/api/v1/clusters/c1/pools/storage", "storageClasses"},
		{"/api/v1/spaces", "team-b-billing"},
	} {
		rec := doReq(http.MethodGet, check.path, adminTok, "")
		if rec.Code != http.StatusOK {
			t.Fatalf("admin GET %s: expected 200, got %d: %s", check.path, rec.Code, rec.Body.String())
		}
		var parsed map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &parsed); err != nil {
			t.Fatalf("admin GET %s invalid json: %v", check.path, err)
		}
		if !strings.Contains(rec.Body.String(), check.want) {
			t.Fatalf("admin GET %s missing expected field %q: %s", check.path, check.want, rec.Body.String())
		}
	}
}
