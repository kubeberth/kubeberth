package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/kubeberth/kubeberth/internal/store"
)

type auditTestRepo struct {
	store.Repository
	rows   []store.AuditEvent
	failAt int
}

func (a *auditTestRepo) RecordAuditEvent(_ context.Context, e *store.AuditEvent) error {
	if len(a.rows)+1 == a.failAt {
		return errors.New("simulated storage failure")
	}
	a.rows = append(a.rows, *e)
	return nil
}

func TestToolAuditAndSafeFailures(t *testing.T) {
	for _, tc := range []struct {
		name, tool                     string
		denyWrite, wrongTeam, conflict bool
		failAt, upstream, wantCalls    int
		wantCodes                      []int
		hint                           string
	}{
		{name: "owner context", tool: "get_request_status", wantCalls: 1, wantCodes: []int{200}},
		{name: "write", tool: "request_storage", wantCalls: 1, wantCodes: []int{102, 200}},
		{name: "approval guidance", tool: "request_storage", upstream: 403, wantCalls: 1, wantCodes: []int{102, 403}, hint: "get_space_context"},
		{name: "duplicate", tool: "request_storage", upstream: 409, wantCalls: 1, wantCodes: []int{102, 409}, hint: "existing request"},
		{name: "read only", tool: "request_storage", denyWrite: true, wantCodes: []int{403}, hint: "read-only"},
		{name: "changed assignment", tool: "get_request_status", wrongTeam: true, wantCodes: []int{403}, hint: "assignment"},
		{name: "conflicting labels", tool: "request_storage", conflict: true, wantCodes: []int{400}, hint: "conflicting"},
		{name: "unsupported", tool: "untrusted-input", wantCodes: []int{400}, hint: "tools/list"},
		{name: "failed preflight", tool: "request_storage", failAt: 1, hint: "no operation submitted"},
		{name: "failed final write", tool: "request_storage", failAt: 2, wantCalls: 1, wantCodes: []int{102}, hint: "before retrying"},
		{name: "failed read audit", tool: "get_request_status", failAt: 1, wantCalls: 1, hint: "retry the read later"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			repo := &auditTestRepo{Repository: store.NewMemoryStore(), failAt: tc.failAt}
			defer repo.Close()
			if err := repo.CreateCluster(t.Context(), &store.Cluster{ID: "c"}); err != nil {
				t.Fatal(err)
			}
			if err := repo.CreateSpace(t.Context(), &store.Space{ID: "s", TeamID: "ours", ClusterID: "c", Namespace: "pilot"}); err != nil {
				t.Fatal(err)
			}
			grant := &store.KubeconfigToken{ID: "g", MemberID: "m", Username: "owner", SpaceID: "s", ClusterID: "c", TeamID: "ours", Namespace: "pilot", Permissions: store.Permissions{AllowWrite: !tc.denyWrite}}
			if tc.wrongTeam {
				grant.TeamID = "changed"
			}
			calls := 0
			h := NewHandler(repo, nil, nil, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				if r.Header.Get(store.TaskIDHeader) != "orders-job" {
					t.Error("task ID lost")
				}
				if r.Method == http.MethodPost && (len(repo.rows) != 1 || repo.rows[0].StatusCode != 102) {
					t.Error("missing write preflight")
				}
				if tc.upstream != 0 {
					http.Error(w, "internal-diagnostics", tc.upstream)
					return
				}
				_, _ = w.Write([]byte(`{"status":"pending"}`))
			}))
			req := httptest.NewRequest(http.MethodPost, "/mcp", nil)
			if tc.conflict {
				req.Header.Set(store.TaskIDHeader, "different")
			}
			text, err := h.auditedCall(req, grant, t.Name(), tc.tool, map[string]any{"taskId": "orders-job", "requestId": "r", "reason": "untrusted-input", "username": "untrusted-input"})
			if tc.hint != "" {
				if err == nil || !strings.Contains(err.Error(), tc.hint) || strings.Contains(err.Error(), "internal-diagnostics") || text != "" {
					t.Fatal("unsafe or incomplete failure response")
				}
			} else if err != nil || !strings.Contains(text, "pending") {
				t.Fatal("tool result missing")
			}
			if calls != tc.wantCalls || len(repo.rows) != len(tc.wantCodes) {
				t.Fatalf("%d calls, %d records", calls, len(repo.rows))
			}
			for i, row := range repo.rows {
				if row.Source != "mcp" || row.Verb != "call" || row.Resource != "tools" || row.Username != "owner" || row.MemberID != "m" || row.TokenID != "g" || row.SpaceID != "s" || row.RequestID == "" || row.RequestID != repo.rows[0].RequestID || row.StatusCode != tc.wantCodes[i] || row.Denied != (row.StatusCode == 400 || row.StatusCode == 403) {
					t.Errorf("invalid event at index %d", i)
				}
				if !tc.conflict && row.TaskID != "orders-job" {
					t.Error("task correlation missing")
				}
				if tc.conflict && row.TaskID != "" {
					t.Error("conflicting task recorded")
				}
				data, _ := json.Marshal(row)
				for _, marker := range []string{"untrusted-input", "internal-diagnostics", t.Name(), "pending"} {
					if strings.Contains(string(data), marker) {
						t.Fatal("audit event retained user input or response data")
					}
				}
			}
		})
	}
}
