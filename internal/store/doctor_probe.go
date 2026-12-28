package store

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	doctorProbeTimeout = 5 * time.Second
	sqliteHeaderMagic  = "SQLite format 3\x00"
	sqliteHeaderSize   = 100
)

// ProbeDatabase performs a read-only, side-effect-free connectivity and schema
// check for `kubeberth doctor`.
//
// Unlike OpenSQLStore, ProbeDatabase never calls migrate, never creates parent
// directories, database files, or SQLite WAL/SHM sidecars, never generates keys,
// and never echoes DSNs, query parameters, or credentials.
func ProbeDatabase(ctx context.Context, driver, dsn string) (string, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	probeCtx, cancel := context.WithTimeout(ctx, doctorProbeTimeout)
	defer cancel()

	normDriver := strings.ToLower(strings.TrimSpace(driver))
	if normDriver == "" {
		normDriver = "sqlite"
	}

	switch normDriver {
	case "sqlite", "sqlite3":
		return probeSQLiteReadOnly(probeCtx, dsn)
	case "postgres", "postgresql":
		return probeExternalReadOnly(probeCtx, "postgres", "pgx", dsn)
	case "mysql":
		return probeExternalReadOnly(probeCtx, "mysql", "mysql", dsn)
	default:
		return "", fmt.Errorf("unsupported db driver %q (use sqlite, postgres, or mysql)", normDriver)
	}
}

func probeSQLiteReadOnly(ctx context.Context, dsn string) (string, error) {
	absPath, err := resolveSQLiteProbePath(dsn)
	if err != nil {
		return "", err
	}

	info, err := os.Stat(absPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", fmt.Errorf("sqlite database file does not exist: %s", absPath)
		}
		return "", fmt.Errorf("sqlite database file cannot be accessed: %s", absPath)
	}
	if !info.Mode().IsRegular() {
		return "", fmt.Errorf("sqlite database path is not a regular file: %s", absPath)
	}
	if info.Size() == 0 {
		return "", fmt.Errorf("sqlite database file is empty (0 bytes): %s", absPath)
	}

	header, err := readSQLiteHeader(absPath)
	if err != nil {
		return "", fmt.Errorf("sqlite database file cannot be read: %s", absPath)
	}
	if len(header) < len(sqliteHeaderMagic) || !bytes.Equal(header[:len(sqliteHeaderMagic)], []byte(sqliteHeaderMagic)) {
		return "", fmt.Errorf("sqlite file is not a valid SQLite 3 database: %s", absPath)
	}

	walMode := len(header) >= 20 && (header[18] == 2 || header[19] == 2)

	// Stat -wal and -shm strictly: never treat non-ErrNotExist errors (e.g. permission denied)
	// as "absent WAL", to avoid silently ignoring active WAL data.
	walExists, walSize, err := statOptionalSidecar(absPath + "-wal")
	if err != nil {
		return "", fmt.Errorf("sqlite (%s): cannot inspect -wal sidecar (refusing to ignore potential WAL data)", absPath)
	}
	shmExists, _, err := statOptionalSidecar(absPath + "-shm")
	if err != nil {
		return "", fmt.Errorf("sqlite (%s): cannot inspect -shm sidecar (refusing to assume safe read-only state)", absPath)
	}

	if walExists && walSize > 0 && !shmExists {
		return "", fmt.Errorf("sqlite (%s): active -wal file detected without -shm sidecar; refusing immutable=1 or -shm creation during read-only probe", absPath)
	}
	if !walExists && shmExists && walMode {
		return "", fmt.Errorf("sqlite (%s): orphaned -shm sidecar found without -wal; refusing read-only probe to avoid masking inconsistent WAL state", absPath)
	}

	// Only set immutable=1 when WAL header is set AND both -wal and -shm are confirmed absent
	// (cleanly checkpointed/closed DB). For active WAL (-wal and -shm both present), open
	// with mode=ro and query_only(ON) without immutable=1 so live WAL frames are visible.
	useImmutable := walMode && !walExists && !shmExists

	uri := buildReadOnlySQLiteURI(absPath, useImmutable)
	db, err := sql.Open("sqlite", uri)
	if err != nil {
		return "", fmt.Errorf("sqlite open failed (read-only): %s", absPath)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)

	var tableName string
	err = db.QueryRowContext(ctx, `
		SELECT name FROM sqlite_master
		WHERE type = 'table' AND name IN (
			'kb_schema_migrations',
			'kb_teams',
			'kb_members',
			'kb_clusters',
			'kb_spaces',
			'kb_settings'
		)
		LIMIT 1`).Scan(&tableName)
	if errors.Is(err, sql.ErrNoRows) {
		return "", fmt.Errorf("sqlite database contains no KubeBerth tables (unrelated or uninitialized): %s", absPath)
	}
	if err != nil {
		return "", fmt.Errorf("sqlite read-only schema check failed: %s", absPath)
	}

	desc := fmt.Sprintf("sqlite (%s)", absPath)
	var ver sql.NullInt64
	if err := db.QueryRowContext(ctx, `SELECT MAX(version) FROM kb_schema_migrations`).Scan(&ver); err == nil && ver.Valid {
		desc = fmt.Sprintf("sqlite (%s, schema v%d)", absPath, ver.Int64)
	}
	return desc, nil
}

