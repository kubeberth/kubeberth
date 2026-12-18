package openapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/kubeberth/kubeberth/internal/store"
)

func postAs(t *testing.T, handler http.HandlerFunc, preset string, frozen bool, body string) *httptest.ResponseRecorder {
	t.Helper()
	tc := &tokenContext{
		Token:   &store.KubeconfigToken{Permissions: store.PermissionsFromPreset(preset)},
		Cluster: &store.Cluster{ID: "dev", Env: "dev", PoolConfig: store.DefaultClusterPoolConfig()},
		Space:   &store.Space{ID: "app", ClusterID: "dev", Frozen: frozen},
	}
	r := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(body))
	w := httptest.NewRecorder()
	handler(w, r.WithContext(context.WithValue(r.Context(), authCtxKey{}, tc)))
	return w
}

func TestStorageApproval(t *testing.T) {
	h := NewHandler(store.NewMemoryStore(), nil, nil, nil, nil, "")
	const body = `{"type":"storage","volumeName":"pg-data","size":"20Gi"}`
	for _, tc := range []struct {
		preset string
		frozen bool
	}{{"readonly", false}, {"deploy", true}} {
		if w := postAs(t, h.handleCreateRequest, tc.preset, tc.frozen, body); w.Code != http.StatusForbidden {
			t.Fatalf("%+v: got HTTP %d", tc, w.Code)
		}
	}
	var id string
	for _, want := range []int{http.StatusCreated, http.StatusOK} {
		w := postAs(t, h.handleCreateRequest, "deploy", false, body)
		var got struct {
			Status, RiskTier, NextAction string
			Request                      store.ResourceRequest
		}
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			t.Fatal(err)
		}
		if w.Code != want || got.Status != "pending" || got.RiskTier != "red" || got.NextAction != "wait_for_approval" || got.Request.ID == "" {
			t.Fatalf("unexpected HTTP %d: %s", w.Code, w.Body)
		}
		if id != "" && got.Request.ID != id {
			t.Fatal("duplicate submission created a second request")
		}
		id = got.Request.ID
	}
}

func TestBuildRequiresAppName(t *testing.T) {
	h := NewHandler(store.NewMemoryStore(), nil, nil, nil, nil, "")
	w := postAs(t, h.handleCreateBuild, "deploy", false, `{"gitUrl":"https://example.org/repo.git","appName":" "}`)
	if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "appName") {
		t.Fatalf("got HTTP %d: %s", w.Code, w.Body)
	}
}

func TestSharedProductionTargetNeverAutoApproved(t *testing.T) {
	repo := store.NewMemoryStore()
	defer repo.Close()
	ctx := context.Background()
	h := NewHandler(repo, nil, nil, nil, nil, "")
	if err := repo.CreateReleaseTrack(ctx, &store.ReleaseTrack{ID: "r", ProdSpaceID: "app"}); err != nil {
		t.Fatal(err)
	}
	w := postAs(t, h.handleCreateRequest, "deploy", false, `{"type":"storage","volumeName":"test","size":"1Gi"}`)
	var result struct{ RiskTier, Status string }
	if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil || result.RiskTier != "red" || result.Status != "pending" {
		t.Fatalf("unexpected production policy %d %v", w.Code, result)
	}
	if w := postAs(t, h.handleCreateBuild, "deploy", false, `{}`); w.Code != 403 {
		t.Fatalf("production build allowed: %d", w.Code)
	}
}
