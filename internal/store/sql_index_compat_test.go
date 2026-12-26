package store_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kubeberth/kubeberth/internal/store"
	_ "modernc.org/sqlite"
)

func TestSQLiteV3CompatIndexesAndRepeatedInit(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "v3-existing.db")

	// 1. Create a genuine pre-index v3 SQLite database (zero secondary indexes, schema version = 3).
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open raw sqlite: %v", err)
	}
	v3DDL := []string{
		`CREATE TABLE kb_schema_migrations (version INT PRIMARY KEY, name VARCHAR(255) NOT NULL, applied_at VARCHAR(64) NOT NULL)`,
		`INSERT INTO kb_schema_migrations VALUES (1, 'v1.0.1-baseline-schema', '2026-01-01T00:00:00Z')`,
		`INSERT INTO kb_schema_migrations VALUES (2, 'private-market-versions', '2026-01-01T00:00:00Z')`,
		`INSERT INTO kb_schema_migrations VALUES (3, 'team-ai-kit-skills-mcp', '2026-01-01T00:00:00Z')`,
		`CREATE TABLE kb_teams (id VARCHAR(128) PRIMARY KEY, name VARCHAR(255) NOT NULL UNIQUE, payload TEXT NOT NULL, created_at VARCHAR(64) NOT NULL, updated_at VARCHAR(64) NOT NULL)`,
		`CREATE TABLE kb_members (id VARCHAR(128) PRIMARY KEY, username VARCHAR(255) NOT NULL UNIQUE, team_id VARCHAR(128) NOT NULL, can_login INT NOT NULL DEFAULT 0, password_hash VARCHAR(255) NOT NULL DEFAULT '', payload TEXT NOT NULL, created_at VARCHAR(64) NOT NULL, updated_at VARCHAR(64) NOT NULL)`,
		`CREATE TABLE kb_spaces (id VARCHAR(128) PRIMARY KEY, cluster_id VARCHAR(128) NOT NULL, team_id VARCHAR(128) NOT NULL, namespace VARCHAR(255) NOT NULL, payload TEXT NOT NULL, created_at VARCHAR(64) NOT NULL, updated_at VARCHAR(64) NOT NULL, UNIQUE(cluster_id, namespace))`,
		`CREATE TABLE kb_space_snapshots (id VARCHAR(128) PRIMARY KEY, space_id VARCHAR(128) NOT NULL, payload TEXT NOT NULL, manifest_yaml TEXT NOT NULL, created_at VARCHAR(64) NOT NULL)`,
		`CREATE TABLE kb_tokens (id VARCHAR(128) PRIMARY KEY, token_hash VARCHAR(128) NOT NULL UNIQUE, member_id VARCHAR(128) NOT NULL, space_id VARCHAR(128) NOT NULL, payload TEXT NOT NULL, created_at VARCHAR(64) NOT NULL)`,
		`CREATE TABLE kb_requests (id VARCHAR(128) PRIMARY KEY, cluster_id VARCHAR(128) NOT NULL, space_id VARCHAR(128) NOT NULL, status VARCHAR(32) NOT NULL, payload TEXT NOT NULL, created_at VARCHAR(64) NOT NULL, updated_at VARCHAR(64) NOT NULL)`,
		`CREATE TABLE kb_audit_events (id INTEGER PRIMARY KEY AUTOINCREMENT, cluster_id VARCHAR(128) NOT NULL, team_id VARCHAR(128) NOT NULL, space_id VARCHAR(128) NOT NULL, namespace VARCHAR(255) NOT NULL, member_id VARCHAR(128) NOT NULL, username VARCHAR(255) NOT NULL, verb VARCHAR(64) NOT NULL, is_exec INT NOT NULL DEFAULT 0, payload TEXT NOT NULL, created_at VARCHAR(64) NOT NULL)`,
		`CREATE TABLE kb_release_tracks (id VARCHAR(128) PRIMARY KEY, team_id VARCHAR(128) NOT NULL, payload TEXT NOT NULL, created_at VARCHAR(64) NOT NULL, updated_at VARCHAR(64) NOT NULL)`,
		`CREATE TABLE kb_app_releases (id VARCHAR(128) PRIMARY KEY, track_id VARCHAR(128) NOT NULL, payload TEXT NOT NULL, manifest_yaml TEXT NOT NULL, created_at VARCHAR(64) NOT NULL, updated_at VARCHAR(64) NOT NULL)`,
	}
	for _, stmt := range v3DDL {
		if _, err := rawDB.Exec(stmt); err != nil {
			t.Fatalf("seed v3 ddl %q: %v", stmt, err)
		}
	}

	now := time.Now().UTC().Truncate(time.Second)
	ts := now.Format(time.RFC3339Nano)
	oldTS := now.Add(-48 * time.Hour).Format(time.RFC3339Nano)

	// Seed pre-existing v3 rows including a multi-team member whose secondary team differs from team_id column.
	multiMem := store.Member{
		ID: "m-multi", Username: "multi.dev", DisplayName: "Multi Dev", TeamID: "t-a", Role: "dev",
		Memberships: []store.TeamMembership{{TeamID: "t-a", Role: "dev"}, {TeamID: "t-b", Role: "lead"}},
		CreatedAt:   now, UpdatedAt: now,
	}
	multiJSON, _ := json.Marshal(multiMem)
	if _, err := rawDB.Exec(`INSERT INTO kb_members VALUES ('m-multi','multi.dev','t-a',1,'h-keep',?,?,?)`, string(multiJSON), ts, ts); err != nil {
		t.Fatalf("seed member: %v", err)
	}
	tok := store.KubeconfigToken{ID: "tok-b", MemberID: "m-multi", SpaceID: "sp-b", TeamID: "t-b", CreatedAt: now}
	tokJSON, _ := json.Marshal(tok)
	if _, err := rawDB.Exec(`INSERT INTO kb_tokens VALUES ('tok-b','th-b','m-multi','sp-b',?,?)`, string(tokJSON), ts); err != nil {
		t.Fatalf("seed token: %v", err)
	}
	reqObj := store.ResourceRequest{ID: "req-b", ClusterID: "host", SpaceID: "sp-b", TeamID: "t-b", MemberID: "m-multi", Status: "pending", CreatedAt: now, UpdatedAt: now}
	reqJSON, _ := json.Marshal(reqObj)
	if _, err := rawDB.Exec(`INSERT INTO kb_requests VALUES ('req-b','host','sp-b','pending',?,?,?)`, string(reqJSON), ts, ts); err != nil {
		t.Fatalf("seed req: %v", err)
	}
	rel := store.AppRelease{ID: "rel-1", TrackID: "trk-1", Version: "v1.0.0", ProdStatus: "deployed", CreatedAt: now, UpdatedAt: now}
	relJSON, _ := json.Marshal(rel)
	if _, err := rawDB.Exec(`INSERT INTO kb_app_releases VALUES ('rel-1','trk-1',?,'kind: Deployment',?,?)`, string(relJSON), ts, ts); err != nil {
		t.Fatalf("seed rel: %v", err)
	}
	snap := store.SpaceSnapshot{ID: "snap-1", SpaceID: "sp-b", ResourceCount: 2, CreatedAt: now}
	snapJSON, _ := json.Marshal(snap)
	if _, err := rawDB.Exec(`INSERT INTO kb_space_snapshots VALUES ('snap-1','sp-b',?,'kind: Deployment',?)`, string(snapJSON), ts); err != nil {
		t.Fatalf("seed snap: %v", err)
	}
	// Audit rows: 1 old denied, 1 recent denied with taskId & source=mcp, 1 recent allowed
	audits := []struct {
		ev store.AuditEvent
		at string
	}{
		{store.AuditEvent{ClusterID: "host", TeamID: "t-b", SpaceID: "sp-b", MemberID: "m-multi", Username: "multi.dev", Verb: "delete", Source: "proxy", Denied: true, StatusCode: 403, CreatedAt: now.Add(-48 * time.Hour)}, oldTS},
		{store.AuditEvent{ClusterID: "host", TeamID: "t-b", SpaceID: "sp-b", MemberID: "m-multi", Username: "multi.dev", Verb: "create", Source: "mcp", TaskID: "task-v3-compat", TokenID: "tok-b", Denied: true, StatusCode: 403, CreatedAt: now}, ts},
		{store.AuditEvent{ClusterID: "host", TeamID: "t-a", SpaceID: "sp-a", MemberID: "m-multi", Username: "multi.dev", Verb: "get", Source: "console", Denied: false, StatusCode: 200, CreatedAt: now}, ts},
	}
	for _, a := range audits {
		b, _ := json.Marshal(a.ev)
		if _, err := rawDB.Exec(`INSERT INTO kb_audit_events (cluster_id,team_id,space_id,namespace,member_id,username,verb,is_exec,payload,created_at) VALUES (?,?,?,?,?,?,?,0,?,?)`,
			a.ev.ClusterID, a.ev.TeamID, a.ev.SpaceID, "", a.ev.MemberID, a.ev.Username, a.ev.Verb, string(b), a.at); err != nil {
			t.Fatalf("seed audit: %v", err)
		}
	}
	_ = rawDB.Close()

	// 2. Open with OpenSQLStore: must keep schema v3 (no schema bump / no destructive migration) and create indexes.
	st, err := store.OpenSQLStore("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open v3 db: %v", err)
	}
	if store.CurrentSchemaVersion != 3 {
		t.Fatalf("expected CurrentSchemaVersion=3, got %d", store.CurrentSchemaVersion)
	}
	if ver, err := st.SchemaVersion(ctx); err != nil || ver != 3 {
		t.Fatalf("expected schema version 3, got %d err=%v", ver, err)
	}

	// Verify existing multi-team member, token, request, release, snapshot, and audit records work seamlessly.
	memsB, err := st.ListMembers(ctx, "t-b")
	if err != nil || len(memsB) != 1 || memsB[0].ID != "m-multi" || memsB[0].PasswordHash != "h-keep" {
		t.Fatalf("expected multi-team member in secondary team t-b with preserved hash, got %+v err=%v", memsB, err)
	}
	toksB, err := st.ListKubeconfigTokensByTeamIDs(ctx, []string{"t-b"}, "", "")
	if err != nil || len(toksB) != 1 || toksB[0].ID != "tok-b" {
		t.Fatalf("expected token in t-b, got %+v err=%v", toksB, err)
	}
	reqsB, err := st.ListResourceRequestsFiltered(ctx, "", "", "pending", "m-multi", []string{"t-b"}, nil)
	if err != nil || len(reqsB) != 1 || reqsB[0].ID != "req-b" {
		t.Fatalf("expected filtered request req-b, got %+v err=%v", reqsB, err)
	}
	rels, err := st.ListAppReleasesByTrackIDs(ctx, []string{"trk-1"})
	if err != nil || len(rels) != 1 || rels[0].ID != "rel-1" {
		t.Fatalf("expected batch release rel-1, got %+v err=%v", rels, err)
	}
	snaps, err := st.ListSpaceSnapshotsBySpaceIDs(ctx, []string{"sp-b"})
	if err != nil || len(snaps) != 1 || snaps[0].ID != "snap-1" {
		t.Fatalf("expected batch snapshot snap-1, got %+v err=%v", snaps, err)
	}

	since24h := now.Add(-24 * time.Hour)
	deniedRecent, err := st.ListAuditEvents(ctx, store.AuditFilter{Since: &since24h, OnlyDenied: true, Source: "ai", Limit: 50})
	if err != nil || len(deniedRecent) != 1 || deniedRecent[0].TaskID != "task-v3-compat" {
		t.Fatalf("expected 1 recent denied AI audit, got %+v err=%v", deniedRecent, err)
	}
	cnt, err := st.CountAuditEvents(ctx, store.AuditFilter{Since: &since24h, OnlyDenied: true})
	if err != nil || cnt != 1 {
		t.Fatalf("expected CountAuditEvents=1, got %d err=%v", cnt, err)
	}
	byTask, err := st.ListAuditEvents(ctx, store.AuditFilter{TaskID: "task-v3-compat", TokenID: "tok-b", Limit: 10})
	if err != nil || len(byTask) != 1 {
		t.Fatalf("expected 1 task audit, got %d err=%v", len(byTask), err)
	}
	_ = st.Close()

	// 3. Repeated initialization must be 100% idempotent.
	for i := 0; i < 2; i++ {
		stAgain, err := store.OpenSQLStore("sqlite", dbPath)
		if err != nil {
			t.Fatalf("reopen #%d failed: %v", i+1, err)
		}
		if ver, err := stAgain.SchemaVersion(ctx); err != nil || ver != 3 {
			t.Fatalf("reopen #%d unexpected version %d err=%v", i+1, ver, err)
		}
		_ = stAgain.Close()
	}

	// 4. Verify indexes exist and SQLite query planner uses them; also verify DROP INDEX rollback leaves rows untouched.
	verifyDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open verify sqlite: %v", err)
	}
	defer verifyDB.Close()

	wantIdx := []string{
		"idx_releases_track_created",
		"idx_snapshots_space_created",
		"idx_audit_created_id",
		"idx_audit_space_id",
		"idx_requests_status_created",
	}
	for _, idxName := range wantIdx {
		var found string
		if err := verifyDB.QueryRow(`SELECT name FROM sqlite_master WHERE type='index' AND name=?`, idxName).Scan(&found); err != nil {
			t.Fatalf("expected index %s in sqlite_master: %v", idxName, err)
		}
	}

	// Confirm no unexpected extra table (e.g. kb_member_teams) was created.
	var extraTables int
	if err := verifyDB.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='kb_member_teams'`).Scan(&extraTables); err != nil || extraTables != 0 {
		t.Fatalf("expected zero kb_member_teams table, got count=%d err=%v", extraTables, err)
	}

	// Confirm EXPLAIN QUERY PLAN uses indexes for hot queries.
	planChecks := []struct {
		query string
		want  string
	}{
		{`EXPLAIN QUERY PLAN SELECT payload FROM kb_app_releases WHERE track_id='trk-1' ORDER BY created_at DESC`, "idx_releases_track_created"},
		{`EXPLAIN QUERY PLAN SELECT id, payload FROM kb_audit_events WHERE space_id='sp-b' ORDER BY id DESC LIMIT 50`, "idx_audit_space_id"},
		{`EXPLAIN QUERY PLAN SELECT payload FROM kb_requests WHERE status='pending' ORDER BY created_at DESC`, "idx_requests_status_created"},
	}
	for _, pc := range planChecks {
		rows, err := verifyDB.Query(pc.query)
		if err != nil {
			t.Fatalf("explain %s: %v", pc.query, err)
		}
		var planText strings.Builder
		for rows.Next() {
			var id, parent, notused int
			var detail string
			if rows.Scan(&id, &parent, &notused, &detail) == nil {
				planText.WriteString(detail)
				planText.WriteByte('\n')
			}
		}
		_ = rows.Close()
		if !strings.Contains(planText.String(), pc.want) {
			t.Fatalf("expected query plan for %q to use %s, got:\n%s", pc.query, pc.want, planText.String())
		}
	}

	// Simulate rollback by dropping indexes and ensuring business data remains intact.
	for _, idxName := range wantIdx {
		if _, err := verifyDB.Exec(fmt.Sprintf(`DROP INDEX IF EXISTS %s`, idxName)); err != nil {
			t.Fatalf("drop index %s: %v", idxName, err)
		}
	}
	var auditCount int
	if err := verifyDB.QueryRow(`SELECT COUNT(*) FROM kb_audit_events`).Scan(&auditCount); err != nil || auditCount != 3 {
		t.Fatalf("expected 3 audit rows intact after index rollback, got %d err=%v", auditCount, err)
	}
}

func TestAuditSanitizeFastPathNoWeakening(t *testing.T) {
	cases := []struct {
		name      string
		in        store.AuditEvent
		forbidden []string
		mustKeep  []string
	}{
		{
			name: "shell_and_credentials",
			in: store.AuditEvent{
				Source: "proxy", Verb: "update", Resource: "deployments", Namespace: "ns-prod",
				Name: "web?token=kbtok_secret1234", TokenName: "dev-grant",
				UserAgent: "kubectl/1.30 https://user:pass@example.com/path?sig=abc",
				Detail:    `sh -c 'echo secret' Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123 password=mysecret`,
			},
			forbidden: []string{"kbtok_secret1234", "user:pass", "sig=abc", "echo secret", "eyJhbGci", "mysecret"},
			mustKeep:  []string{"web", "ns-prod", "deployments"},
		},
		{
			name: "mcp_redaction",
			in: store.AuditEvent{
				Source: "mcp", Verb: "call", Resource: "tools", Name: "deploy_app extra_arg=1",
				Detail: `{"secret":"topsecret","command":"cat /etc/passwd"}`,
			},
			forbidden: []string{"extra_arg", "topsecret", "/etc/passwd"},
			mustKeep:  []string{"deploy_app", "[mcp parameters redacted]"},
		},
		{
			name: "exec_allowed_redaction",
			in: store.AuditEvent{
				Source: "proxy", Verb: "exec", IsExec: true, Denied: false, Resource: "pods",
				Name: "api-0", Subresource: "exec?command=id", Detail: "kubectl exec api-0 -- env",
			},
			forbidden: []string{"command=id", "kubectl exec api-0 -- env"},
			mustKeep:  []string{"api-0", "[exec command redacted]"},
		},
		{
			name: "clean_unicode_detail_preserved",
			in: store.AuditEvent{
				Source: "console", Verb: "approve", Resource: "requests", Name: "vol-data",
				Detail: "申请人 @alice.dev · 开发空间",
			},
			mustKeep: []string{"申请人 @alice.dev · 开发空间", "vol-data"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := store.SanitizedAuditEvent(&tc.in)
			raw, _ := json.Marshal(got)
			s := string(raw)
			for _, f := range tc.forbidden {
				if strings.Contains(s, f) {
					t.Fatalf("sanitized event leaked forbidden string %q in %s", f, s)
				}
			}
			for _, k := range tc.mustKeep {
				if !strings.Contains(s, k) {
					t.Fatalf("sanitized event lost expected safe string %q in %s", k, s)
				}
			}
		})
	}
}