func statOptionalSidecar(path string) (exists bool, size int64, err error) {
	info, err := os.Stat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, 0, nil
		}
		return false, 0, err
	}
	return true, info.Size(), nil
}

// resolveSQLiteProbePath matches OpenSQLStore for plain DSNs (strip from first '?')
// and parses standard SQLite file: URIs while rejecting dangerous or non-file modes.
func resolveSQLiteProbePath(rawDSN string) (string, error) {
	trimmed := strings.TrimSpace(rawDSN)
	if trimmed == "" {
		trimmed = "./data/kubeberth.db"
	}
	if trimmed == ":memory:" {
		return "", errors.New("sqlite :memory: cannot be probed as an existing database")
	}

	var fsPath string
	if strings.HasPrefix(strings.ToLower(trimmed), "file:") {
		u, err := url.Parse(trimmed)
		if err != nil {
			return "", errors.New("invalid sqlite file URI")
		}
		if u.Host != "" && !strings.EqualFold(u.Host, "localhost") {
			return "", errors.New("sqlite file URI must not reference a remote host")
		}
		if u.User != nil {
			return "", errors.New("sqlite file URI must not contain credentials")
		}

		q := u.Query()
		switch mode := strings.ToLower(strings.TrimSpace(q.Get("mode"))); mode {
		case "", "ro":
		case "memory":
			return "", errors.New("sqlite mode=memory cannot be probed as an existing database")
		case "rw", "rwc":
			return "", fmt.Errorf("sqlite URI mode=%s is not allowed for read-only doctor probe", mode)
		default:
			return "", errors.New("unsupported sqlite URI mode for read-only doctor probe")
		}
		if imm := strings.ToLower(strings.TrimSpace(q.Get("immutable"))); imm == "1" || imm == "true" {
			return "", errors.New("sqlite URI immutable parameter is not allowed in doctor input (risks ignoring active WAL data)")
		}
		if strings.EqualFold(strings.TrimSpace(q.Get("cache")), "shared") && u.Path == "" && u.Opaque == "" {
			return "", errors.New("sqlite shared in-memory URI cannot be probed as an existing database")
		}

		rawPath := u.Path
		if rawPath == "" && u.Opaque != "" {
			unescaped, err := url.PathUnescape(u.Opaque)
			if err != nil {
				return "", errors.New("invalid percent-encoding in sqlite file URI")
			}
			rawPath = unescaped
		}
		if rawPath == "" {
			return "", errors.New("sqlite file URI does not specify a file path")
		}
		if rawPath == ":memory:" {
			return "", errors.New("sqlite :memory: cannot be probed as an existing database")
		}
		fsPath = filepath.FromSlash(rawPath)
	} else {
		// Match OpenSQLStore: plain DSNs split on the first '?' so query params are never part of the path.
		base := strings.SplitN(trimmed, "?", 2)[0]
		if strings.TrimSpace(base) == "" {
			return "", errors.New("sqlite path is empty")
		}
		if base == ":memory:" {
			return "", errors.New("sqlite :memory: cannot be probed as an existing database")
		}
		fsPath = base
	}

	absPath, err := filepath.Abs(fsPath)
	if err != nil {
		return "", errors.New("failed to resolve absolute sqlite database path")
	}
	return filepath.Clean(absPath), nil
}

func readSQLiteHeader(absPath string) ([]byte, error) {
	f, err := os.Open(absPath)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	buf := make([]byte, sqliteHeaderSize)
	n, err := io.ReadFull(f, buf)
	if err != nil && !errors.Is(err, io.ErrUnexpectedEOF) && !errors.Is(err, io.EOF) {
		return nil, err
	}
	return buf[:n], nil
}

func buildReadOnlySQLiteURI(absPath string, immutable bool) string {
	slashPath := filepath.ToSlash(absPath)
	if !strings.HasPrefix(slashPath, "/") {
		slashPath = "/" + slashPath
	}
	u := url.URL{
		Scheme: "file",
		Path:   slashPath,
	}
	params := []string{
		"mode=ro",
		"_pragma=query_only(ON)",
		"_pragma=busy_timeout(2000)",
	}
	if immutable {
		params = append(params, "immutable=1")
	}
	u.RawQuery = strings.Join(params, "&")
	return u.String()
}

func probeExternalReadOnly(ctx context.Context, displayDriver, sqlDriver, dsn string) (string, error) {
	trimmed := strings.TrimSpace(dsn)
	if trimmed == "" {
		return "", fmt.Errorf("%s requires --db-dsn", displayDriver)
	}

	openDSN := trimmed
	if sqlDriver == "mysql" && !strings.Contains(openDSN, "parseTime=") {
		sep := "?"
		if strings.Contains(openDSN, "?") {
			sep = "&"
		}
		openDSN += sep + "parseTime=true&charset=utf8mb4"
	}

	db, err := sql.Open(sqlDriver, openDSN)
	if err != nil {
		return "", fmt.Errorf("%s: failed to initialize driver connection", displayDriver)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)

	if err := db.PingContext(ctx); err != nil {
		return "", fmt.Errorf("%s: read-only connectivity check failed", displayDriver)
	}

	var one int
	if err := db.QueryRowContext(ctx, `SELECT 1`).Scan(&one); err != nil {
		return "", fmt.Errorf("%s: read-only query failed", displayDriver)
	}

	return displayDriver, nil
}
