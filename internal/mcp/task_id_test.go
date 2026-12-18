package mcp

import (
	"github.com/kubeberth/kubeberth/internal/store"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestTaskBridge(t *testing.T) {
	repo := store.NewMemoryStore()
	_ = repo.CreateCluster(t.Context(), &store.Cluster{ID: "c"})
	_ = repo.CreateSpace(t.Context(), &store.Space{ID: "s", ClusterID: "c"})
	calls := 0
	h := NewHandler(repo, nil, nil, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if r.Header.Get(store.TaskIDHeader) != "job-42" {
			t.Error("task metadata lost in bridge")
		}
	}))
	tok := &store.KubeconfigToken{ClusterID: "c", SpaceID: "s", Permissions: store.PermissionsFromPreset("deploy")}
	r := httptest.NewRequest("POST", "/mcp", nil)
	if _, err := h.executeTool(r, tok, "", "request_storage", map[string]any{"taskId": "job-42"}); err != nil {
		t.Fatal(err)
	}
	for _, id := range []any{"contains spaces", 42} {
		if _, err := h.executeTool(r, tok, "", "request_storage", map[string]any{"taskId": id}); err == nil {
			t.Fatal("invalid metadata accepted")
		}
	}
	if calls != 1 {
		t.Fatal("invalid metadata reached bridge")
	}
}
