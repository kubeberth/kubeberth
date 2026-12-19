package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
)

// Exercise the actual outer POST /mcp and inner GET /requests/{id} routers.
// A bare call to executeTool misses the outer router's method and parameters.
func TestMCPFollowApprovedRequest(t *testing.T) {
	repo := store.NewMemoryStore()
	defer repo.Close()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(repo.CreateCluster(t.Context(), &store.Cluster{ID: "c", Env: "dev"}))
	must(repo.CreateSpace(t.Context(), &store.Space{ID: "s", TeamID: "a", ClusterID: "c", Namespace: "sandbox"}))
	must(repo.CreateMember(t.Context(), &store.Member{ID: "m", Username: "tester", TeamID: "a"}))
	must(repo.CreateKubeconfigToken(t.Context(), &store.KubeconfigToken{ID: "grant", MemberID: "m", TeamID: "a", ClusterID: "c", SpaceID: "s", Namespace: "sandbox", TokenHash: ext.HashToken(t.Name()), Permissions: store.PermissionsFromPreset("deploy")}))
	must(repo.CreateResourceRequest(t.Context(), &store.ResourceRequest{ID: "req-a", Status: "approved", Type: "storage", ClusterID: "c", TeamID: "a", SpaceID: "s", Namespace: "sandbox", ClaimName: "data", MemberID: "m"}))
	srv := New(Config{}, repo, k8s.NewManager(), ext.NewRegistry(ext.NewLocalAuthProvider(repo)))
	input := []byte(`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"get_request_status","arguments":{"requestId":"req-a","taskId":"follow-up"}}}`)
	r := httptest.NewRequest(http.MethodPost, "/mcp", bytes.NewReader(input))
	r.Header.Set("Authorization", "Bearer "+t.Name())
	w := httptest.NewRecorder()
	srv.Handler().ServeHTTP(w, r)
	var res struct {
		Result struct {
			Content []struct{ Text string }
			IsError bool
		}
	}
	must(json.Unmarshal(w.Body.Bytes(), &res))
	if w.Code != 200 || res.Result.IsError || len(res.Result.Content) != 1 {
		t.Fatalf("MCP query failed, HTTP %d", w.Code)
	}
	var doc struct {
		Status, NextAction string
		Request            store.ResourceRequest
	}
	must(json.Unmarshal([]byte(res.Result.Content[0].Text), &doc))
	if doc.Status != "approved" || doc.Request.ClaimName != "data" || doc.NextAction != "ready_to_use" {
		t.Fatal("approved storage result unavailable")
	}
}
