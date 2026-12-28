package openapi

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

func TestCreateRequestRejectsIngressAndGatewaySelection(t *testing.T) {
	ctx := context.Background()
	repo := store.NewMemoryStore()
	_ = repo.CreateCluster(ctx, &store.Cluster{
		ID:   "c1",
		Name: "dev",
		Env:  "dev",
		PoolConfig: store.ClusterPoolConfig{
			NodePortStart: 30000,
			NodePortEnd:   32767,
			GatewayPlugin: "envoy-gateway",
			BaseDomain:    "dev.local",
		},
	})
	_ = repo.CreateSpace(ctx, &store.Space{
		ID:        "sp1",
		ClusterID: "c1",
		TeamID:    "t1",
		Name:      "demo",
		Namespace: "dev-demo",
	})
	_ = repo.CreateTeam(ctx, &store.Team{ID: "t1", Name: "Core"})
	_ = repo.CreateMember(ctx, &store.Member{ID: "m1", Username: "dev", TeamID: "t1"})
	rawToken := "kbtok_openapi_route_test"
	_ = repo.CreateKubeconfigToken(ctx, &store.KubeconfigToken{
		ID:          "tok1",
		MemberID:    "m1",
		Username:    "dev",
		TeamID:      "t1",
		ClusterID:   "c1",
		SpaceID:     "sp1",
		Namespace:   "dev-demo",
		Permissions: store.PermissionsFromPreset("deploy"),
		TokenHash:   ext.HashToken(rawToken),
	})

	h := NewHandler(repo, nil, nil, nil, nil, "http://kb.example.com")
	routes := h.Routes()

	rejected := []struct {
		name string
		body string
		want string
	}{
		{"type ingress", `{"type":"ingress","serviceName":"web","servicePort":80,"subdomain":"web","reason":"expose"}`, "direct Ingress requests are prohibited"},
		{"gatewayName", `{"type":"route","protocol":"http","serviceName":"web","servicePort":80,"subdomain":"web","reason":"expose","gatewayName":"envoy"}`, "gatewayName"},
		{"gatewayNamespace", `{"type":"route","protocol":"http","serviceName":"web","servicePort":80,"subdomain":"web","reason":"expose","gatewayNamespace":"gw-ns"}`, "gatewayNamespace"},
		{"gatewayPlugin", `{"type":"route","protocol":"http","serviceName":"web","servicePort":80,"subdomain":"web","reason":"expose","gatewayPlugin":"traefik"}`, "gatewayPlugin"},
		{"ingressClassName", `{"type":"route","protocol":"http","serviceName":"web","servicePort":80,"subdomain":"web","reason":"expose","ingressClassName":"nginx"}`, "ingressClassName"},
		{"parentRefs", `{"type":"route","protocol":"http","serviceName":"web","servicePort":80,"subdomain":"web","reason":"expose","parentRefs":[{"name":"gw"}]}`, "parentRefs"},
	}

	for _, tc := range rejected {
		req := httptest.NewRequest(http.MethodPost, "/requests", bytes.NewBufferString(tc.body))
		req.Header.Set("Authorization", "Bearer "+rawToken)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		routes.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("%s: expected 400, got %d: %s", tc.name, rec.Code, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), tc.want) {
			t.Fatalf("%s: expected body to contain %q, got %s", tc.name, tc.want, rec.Body.String())
		}
	}

	// Valid access intent (with optional null/empty gatewayName ignored) succeeds cleanly.
	validBody := `{"type":"route","protocol":"http","serviceName":"web","servicePort":80,"subdomain":"web-ok","reason":"expose web","gatewayName":""}`
	req := httptest.NewRequest(http.MethodPost, "/requests", bytes.NewBufferString(validBody))
	req.Header.Set("Authorization", "Bearer "+rawToken)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	routes.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("valid route intent: expected 201, got %d: %s", rec.Code, rec.Body.String())
	}
	var resp map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if resp["status"] != "pending" {
		t.Fatalf("expected pending status without auto-provisioner, got %v", resp["status"])
	}
}
