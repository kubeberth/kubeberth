package mcp

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/store"
)

func TestStartSourceBuildSchemaAndOmittedGitURL(t *testing.T) {
	ctx := t.Context()
	repo := store.NewMemoryStore()
	if err := repo.CreateCluster(ctx, &store.Cluster{ID: "dev"}); err != nil {
		t.Fatal(err)
	}
	if err := repo.CreateSpace(ctx, &store.Space{
		ID:           "app",
		ClusterID:    "dev",
		TeamID:       "t1",
		SourceRef:    "https://git.example.com/org/app.git",
		SourceBranch: "release/v2",
	}); err != nil {
		t.Fatal(err)
	}
	if err := repo.CreateMember(ctx, &store.Member{ID: "m1", Username: "dev", TeamID: "t1"}); err != nil {
		t.Fatal(err)
	}
	rawTok := "kbtok_mcp_build_test"
	tok := &store.KubeconfigToken{
		ID:          "tok-b",
		MemberID:    "m1",
		Username:    "dev",
		TeamID:      "t1",
		ClusterID:   "dev",
		SpaceID:     "app",
		Permissions: store.PermissionsFromPreset("deploy"),
		TokenHash:   ext.HashToken(rawTok),
	}
	if err := repo.CreateKubeconfigToken(ctx, tok); err != nil {
		t.Fatal(err)
	}

	var gotPayload map[string]any
	bridge := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&gotPayload)
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"build":{"status":"running"}}`))
	})
	h := NewHandler(repo, nil, nil, bridge)

	// 1. tools/list schema requires only appName (gitUrl is optional when Space has bound sourceRef).
	listReq := httptest.NewRequest(http.MethodPost, "/mcp", bytes.NewBufferString(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
	listReq.Header.Set("Authorization", "Bearer "+rawTok)
	listRec := httptest.NewRecorder()
	h.ServeHTTP(listRec, listReq)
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
	found := false
	for _, tool := range rpcResp.Result.Tools {
		if tool.Name == "start_source_build" {
			found = true
			reqFields, _ := tool.InputSchema["required"].([]any)
			if len(reqFields) != 1 || reqFields[0] != "appName" {
				t.Fatalf("expected required=[appName], got %v", reqFields)
			}
		}
	}
	if !found {
		t.Fatal("start_source_build not found in tools/list")
	}

	// 2. Calling start_source_build omitting gitUrl/gitRef forwards cleanly to OpenAPI /builds.
	r := httptest.NewRequest(http.MethodPost, "/mcp", nil)
	if _, err := h.executeTool(r, tok, rawTok, "start_source_build", map[string]any{"appName": "demo"}); err != nil {
		t.Fatalf("executeTool(start_source_build): %v", err)
	}
	if gotPayload["appName"] != "demo" {
		t.Fatalf("unexpected payload: %+v", gotPayload)
	}
}
