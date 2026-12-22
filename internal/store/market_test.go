package store_test

import (
	"bytes"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"github.com/kubeberth/kubeberth/internal/store"
	"github.com/kubeberth/kubeberth/internal/testutil"
)

func marketDraft(id string) *store.MarketVersion {
	archive := []byte("immutable archive")
	now := time.Date(2026, 12, 21, 0, 0, 0, 0, time.UTC)
	return &store.MarketVersion{
		ID: id, TeamID: "orders", Name: "board", Version: "1.0.0", Visibility: "team",
		AuthorID: "user-1", CreatedBy: "owner", Status: "draft", Revision: 1,
		ArchiveSize: len(archive), ArchiveBytes: archive, SHA256: fmt.Sprintf("%x", sha256.Sum256(archive)),
		Images: []string{"example.org/board:1.0.0"}, Extension: json.RawMessage(`{"page":"board"}`),
		CreatedAt: now, UpdatedAt: now,
	}
}

func TestMarketVersionIsolation(t *testing.T) {
	testutil.Stores(t, func(t *testing.T, w, r store.Repository) {
		ctx := t.Context()
		draft := marketDraft("draft")
		if err := w.CreateMarketVersion(ctx, draft); err != nil {
			t.Fatal(err)
		}
		// Mutating the caller's slices or subsequent read results must not
		// change the persisted package, even for the in-memory repository.
		draft.ArchiveBytes[0] = 'X'
		draft.Extension[0] = 'X'
		draft.Images[0] = "changed"
		other := marketDraft("other-team")
		other.TeamID = "inventory"
		other.CreatedAt = other.CreatedAt.Add(time.Nanosecond)
		if err := r.CreateMarketVersion(ctx, other); err != nil {
			t.Fatal(err)
		}
		versions, err := w.ListMarketVersions(ctx)
		if err != nil || len(versions) != 2 || versions[0].ID != other.ID || versions[1].ID != draft.ID {
			t.Fatalf("list isolation: %v", err)
		}
		for _, v := range versions {
			if v.ArchiveBytes != nil {
				t.Fatal("list returned archive bytes")
			}
			v.Images[0] = "changed"
			v.Extension[0] = 'X'
		}
		if _, err := r.GetChartRecord(ctx, draft.ID, true); !errors.Is(err, store.ErrNotFound) {
			t.Fatal("draft visible via legacy Chart endpoint")
		}
		if err := w.DeleteChartRecord(ctx, draft.ID); !errors.Is(err, store.ErrNotFound) {
			t.Fatal("legacy Chart delete did not reject market ID")
		}
		got, err := r.GetMarketVersion(ctx, draft.ID, false)
		if err != nil || got.ArchiveBytes != nil {
			t.Fatalf("unexpected metadata read: %v", err)
		}
		got.Status = "pending"
		got.Revision++
		got.ReviewNote = "submitted"
		got.UpdatedAt = got.CreatedAt.Add(time.Minute)
		got.TeamID, got.Name, got.Version, got.Visibility = "inventory", "other", "2.0.0", "enterprise"
		got.SHA256, got.ArchiveSize, got.ArchiveBytes = "changed", 1, []byte{0}
		got.AuthorID, got.CreatedBy = "other", "reviewer"
		got.Images[0] = "changed"
		got.Extension[0] = 'X'
		if err := r.UpdateMarketVersion(ctx, got, 1); err != nil {
			t.Fatal(err)
		}
		orig := marketDraft("draft")
		for range 2 {
			saved, err := w.GetMarketVersion(ctx, draft.ID, true)
			if err != nil {
				t.Fatal(err)
			}
			if saved.Revision != 2 || saved.Status != "pending" || saved.ReviewNote != "submitted" || !saved.UpdatedAt.Equal(got.UpdatedAt) {
				t.Fatal("review not saved")
			}
			if saved.TeamID != orig.TeamID || saved.Name != orig.Name || saved.Version != orig.Version || saved.Visibility != orig.Visibility ||
				saved.AuthorID != orig.AuthorID || saved.CreatedBy != orig.CreatedBy || saved.SHA256 != orig.SHA256 || saved.ArchiveSize != orig.ArchiveSize ||
				!bytes.Equal(saved.ArchiveBytes, orig.ArchiveBytes) || !bytes.Equal(saved.Extension, orig.Extension) || saved.Images[0] != orig.Images[0] {
				t.Fatal("immutable package changed")
			}
			saved.ArchiveBytes[0] = 'X'
		}
		untouched, err := r.GetMarketVersion(ctx, other.ID, false)
		if err != nil || untouched.TeamID != other.TeamID || untouched.Status != "draft" {
			t.Fatal("wrong team updated")
		}
	})
}

