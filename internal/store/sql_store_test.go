package store_test

import (
	"context"
	"database/sql"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kubeberth/kubeberth/internal/store"
	_ "modernc.org/sqlite"
)

func TestPureGoSQLitePersistence(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "kubeberth.db")

	st, err := store.OpenSQLStore("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	if st.DriverName() != "sqlite" {
		t.Fatalf("expected sqlite driver, got %s", st.DriverName())
	}

	if err := st.CreateTeam(ctx, &store.Team{ID: "t1", Name: "AI组", ApproverName: "张工", ApproverContact: "飞书 @zhang"}); err != nil {
		t.Fatalf("create team: %v", err)
	}
	if err := st.CreateRegistry(ctx, &store.RegistryConfig{ID: "reg1", Name: "阿里云ACR", Provider: "acr", URL: "registry.cn-hangzhou.aliyuncs.com", Username: "u", Password: "p"}); err != nil {
		t.Fatalf("create registry: %v", err)
	}
	if err := st.CreateSpace(ctx, &store.Space{ID: "sp1", ClusterID: "host", TeamID: "t1", Name: "demo", Namespace: "dev-demo", Frozen: true}); err != nil {
		t.Fatalf("create space: %v", err)
	}
	if err := st.CreateSpaceSnapshot(ctx, &store.SpaceSnapshot{ID: "snap1", SpaceID: "sp1", Label: "v1", ResourceCount: 3, ManifestYAML: "kind: Deployment"}); err != nil {
		t.Fatalf("create snapshot: %v", err)
	}
	for i := 0; i < 5; i++ {
		if err := st.RecordAuditEvent(ctx, &store.AuditEvent{ClusterID: "host", SpaceID: "sp1", Username: "pm", Verb: "create", Resource: "pods"}); err != nil {
			t.Fatalf("record audit: %v", err)
		}
	}
	_ = st.Close()

	// Reopen SQLite file and verify full persistence!
	st2, err := store.OpenSQLStore("sqlite", dbPath)
	if err != nil {
		t.Fatalf("reopen sqlite: %v", err)
	}
	defer st2.Close()

	sp, err := st2.GetSpace(ctx, "sp1")
	if err != nil || !sp.Frozen {
		t.Fatalf("expected persisted frozen space, got %+v err=%v", sp, err)
	}
	snap, err := st2.GetSpaceSnapshot(ctx, "snap1")
	if err != nil || snap.ManifestYAML != "kind: Deployment" {
		t.Fatalf("expected persisted snapshot manifest, got %+v err=%v", snap, err)
	}
	reg, err := st2.GetRegistry(ctx, "reg1")
	if err != nil || reg.Password != "p" || !reg.HasAuth {
		t.Fatalf("expected persisted registry credentials, got %+v err=%v", reg, err)
	}
	audits, err := st2.ListAuditEvents(ctx, store.AuditFilter{SpaceID: "sp1", Limit: 50})
	if err != nil || len(audits) != 5 {
		t.Fatalf("expected 5 persisted audit events, got %d err=%v", len(audits), err)
	}
	ver, err := st2.SchemaVersion(ctx)
	if err != nil || ver != store.CurrentSchemaVersion {
		t.Fatalf("expected schema version %d, got %d err=%v", store.CurrentSchemaVersion, ver, err)
	}
}

func TestSchemaMigrationBackupAndDowngradeGuard(t *testing.T) {
	ctx := context.Background()
	tmpDir := t.TempDir()
	dbPath := filepath.Join(tmpDir, "legacy.db")

	// 1. Simulate a pre-v1.0.1 database (has kb_teams table, no kb_schema_migrations row yet).
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open raw sqlite: %v", err)
	}
	if _, err := rawDB.Exec(`CREATE TABLE kb_teams (id VARCHAR(128) PRIMARY KEY, name VARCHAR(255) NOT NULL UNIQUE, payload TEXT NOT NULL, created_at VARCHAR(64) NOT NULL, updated_at VARCHAR(64) NOT NULL)`); err != nil {
		t.Fatalf("seed legacy table: %v", err)
	}
	if _, err := rawDB.Exec(`INSERT INTO kb_teams VALUES ('t1','Legacy','{"id":"t1","name":"Legacy"}','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`); err != nil {
		t.Fatalf("seed legacy row: %v", err)
	}
	_ = rawDB.Close()

	// 2. Opening with OpenSQLStore must automatically create a .bak-v0-* backup and record schema v1.
	st, err := store.OpenSQLStore("sqlite", dbPath)
	if err != nil {
		t.Fatalf("upgrade legacy db: %v", err)
	}
	ver, err := st.SchemaVersion(ctx)
	if err != nil || ver != store.CurrentSchemaVersion {
		t.Fatalf("expected upgraded schema version %d, got %d err=%v", store.CurrentSchemaVersion, ver, err)
	}
	matches, _ := filepath.Glob(dbPath + ".bak-v0-*")
	if len(matches) != 1 {
		t.Fatalf("expected 1 automatic pre-upgrade backup matching %s.bak-v0-*, got %v", dbPath, matches)
	}
	_ = st.Close()

	// 3. Simulate a newer future schema (v99) and verify downgrade guard refuses to start!
	rawDB2, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open raw sqlite 2: %v", err)
	}
	if _, err := rawDB2.Exec(`INSERT INTO kb_schema_migrations (version, name, applied_at) VALUES (99, 'future-v99', '2030-01-01T00:00:00Z')`); err != nil {
		t.Fatalf("insert future schema version: %v", err)
	}
	_ = rawDB2.Close()

	if _, err := store.OpenSQLStore("sqlite", dbPath); err == nil || !strings.Contains(err.Error(), "refusing to start") {
		t.Fatalf("expected downgrade guard error refusing to start on schema v99, got %v", err)
	}
}
