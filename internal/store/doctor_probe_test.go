package store

import (
	"bytes"
	"context"
	"database/sql"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"testing"
	"time"
)

func listDirNames(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("readdir %s: %v", dir, err)
	}
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		names = append(names, e.Name())
	}
	sort.Strings(names)
	return names
}

func TestProbeDatabase_SQLiteMissingDoesNotCreateFileOrDir(t *testing.T) {
	base := t.TempDir()
	missingDir := filepath.Join(base, "nonexistent-sub")
	missingDB := filepath.Join(missingDir, "kubeberth.db")

	desc, err := ProbeDatabase(context.Background(), "sqlite", missingDB)
	if err == nil {
		t.Fatalf("expected error for missing sqlite db, got desc=%q", desc)
	}
	if !strings.Contains(err.Error(), missingDB) {
		t.Fatalf("expected absolute path %q in error, got %q", missingDB, err.Error())
	}
	if _, statErr := os.Stat(missingDir); !os.IsNotExist(statErr) {
		t.Fatalf("ProbeDatabase must not create parent directory %s", missingDir)
	}
	if _, statErr := os.Stat(missingDB); !os.IsNotExist(statErr) {
		t.Fatalf("ProbeDatabase must not create database file %s", missingDB)
	}
}

func TestProbeDatabase_SQLiteValidNoSideEffects(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "kubeberth.db")

	s, err := OpenSQLStore("sqlite", dbPath)
	if err != nil {
		t.Fatalf("OpenSQLStore: %v", err)
	}
	if err := s.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	beforeEntries := listDirNames(t, dir)
	beforeBytes, err := os.ReadFile(dbPath)
	if err != nil {
		t.Fatalf("ReadFile before: %v", err)
	}

	desc, err := ProbeDatabase(context.Background(), "sqlite", dbPath)
	if err != nil {
		t.Fatalf("ProbeDatabase valid db failed: %v", err)
	}
	if !strings.Contains(desc, dbPath) || !strings.Contains(desc, "schema v3") {
		t.Fatalf("unexpected description: %q", desc)
	}

	afterEntries := listDirNames(t, dir)
	afterBytes, err := os.ReadFile(dbPath)
	if err != nil {
		t.Fatalf("ReadFile after: %v", err)
	}
	if strings.Join(beforeEntries, ",") != strings.Join(afterEntries, ",") {
		t.Fatalf("ProbeDatabase modified directory entries: before=%v after=%v", beforeEntries, afterEntries)
	}
	if !bytes.Equal(beforeBytes, afterBytes) {
		t.Fatalf("ProbeDatabase modified database file contents")
	}
}

func TestProbeDatabase_SQLitePlainDSNStripsQueryLikeOpenSQLStore(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "kubeberth.db")

	s, err := OpenSQLStore("sqlite", dbPath)
	if err != nil {
		t.Fatalf("OpenSQLStore: %v", err)
	}
	if err := s.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	dsn := dbPath + "?_pragma=busy_timeout(5000)&secret=DO_NOT_ECHO"
	desc, err := ProbeDatabase(context.Background(), "sqlite", dsn)
	if err != nil {
		t.Fatalf("ProbeDatabase plain DSN with query failed: %v", err)
	}
	if strings.Contains(desc, "?") || strings.Contains(desc, "DO_NOT_ECHO") || strings.Contains(desc, "busy_timeout") {
		t.Fatalf("description leaked query parameters: %q", desc)
	}
	if !strings.Contains(desc, dbPath) {
		t.Fatalf("expected %q in %q", dbPath, desc)
	}
}

func TestProbeDatabase_SQLiteEmptyAndCorruptAndUnrelatedAndDir(t *testing.T) {
	dir := t.TempDir()

	// Directory rejected immediately as non-regular file
	if _, err := ProbeDatabase(context.Background(), "sqlite", dir); err == nil || !strings.Contains(err.Error(), "not a regular file") {
		t.Fatalf("expected non-regular file error for directory, got %v", err)
	}

	// Empty 0-byte file
	emptyPath := filepath.Join(dir, "empty.db")
	if err := os.WriteFile(emptyPath, nil, 0o600); err != nil {
		t.Fatalf("write empty: %v", err)
	}
	if _, err := ProbeDatabase(context.Background(), "sqlite", emptyPath); err == nil || !strings.Contains(strings.ToLower(err.Error()), "empty") {
		t.Fatalf("expected empty file error, got %v", err)
	}

	// Corrupt non-SQLite file
	badPath := filepath.Join(dir, "corrupt.db")
	if err := os.WriteFile(badPath, []byte("not a sqlite database file"), 0o600); err != nil {
		t.Fatalf("write bad: %v", err)
	}
	if _, err := ProbeDatabase(context.Background(), "sqlite", badPath); err == nil || !strings.Contains(strings.ToLower(err.Error()), "not a valid sqlite") {
		t.Fatalf("expected invalid sqlite header error, got %v", err)
	}

	// Valid SQLite DB without KubeBerth tables
	otherPath := filepath.Join(dir, "other.db")
	db, err := sql.Open("sqlite", otherPath)
	if err != nil {
		t.Fatalf("open other: %v", err)
	}
	if _, err := db.Exec(`CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)`); err != nil {
		db.Close()
		t.Fatalf("create notes: %v", err)
	}
	db.Close()
	if _, err := ProbeDatabase(context.Background(), "sqlite", otherPath); err == nil || !strings.Contains(strings.ToLower(err.Error()), "no kubeberth tables") {
		t.Fatalf("expected unrelated db error, got %v", err)
	}
}

