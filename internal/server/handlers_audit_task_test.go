package server

import (
	"context"
	"encoding/json"
	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/store"
	"net/http/httptest"
	"testing"
	"time"
)

func TestAuditTaskIsolation(t *testing.T) {
	repo := store.NewMemoryStore()
	ctx := t.Context()
	s := &Server{store: repo}
	for _, sp := range []*store.Space{{ID: "a", Namespace: "ns-a", ClusterID: "c", TeamID: "a"}, {ID: "b", Namespace: "ns-b", ClusterID: "c", TeamID: "b"}} {
		if err := repo.CreateSpace(ctx, sp); err != nil {
			t.Fatal(err)
		}
	}
	for _, tok := range []*store.KubeconfigToken{{ID: "cred-a", SpaceID: "a", Namespace: "ns-a", ClusterID: "c", TeamID: "a", MemberID: "alice"}, {ID: "cred-b", SpaceID: "a", Namespace: "ns-a", ClusterID: "c", TeamID: "a", MemberID: "bob"}} {
		if err := repo.CreateKubeconfigToken(ctx, tok); err != nil {
			t.Fatal(err)
		}
	}
	now := time.Now()
	for _, req := range []*store.ResourceRequest{{ID: "own", TaskID: "same", TaskTokenID: "cred-a", SpaceID: "a", Namespace: "ns-a", ClusterID: "c", TeamID: "a", MemberID: "alice", Status: "approved", ReviewedAt: &now}, {ID: "other-member", TaskID: "same", TaskTokenID: "cred-b", SpaceID: "a", Namespace: "ns-a", ClusterID: "c", TeamID: "a", MemberID: "bob"}, {ID: "old", SpaceID: "a", Namespace: "ns-a", ClusterID: "c", TeamID: "a"}} {
		if err := repo.CreateResourceRequest(ctx, req); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		role, team, query string
		code              int
	}{{"lead", "a", "spaceId=a&tokenId=cred-a&taskId=same", 200}, {"lead", "b", "spaceId=a&tokenId=cred-a&taskId=same", 404}, {"dev", "a", "spaceId=a&tokenId=cred-a&taskId=same", 403}, {"lead", "", "spaceId=a&tokenId=cred-a&taskId=same", 403}, {"admin", "", "spaceId=b&tokenId=cred-a&taskId=same", 404}, {"admin", "", "spaceId=a&taskId=same", 400}} {
		r := httptest.NewRequest("GET", "/audit/task?"+tc.query, nil)
		r = r.WithContext(context.WithValue(r.Context(), identityCtxKey, &ext.Identity{Role: tc.role, TeamID: tc.team}))
		w := httptest.NewRecorder()
		s.handleAuditTask(w, r)
		if w.Code != tc.code {
			t.Fatalf("unexpected status %d, wanted %d", w.Code, tc.code)
		}
		if tc.code == 200 {
			var body struct {
				Timeline []taskTimelineEntry `json:"timeline"`
			}
			if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
				t.Fatal(err)
			}
			if len(body.Timeline) != 2 {
				t.Fatal("task joined wrong actor or legacy request")
			}
			for _, e := range body.Timeline {
				if e.ID != "own" {
					t.Fatal("approval did not link actual request")
				}
			}
		}
	}
}

func TestAuditTaskHistoricalDecisionAndLease(t *testing.T) {
	repo := store.NewMemoryStore()
	s := &Server{store: repo}
	ctx := t.Context()
	_ = repo.CreateSpace(ctx, &store.Space{ID: "s", ClusterID: "c", TeamID: "a"})
	_ = repo.CreateKubeconfigToken(ctx, &store.KubeconfigToken{ID: "cred", SpaceID: "s", ClusterID: "c", TeamID: "a", MemberID: "m"})
	reviewed := time.Now().Add(-2 * time.Hour)
	expired := time.Now().Add(-time.Hour)
	_ = repo.CreateResourceRequest(ctx, &store.ResourceRequest{ID: "expired", TaskID: "task", TaskTokenID: "cred", SpaceID: "s", ClusterID: "c", TeamID: "a", MemberID: "m", Status: "expired", ReviewedAt: &reviewed, ExpiresAt: &expired})
	_ = repo.CreateResourceRequest(ctx, &store.ResourceRequest{ID: "no-times", TaskID: "task", TaskTokenID: "cred", SpaceID: "s", ClusterID: "c", TeamID: "a", MemberID: "m", Status: "expired"})
	r := httptest.NewRequest("GET", "/audit/task?spaceId=s&tokenId=cred&taskId=task", nil)
	r = r.WithContext(context.WithValue(ctx, identityCtxKey, &ext.Identity{Role: "admin"}))
	w := httptest.NewRecorder()
	s.handleAuditTask(w, r)
	if w.Code != 200 {
		t.Fatal("failed to load task")
	}
	var body struct {
		Timeline []taskTimelineEntry `json:"timeline"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	counts := map[string]int{}
	for _, e := range body.Timeline {
		counts[e.Kind]++
		switch e.Kind {
		case "request":
			if e.Status != "submitted" {
				t.Fatal("submission used current state")
			}
		case "approval":
			if e.ID != "expired" || e.Status != "approved" || !e.CreatedAt.Equal(reviewed) {
				t.Fatal("historical approval incorrect")
			}
		case "lease_expiry":
			if e.ID != "expired" || e.Status != "lease_elapsed_not_reclamation" || !e.CreatedAt.Equal(expired) {
				t.Fatal("lease event incorrect")
			}
		}
	}
	if counts["request"] != 2 || counts["approval"] != 1 || counts["lease_expiry"] != 1 {
		t.Fatal("timeline lost real event or invented timestamp")
	}
}
