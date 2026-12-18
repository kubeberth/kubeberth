package openapi

import (
	"context"
	"encoding/json"
	"github.com/kubeberth/kubeberth/internal/store"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestTaskRequestRetryAndReuse(t *testing.T) {
	repo := store.NewMemoryStore()
	h := NewHandler(repo, nil, nil, nil, nil, "")
	tc := &tokenContext{Token: &store.KubeconfigToken{ID: "cred-a", MemberID: "member-a", Permissions: store.PermissionsFromPreset("deploy")}, Cluster: &store.Cluster{ID: "c", Env: "dev", PoolConfig: store.DefaultClusterPoolConfig()}, Space: &store.Space{ID: "s", TeamID: "a"}}
	id := ""
	for i, task := range []string{"task-a", "task-a", "task-b"} {
		r := httptest.NewRequest("POST", "/requests", strings.NewReader(`{"type":"storage","volumeName":"data","size":"5Gi"}`))
		r.Header.Set(store.TaskIDHeader, task)
		r = r.WithContext(context.WithValue(r.Context(), authCtxKey{}, tc))
		w := httptest.NewRecorder()
		h.handleCreateRequest(w, r)
		var result struct {
			Reused    bool                  `json:"reused"`
			RequestID string                `json:"requestId"`
			Request   store.ResourceRequest `json:"request"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			if w.Code != 201 {
				t.Fatal("initial request failed")
			}
			id = result.Request.ID
		} else {
			if w.Code != 200 || !result.Reused || result.RequestID != id {
				t.Fatal("retry did not explicitly reuse request")
			}
		}
		if result.Request.TaskID != "task-a" || result.Request.TaskTokenID != "cred-a" {
			t.Fatal("reused request was rebound")
		}
	}
	records, err := repo.ListResourceRequests(t.Context(), "c", "s", "")
	if err != nil || len(records) != 1 {
		t.Fatal("retry created duplicate request")
	}
	audits, err := repo.ListAuditEvents(t.Context(), store.AuditFilter{TaskID: "task-b", TokenID: "cred-a", SpaceID: "s"})
	if err != nil || len(audits) != 1 || audits[0].Name != id || audits[0].Verb != "reuse" {
		t.Fatal("current task lacks independent reuse audit")
	}
	// A new credential owned by the same member reuses the same resource, but the audit belongs to the new credential.
	tc.Token.ID = "cred-b"
	r := httptest.NewRequest("POST", "/requests", strings.NewReader(`{"type":"storage","volumeName":"data","size":"5Gi"}`))
	r.Header.Set(store.TaskIDHeader, "task-b")
	r = r.WithContext(context.WithValue(r.Context(), authCtxKey{}, tc))
	w := httptest.NewRecorder()
	h.handleCreateRequest(w, r)
	if w.Code != 200 {
		t.Fatal("credential retry failed")
	}
	audits, err = repo.ListAuditEvents(t.Context(), store.AuditFilter{TaskID: "task-b", TokenID: "cred-b", SpaceID: "s"})
	if err != nil || len(audits) != 1 || audits[0].Name != id {
		t.Fatal("credential task audit merged")
	}
}