func TestProbeDatabase_SQLiteSpacesAndSpecialCharsAndURI(t *testing.T) {
	base := t.TempDir()
	sub := filepath.Join(base, "dir with spaces #1")
	if err := os.MkdirAll(sub, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	dbPath := filepath.Join(sub, "kb data %2.db")

	s, err := OpenSQLStore("sqlite", dbPath)
	if err != nil {
		t.Fatalf("OpenSQLStore special path: %v", err)
	}
	if err := s.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	u := url.URL{
		Scheme:   "file",
		Path:     filepath.ToSlash(dbPath),
		RawQuery: "mode=ro&_pragma=busy_timeout(1234)&secret=DO_NOT_LEAK_TOKEN",
	}
	descURI, err := ProbeDatabase(context.Background(), "sqlite", u.String())
	if err != nil {
		t.Fatalf("ProbeDatabase file URI failed: %v", err)
	}
	if strings.Contains(descURI, "DO_NOT_LEAK_TOKEN") || strings.Contains(descURI, "busy_timeout") || strings.Contains(descURI, "?") {
		t.Fatalf("description leaked query parameters: %q", descURI)
	}
	if !strings.Contains(descURI, dbPath) {
		t.Fatalf("expected decoded path %q in %q", dbPath, descURI)
	}
}

func TestProbeDatabase_SQLiteRejectsDangerousModes(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "test.db")

	cases := []string{
		":memory:",
		"file::memory:?cache=shared",
		"file:" + filepath.ToSlash(dbPath) + "?mode=rwc&secret=TOP_SECRET_1",
		"file:" + filepath.ToSlash(dbPath) + "?mode=rw&secret=TOP_SECRET_2",
		"file:" + filepath.ToSlash(dbPath) + "?immutable=1&secret=TOP_SECRET_3",
		"file://remote-host/tmp/db.sqlite",
	}
	for _, dsn := range cases {
		desc, err := ProbeDatabase(context.Background(), "sqlite", dsn)
		if err == nil {
			t.Fatalf("expected dangerous dsn %q to be rejected, got desc=%q", dsn, desc)
		}
		if strings.Contains(err.Error(), "TOP_SECRET") {
			t.Fatalf("error leaked secret query param for %q: %q", dsn, err.Error())
		}
	}
}

func TestProbeDatabase_SQLiteActiveWALReadWriteSucceeds(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "live_wal.db")

	// Keep a real OpenSQLStore open in WAL mode with active uncommitted/uncheckpointed state.
	s, err := OpenSQLStore("sqlite", dbPath)
	if err != nil {
		t.Fatalf("OpenSQLStore: %v", err)
	}
	defer s.Close()

	// Write a row via raw SQLite connection in the same WAL mode to guarantee live -wal & -shm exist.
	writer, err := sql.Open("sqlite", dbPath+"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatalf("open writer: %v", err)
	}
	defer writer.Close()
	if _, err := writer.Exec(`INSERT OR REPLACE INTO kb_settings (k, v, updated_at) VALUES ('doctor_probe_wal_test', '1', datetime('now'))`); err != nil {
		t.Fatalf("insert wal test row: %v", err)
	}

	beforeEntries := listDirNames(t, dir)
	desc, err := ProbeDatabase(context.Background(), "sqlite", dbPath)
	if err != nil {
		t.Fatalf("ProbeDatabase failed on active WAL db: %v", err)
	}
	if !strings.Contains(desc, dbPath) {
		t.Fatalf("expected path %q in %q", dbPath, desc)
	}
	afterEntries := listDirNames(t, dir)
	if strings.Join(beforeEntries, ",") != strings.Join(afterEntries, ",") {
		t.Fatalf("ProbeDatabase modified dir entries on active WAL: before=%v after=%v", beforeEntries, afterEntries)
	}
}

