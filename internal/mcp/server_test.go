package mcp

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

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
