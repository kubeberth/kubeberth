package server

import (
	"strings"
	"testing"

	"github.com/kubeberth/kubeberth/internal/plugincenter"
	"github.com/kubeberth/kubeberth/internal/store"
)

func TestGuardGatewayPluginVersionInstall(t *testing.T) {
	envoyEntry := plugincenter.PluginCatalogEntry{
		ID:          "envoy-gateway",
		Version:     "0.1.2",
		Type:        "route-provider",
		GatewayKind: "envoy-gateway",
	}

	// Same version or fresh install allowed.
	if err := guardGatewayPluginVersionInstall(nil, envoyEntry); err != nil {
		t.Fatalf("fresh install should be allowed: %v", err)
	}
	same := &store.Plugin{Name: "envoy-gateway", Config: map[string]string{"version": "0.1.2"}}
	if err := guardGatewayPluginVersionInstall(same, envoyEntry); err != nil {
		t.Fatalf("same-version install should be allowed: %v", err)
	}

	// Different installed version refused before any write.
	older := &store.Plugin{Name: "envoy-gateway", Config: map[string]string{"version": "0.1.1"}}
	err := guardGatewayPluginVersionInstall(older, envoyEntry)
	if err == nil || !strings.Contains(err.Error(), "0.1.1") || !strings.Contains(err.Error(), "0.1.2") || !strings.Contains(err.Error(), "silent upgrade") {
		t.Fatalf("expected silent upgrade refusal error, got: %v", err)
	}

	// Non-gateway extensions unaffected.
	ext := plugincenter.PluginCatalogEntry{ID: "local-registry", Version: "0.2.0", Type: "registry-provider"}
	extExisting := &store.Plugin{Name: "local-registry", Config: map[string]string{"version": "0.1.0"}}
	if err := guardGatewayPluginVersionInstall(extExisting, ext); err != nil {
		t.Fatalf("ordinary extension must not be blocked: %v", err)
	}
}

func TestExpectedControllerImageVersion(t *testing.T) {
	entry := plugincenter.PluginCatalogEntry{
		ID:          "envoy-gateway",
		Type:        "route-provider",
		GatewayKind: "envoy-gateway",
		Images: []plugincenter.PluginImageSpec{
			{Name: "gateway", Upstream: "docker.io/envoyproxy/gateway:v1.10.1"},
		},
	}
	img, ver := expectedControllerImageVersion(entry)
	if img != "docker.io/envoyproxy/gateway:v1.10.1" || ver != "v1.10.1" {
		t.Fatalf("unexpected image/version: img=%q ver=%q", img, ver)
	}
}
