package store_test

import (
	"github.com/kubeberth/kubeberth/internal/store"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestTaskIdentifierValidation(t *testing.T) {
	for _, tc := range []struct {
		header, ua, want string
		bad              bool
	}{
		{"", "kubectl/v1", "", false}, {"job-42", "kubectl/v1", "job-42", false},
		{"", "client/v1 kubeberth-task/job-42", "job-42", false},
		{"job-42", "client/v1 kubeberth-task/job-43", "", true},
		{"a b", "", "", true}, {strings.Repeat("a", 65), "", "", true},
		{"", "client/v1 kubeberth-task/", "", true},
	} {
		req := httptest.NewRequest("GET", "/", nil)
		req.Header.Set(store.TaskIDHeader, tc.header)
		req.Header.Set("User-Agent", tc.ua)
		got, err := store.TaskIDFromRequest(req)
		if (err != nil) != tc.bad || got != tc.want {
			t.Fatal("unexpected validation result")
		}
	}
}

func TestTaskAuditPersistenceAndLegacy(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "audit.db")
	sql, err := store.OpenSQLStore("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	for _, repo := range []store.Repository{store.NewMemoryStore(), sql} {
		for _, ev := range []*store.AuditEvent{
			{SpaceID: "space-a", TeamID: "team-a", TaskID: "same", TokenID: "credential-a", MemberID: "member-a", Denied: true},
			{SpaceID: "space-a", TeamID: "team-a", TaskID: "same", TokenID: "credential-b", MemberID: "member-b"},
			{SpaceID: "space-b", TeamID: "team-b", TaskID: "same", TokenID: "credential-a"},
			{SpaceID: "space-a", TeamID: "team-a"},
		} {
			if err := repo.RecordAuditEvent(ctx, ev); err != nil {
				t.Fatal(err)
			}
		}
		got, err := repo.ListAuditEvents(ctx, store.AuditFilter{SpaceID: "space-a", TeamID: "team-a", TaskID: "same", TokenID: "credential-a", OnlyDenied: true, Limit: 1})
		if err != nil || len(got) != 1 || got[0].MemberID != "member-a" {
			t.Fatal("task filter lost scope or applied limit before filter")
		}
		all, err := repo.ListAuditEvents(ctx, store.AuditFilter{SpaceID: "space-a"})
		if err != nil || len(all) != 3 {
			t.Fatal("legacy event lost")
		}
		if err := repo.CreateResourceRequest(ctx, &store.ResourceRequest{ID: "request-a", TaskID: "same", TaskTokenID: "credential-a"}); err != nil {
			t.Fatal(err)
		}
		if err := repo.CreateBuild(ctx, &store.BuildRecord{ID: "build-a", TaskID: "same", TaskTokenID: "credential-a"}); err != nil {
			t.Fatal(err)
		}
	}
	if err := sql.Close(); err != nil {
		t.Fatal(err)
	}
	sql, err = store.OpenSQLStore("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer sql.Close()
	req, err := sql.GetResourceRequest(ctx, "request-a")
	if err != nil || req.TaskID != "same" || req.TaskTokenID != "credential-a" {
		t.Fatal("request linkage did not persist")
	}
	b, err := sql.GetBuild(ctx, "build-a")
	if err != nil || b.TaskID != "same" || b.TaskTokenID != "credential-a" {
		t.Fatal("build linkage did not persist")
	}
	got, err := sql.ListAuditEvents(ctx, store.AuditFilter{TaskID: "same", TokenID: "credential-a", SpaceID: "space-a"})
	if err != nil || len(got) != 1 {
		t.Fatal("audit linkage did not persist")
	}
}