func TestProbeDatabase_SQLiteWALAndOrphanSHMDiagnostics(t *testing.T) {
	dir := t.TempDir()

	// Case 1: Active non-empty -wal without -shm -> must diagnose, no -shm created
	dbWAL := filepath.Join(dir, "wal_only.db")
	s1, err := OpenSQLStore("sqlite", dbWAL)
	if err != nil {
		t.Fatalf("OpenSQLStore s1: %v", err)
	}
	_ = s1.Close()
	_ = os.Remove(dbWAL + "-shm")
	if err := os.WriteFile(dbWAL+"-wal", []byte("simulated-wal-bytes"), 0o600); err != nil {
		t.Fatalf("write wal: %v", err)
	}
	before1 := listDirNames(t, dir)
	if _, err := ProbeDatabase(context.Background(), "sqlite", dbWAL); err == nil || !strings.Contains(strings.ToLower(err.Error()), "immutable") {
		t.Fatalf("expected WAL/immutable diagnostic, got %v", err)
	}
	after1 := listDirNames(t, dir)
	if strings.Join(before1, ",") != strings.Join(after1, ",") {
		t.Fatalf("ProbeDatabase created sidecar on wal-only case: before=%v after=%v", before1, after1)
	}

	// Case 2: Orphan -shm without -wal -> must diagnose, no files created
	dbSHM := filepath.Join(dir, "shm_only.db")
	s2, err := OpenSQLStore("sqlite", dbSHM)
	if err != nil {
		t.Fatalf("OpenSQLStore s2: %v", err)
	}
	_ = s2.Close()
	_ = os.Remove(dbSHM + "-wal")
	if err := os.WriteFile(dbSHM+"-shm", []byte("simulated-shm-bytes"), 0o600); err != nil {
		t.Fatalf("write shm: %v", err)
	}
	before2 := listDirNames(t, dir)
	if _, err := ProbeDatabase(context.Background(), "sqlite", dbSHM); err == nil || !strings.Contains(strings.ToLower(err.Error()), "orphaned -shm") {
		t.Fatalf("expected orphaned -shm diagnostic, got %v", err)
	}
	after2 := listDirNames(t, dir)
	if strings.Join(before2, ",") != strings.Join(after2, ",") {
		t.Fatalf("ProbeDatabase created sidecar on shm-only case: before=%v after=%v", before2, after2)
	}
}

func TestProbeDatabase_SQLitePermissionDenied(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("skipping chmod permission test on windows or root")
	}
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "noperm.db")

	s, err := OpenSQLStore("sqlite", dbPath)
	if err != nil {
		t.Fatalf("OpenSQLStore: %v", err)
	}
	_ = s.Close()

	if err := os.Chmod(dbPath, 0o000); err != nil {
		t.Fatalf("chmod 0000: %v", err)
	}
	t.Cleanup(func() { _ = os.Chmod(dbPath, 0o600) })

	if _, err := ProbeDatabase(context.Background(), "sqlite", dbPath); err == nil || !strings.Contains(strings.ToLower(err.Error()), "cannot be read") {
		t.Fatalf("expected unreadable permission error, got %v", err)
	}
}

func TestProbeDatabase_ExternalDriversRedactedAndTimedOut(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()

	pgDSN := "postgres://admin_user:SUPER_SECRET_PG_PASS@127.0.0.1:1/kubeberth?sslmode=disable"
	_, pgErr := ProbeDatabase(ctx, "postgres", pgDSN)
	if pgErr == nil {
		t.Fatalf("expected postgres probe error on closed loopback port")
	}
	for _, secret := range []string{"SUPER_SECRET_PG_PASS", "admin_user", "127.0.0.1", "kubeberth", "sslmode"} {
		if strings.Contains(pgErr.Error(), secret) {
			t.Fatalf("postgres error leaked %q: %q", secret, pgErr.Error())
		}
	}

	mysqlDSN := "root:SUPER_SECRET_MYSQL_PASS@tcp(127.0.0.1:1)/kubeberth?timeout=1s"
	_, myErr := ProbeDatabase(ctx, "mysql", mysqlDSN)
	if myErr == nil {
		t.Fatalf("expected mysql probe error on closed loopback port")
	}
	for _, secret := range []string{"SUPER_SECRET_MYSQL_PASS", "root", "127.0.0.1", "kubeberth", "timeout=1s"} {
		if strings.Contains(myErr.Error(), secret) {
			t.Fatalf("mysql error leaked %q: %q", secret, myErr.Error())
		}
	}
}
