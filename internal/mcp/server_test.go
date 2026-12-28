package mcp

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/store"
)

func TestBuildBridge(t *testing.T) {
	repo := store.NewMemoryStore()
	if err := repo.CreateCluster(t.Context(), &store.Cluster{ID: "dev"}); err != nil {
		t.Fatal(err)
	}
	if err := repo.CreateSpace(t.Context(), &store.Space{ID: "app", ClusterID: "dev"}); err != nil {
		t.Fatal(err)
	}
	var calls int
	bridge := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		var payload map[string]string
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Fatal(err)
		}
		if r.URL.Path != "/builds" || r.Method != http.MethodPost || payload["appName"] != "orders" || payload["dockerfilePath"] != "ops/Dockerfile" {
			t.Errorf("unexpected request: %s %s %v", r.Method, r.URL.Path, payload)
		}
	})
	h := NewHandler(repo, nil, nil, bridge)
	tok := &store.KubeconfigToken{ClusterID: "dev", SpaceID: "app", Permissions: store.PermissionsFromPreset("deploy")}
	r := httptest.NewRequest(http.MethodPost, "/mcp", nil)
	for _, args := range []map[string]any{
		{"imageName": "orders", "dockerfile": "ops/Dockerfile"},
		{"appName": "orders", "dockerfilePath": "ops/Dockerfile", "imageName": "old", "dockerfile": "old"},
	} {
		args["gitUrl"] = "https://example.org/orders.git"
		if _, err := h.executeTool(r, tok, "", "start_source_build", args); err != nil {
			t.Fatal(err)
		}
	}
	tok.Permissions = store.PermissionsFromPreset("readonly")
	if _, err := h.executeTool(r, tok, "", "request_storage", nil); err == nil {
		t.Fatal("expected read-only request to be refused")
	}
	if calls != 2 {
		t.Fatalf("got %d forwarded requests, want 2", calls)
	}
}

func TestRequestRouteIntentAndSchema(t *testing.T) {
	ctx := t.Context()
	repo := store.NewMemoryStore()
	if err := repo.CreateCluster(ctx, &store.Cluster{ID: "dev"}); err != nil {
		t.Fatal(err)
	}
	if err := repo.CreateSpace(ctx, &store.Space{ID: "app", ClusterID: "dev", TeamID: "t1"}); err != nil {
		t.Fatal(err)
	}
	if err := repo.CreateMember(ctx, &store.Member{ID: "m1", Username: "dev", TeamID: "t1"}); err != nil {
		t.Fatal(err)
	}
	rawToken := "kbtok_mcp_route_test"
	tok := &store.KubeconfigToken{
		ID:          "tok-mcp",
		MemberID:    "m1",
		Username:    "dev",
		TeamID:      "t1",
		ClusterID:   "dev",
		SpaceID:     "app",
		Permissions: store.PermissionsFromPreset("deploy"),
		TokenHash:   ext.HashToken(rawToken),
	}
	if err := repo.CreateKubeconfigToken(ctx, tok); err != nil {
		t.Fatal(err)
	}

	var forwarded int
	bridge := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwarded++
		var payload map[string]any
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Fatal(err)
		}
		if r.URL.Path != "/requests" || payload["type"] != "route" || payload["protocol"] != "http" || payload["serviceName"] != "web" {
			t.Errorf("unexpected forwarded payload: %s %v", r.URL.Path, payload)
		}
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"status":"pending"}`))
	})
	h := NewHandler(repo, nil, nil, bridge)

	// 1. tools/list schema for request_route forbids additionalProperties.
	listReq := httptest.NewRequest(http.MethodPost, "/mcp", bytes.NewBufferString(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
	listReq.Header.Set("Authorization", "Bearer "+rawToken)
	listRec := httptest.NewRecorder()
	h.ServeHTTP(listRec, listReq)
	if listRec.Code != http.StatusOK {
		t.Fatalf("tools/list failed: %d %s", listRec.Code, listRec.Body.String())
	}
	var rpcResp struct {
		Result struct {
			Tools []struct {
				Name        string         `json:"name"`
				InputSchema map[string]any `json:"inputSchema"`
			} `json:"tools"`
		} `json:"result"`
	}
	if err := json.Unmarshal(listRec.Body.Bytes(), &rpcResp); err != nil {
		t.Fatal(err)
	}
	var found bool
	for _, tool := range rpcResp.Result.Tools {
		if tool.Name == "request_route" {
			found = true
			if ap, ok := tool.InputSchema["additionalProperties"].(bool); !ok || ap {
				t.Fatalf("expected additionalProperties=false on request_route, got %+v", tool.InputSchema)
			}
		}
	}
	if !found {
		t.Fatal("request_route tool not found in tools/list")
	}

	// 2. Reject gateway/ingress selection arguments and protocol=ingress.
	r := httptest.NewRequest(http.MethodPost, "/mcp", nil)
	for _, badArgs := range []map[string]any{
		{"protocol": "http", "serviceName": "web", "servicePort": 80, "subdomain": "web", "reason": "x", "gatewayName": "envoy"},
		{"protocol": "http", "serviceName": "web", "servicePort": 80, "subdomain": "web", "reason": "x", "ingressClassName": "nginx"},
		{"protocol": "http", "serviceName": "web", "servicePort": 80, "subdomain": "web", "reason": "x", "gatewayPlugin": "traefik"},
		{"protocol": "ingress", "serviceName": "web", "servicePort": 80, "subdomain": "web", "reason": "x"},
	} {
		if _, err := h.executeTool(r, tok, rawToken, "request_route", badArgs); err == nil {
			t.Fatalf("expected error for forbidden args %v", badArgs)
		}
	}
	if forwarded != 0 {
		t.Fatalf("expected 0 forwarded calls for rejected args, got %d", forwarded)
	}

	// 3. Valid access intent forwards cleanly.
	out, err := h.executeTool(r, tok, rawToken, "request_route", map[string]any{
		"protocol":    "http",
		"serviceName": "web",
		"servicePort": 80,
		"subdomain":   "web",
		"reason":      "expose web app",
	})
	if err != nil {
		t.Fatalf("expected valid route intent to succeed, got %v", err)
	}
	if forwarded != 1 || !strings.Contains(out, "pending") {
		t.Fatalf("unexpected forwarded=%d out=%s", forwarded, out)
	}
}