func TestConcurrentMarketVersionChanges(t *testing.T) {
	testutil.Stores(t, func(t *testing.T, w, r store.Repository) {
		ctx := t.Context()
		race := func(op func(store.Repository, string) error) {
			t.Helper()
			start := make(chan struct{})
			done := make(chan error, 2)
			go func() { <-start; done <- op(w, "one") }()
			go func() { <-start; done <- op(r, "two") }()
			close(start)
			accepted := 0
			for range 2 {
				if err := <-done; err == nil {
					accepted++
				} else if !errors.Is(err, store.ErrConflict) {
					t.Fatal(err)
				}
			}
			if accepted != 1 {
				t.Fatalf("accepted %d concurrent changes", accepted)
			}
		}
		race(func(repo store.Repository, id string) error {
			v := marketDraft(id)
			v.Status = "pending"
			return repo.CreateMarketVersion(ctx, v)
		})
		versions, err := r.ListMarketVersions(ctx)
		if err != nil || len(versions) != 1 {
			t.Fatalf("wrong record count: %v", err)
		}
		v := versions[0]
		invalid := *v
		invalid.Revision += 2
		if err := w.UpdateMarketVersion(ctx, &invalid, v.Revision); !errors.Is(err, store.ErrConflict) {
			t.Fatal("accepted skipped revision")
		}
		decisions := map[string]string{"one": "published", "two": "rejected"}
		race(func(repo store.Repository, reviewer string) error {
			next := *v
			next.Revision++
			next.ReviewedBy = reviewer
			next.Status = decisions[reviewer]
			return repo.UpdateMarketVersion(ctx, &next, v.Revision)
		})
		saved, err := w.GetMarketVersion(ctx, v.ID, true)
		if err != nil || saved.Revision != 2 || saved.Status == "" || saved.Status != decisions[saved.ReviewedBy] {
			t.Fatal("review mismatch")
		}
		if err := r.UpdateMarketVersion(ctx, saved, 1); !errors.Is(err, store.ErrConflict) {
			t.Fatal("repeated review succeeded")
		}
		saved.Version = "1.0.1"
		if err := w.CreateMarketVersion(ctx, saved); !errors.Is(err, store.ErrConflict) {
			t.Fatal("existing ID overwritten")
		}
		if err := w.CreateMarketVersion(ctx, marketDraft("duplicate")); !errors.Is(err, store.ErrConflict) {
			t.Fatal("existing package overwritten after review")
		}
		newVersion := marketDraft("next")
		newVersion.Version = "1.0.1"
		if err := w.CreateMarketVersion(ctx, newVersion); err != nil {
			t.Fatal(err)
		}
	})
}

func TestMarketMigrationFromV1(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "v1.db")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	_, err = db.Exec(`
        CREATE TABLE kb_schema_migrations (version INT PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
        INSERT INTO kb_schema_migrations VALUES (1,'baseline','2026-01-01T00:00:00Z');
        CREATE TABLE kb_charts (id TEXT PRIMARY KEY, name TEXT, version TEXT, payload TEXT, archive_bytes BLOB, created_at TEXT);
        INSERT INTO kb_charts VALUES ('legacy','board','1.0.0','{"id":"legacy","name":"board","version":"1.0.0"}',X'0102','2026-01-01T00:00:00Z');`)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	s, err := store.OpenSQLStore("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if version, err := s.SchemaVersion(ctx); err != nil || version != store.CurrentSchemaVersion {
		t.Fatal("migration did not complete")
	}
	if list, err := s.ListMarketVersions(ctx); err != nil || len(list) != 0 {
		t.Fatal("old Chart became a market entry")
	}
	draft := marketDraft("private")
	if err := s.CreateMarketVersion(ctx, draft); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	reopened, err := store.OpenSQLStore("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	if backups, err := filepath.Glob(path + ".bak-v1-*"); err != nil || len(backups) != 1 {
		t.Fatal("missing pre-upgrade backup")
	}
	old, err := reopened.GetChartRecord(ctx, "legacy", true)
	if err != nil || !bytes.Equal(old.ArchiveBytes, []byte{1, 2}) {
		t.Fatal("legacy chart changed")
	}
	v, err := reopened.GetMarketVersion(ctx, draft.ID, true)
	if err != nil || !bytes.Equal(v.ArchiveBytes, draft.ArchiveBytes) || v.SHA256 != draft.SHA256 {
		t.Fatal("market archive did not survive restart")
	}
}
