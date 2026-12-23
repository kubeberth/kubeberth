package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/store"
)

func TestAuditFuzzyOperatorSearch(t *testing.T) {
	ctx := context.Background()
	st := store.NewMemoryStore()
	srv := &Server{store: st}

	_ = st.CreateMember(ctx, &store.Member{ID: "m1", Username: "lin.dev", DisplayName: "林开发", TeamID: "default", Role: "dev"})
	_ = st.CreateMember(ctx, &store.Member{ID: "m2", Username: "chen.qa", DisplayName: "陈测试", TeamID: "default", Role: "qa"})
	_ = st.RecordAuditEvent(ctx, &store.AuditEvent{TeamID: "default", SpaceID: "sp1", Username: "lin.dev", Verb: "create", Resource: "deployments"})
	_ = st.RecordAuditEvent(ctx, &store.AuditEvent{TeamID: "default", SpaceID: "sp1", Username: "chen.qa", Verb: "verify_service", Resource: "services"})

	call := func(q string) []*store.AuditEvent {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, "/api/v1/audit?username="+url.QueryEscape(q), nil)
		req = req.WithContext(context.WithValue(req.Context(), identityCtxKey, &ext.Identity{UserID: "admin", Username: "admin", Role: "admin"}))
		rec := httptest.NewRecorder()
		srv.handleListAudit(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
		var resp struct {
			Items []*store.AuditEvent `json:"items"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		return resp.Items
	}

	if got := call("lin"); len(got) != 1 || got[0].Username != "lin.dev" {
		t.Fatalf("expected partial username match for 'lin', got %+v", got)
	}
	if got := call("林开"); len(got) != 1 || got[0].Username != "lin.dev" {
		t.Fatalf("expected display name fuzzy match for '林开', got %+v", got)
	}
	if got := call("陈"); len(got) != 1 || got[0].Username != "chen.qa" {
		t.Fatalf("expected display name fuzzy match for '陈', got %+v", got)
	}
	if got := call("nonexistent"); len(got) != 0 {
		t.Fatalf("expected 0 matches, got %+v", got)
	}
}
