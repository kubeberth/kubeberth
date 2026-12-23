package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"

	_ "github.com/go-sql-driver/mysql"
	_ "github.com/jackc/pgx/v5/stdlib"
	_ "modernc.org/sqlite"
)

// CurrentSchemaVersion is the monotonically increasing database schema version supported
// by this KubeBerth binary. Opening a database created by a newer schema version fails fast
// to prevent silent data corruption on accidental binary downgrade.
const CurrentSchemaVersion = 2

// SQLStore implements Repository over pure-Go embedded SQLite (default, CGO_ENABLED=0)
// or external PostgreSQL / MySQL for enterprise production scale.
type SQLStore struct {
	db           *sql.DB
	driver       string // sqlite | postgres | mysql
	operationDSN string // Original SQLite DSN for file URI and memory lock scope.
	sqlitePath   string // non-empty for on-disk SQLite files (used for automatic pre-upgrade backups)
}

func OpenSQLStore(driver, dsn string) (*SQLStore, error) {
	driver = strings.ToLower(strings.TrimSpace(driver))
	if driver == "" {
		driver = "sqlite"
	}

	var (
		sqlDriverName string
		sqlitePath    string
	)
	switch driver {
	case "sqlite", "sqlite3":
		driver = "sqlite"
		sqlDriverName = "sqlite"
		if strings.TrimSpace(dsn) == "" {
			dsn = "./data/kubeberth.db"
		}
		if dsn != ":memory:" && !strings.HasPrefix(dsn, "file:") {
			sqlitePath = strings.SplitN(dsn, "?", 2)[0]
			if dir := filepath.Dir(sqlitePath); dir != "" && dir != "." {
				if err := os.MkdirAll(dir, 0o755); err != nil {
					return nil, fmt.Errorf("create sqlite data dir: %w", err)
				}
			}
			// Enable busy timeout and foreign keys via DSN pragma parameters
			if !strings.Contains(dsn, "?") {
				dsn += "?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)"
			}
		}
	case "postgres", "postgresql":
		driver = "postgres"
		sqlDriverName = "pgx"
		if strings.TrimSpace(dsn) == "" {
			return nil, fmt.Errorf("postgres requires --db-dsn")
		}
	case "mysql":
		driver = "mysql"
		sqlDriverName = "mysql"
		if strings.TrimSpace(dsn) == "" {
			return nil, fmt.Errorf("mysql requires --db-dsn")
		}
		if !strings.Contains(dsn, "parseTime=") {
			sep := "?"
			if strings.Contains(dsn, "?") {
				sep = "&"
			}
			dsn += sep + "parseTime=true&charset=utf8mb4"
		}
	default:
		return nil, fmt.Errorf("unsupported db driver %q (use sqlite, postgres, or mysql)", driver)
	}

	db, err := sql.Open(sqlDriverName, dsn)
	if err != nil {
		return nil, fmt.Errorf("open %s db: %w", driver, err)
	}
	if driver == "sqlite" {
		db.SetMaxOpenConns(1) // Serialize SQLite writers cleanly to eliminate SQLITE_BUSY
	} else {
		db.SetMaxOpenConns(25)
		db.SetMaxIdleConns(10)
		db.SetConnMaxLifetime(30 * time.Minute)
	}
	if err := db.Ping(); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("ping %s db: %w", driver, err)
	}

	s := &SQLStore{db: db, driver: driver, sqlitePath: sqlitePath, operationDSN: dsn}
	if err := s.migrate(); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("migrate %s schema: %w", driver, err)
	}
	return s, nil
}

func (s *SQLStore) Close() error       { return s.db.Close() }
func (s *SQLStore) DriverName() string { return s.driver }
func (s *SQLStore) SQLitePath() string { return s.sqlitePath }

// SchemaVersion returns the highest applied migration version recorded in kb_schema_migrations.
func (s *SQLStore) SchemaVersion(ctx context.Context) (int, error) {
	var v sql.NullInt64
	if err := s.queryRow(ctx, `SELECT MAX(version) FROM kb_schema_migrations`).Scan(&v); err != nil {
		return 0, err
	}
	if !v.Valid {
		return 0, nil
	}
	return int(v.Int64), nil
}

// VacuumBackup writes a consistent point-in-time SQLite snapshot to destPath using VACUUM INTO.
func (s *SQLStore) VacuumBackup(ctx context.Context, destPath string) error {
	if s.driver != "sqlite" {
		return fmt.Errorf("VacuumBackup is only supported for sqlite (current driver: %s)", s.driver)
	}
	safeDest := strings.ReplaceAll(destPath, "'", "''")
	_, err := s.db.ExecContext(ctx, fmt.Sprintf(`VACUUM INTO '%s'`, safeDest))
	return err
}

func copyFileStrict(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		return err
	}
	return out.Close()
}

// rebind adapts `?` placeholders to `$1, $2...` for PostgreSQL.
func (s *SQLStore) rebind(query string) string {
	if s.driver != "postgres" {
		return query
	}
	var b strings.Builder
	idx := 1
	for i := 0; i < len(query); i++ {
		if query[i] == '?' {
			b.WriteString(fmt.Sprintf("$%d", idx))
			idx++
		} else {
			b.WriteByte(query[i])
		}
	}
	return b.String()
}

func (s *SQLStore) exec(ctx context.Context, query string, args ...any) (sql.Result, error) {
	return s.db.ExecContext(ctx, s.rebind(query), args...)
}

func (s *SQLStore) queryRow(ctx context.Context, query string, args ...any) *sql.Row {
	return s.db.QueryRowContext(ctx, s.rebind(query), args...)
}

func (s *SQLStore) query(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	return s.db.QueryContext(ctx, s.rebind(query), args...)
}

func (s *SQLStore) migrate() error {
	// 1. Ensure schema version guard table exists before any DDL or data migration.
	if _, err := s.db.Exec(`CREATE TABLE IF NOT EXISTS kb_schema_migrations (
		version INT PRIMARY KEY,
		name VARCHAR(255) NOT NULL,
		applied_at VARCHAR(64) NOT NULL
	)`); err != nil {
		return fmt.Errorf("create kb_schema_migrations: %w", err)
	}

	curVer, err := s.SchemaVersion(context.Background())
	if err != nil {
		return fmt.Errorf("read current schema version: %w", err)
	}
	if curVer > CurrentSchemaVersion {
		return fmt.Errorf("refusing to start: database schema version v%d is newer than this KubeBerth binary (supports up to v%d); upgrade KubeBerth or restore a compatible backup", curVer, CurrentSchemaVersion)
	}

	// 2. Automatic pre-upgrade SQLite backup whenever an existing on-disk database is being migrated.
	if curVer < CurrentSchemaVersion && s.driver == "sqlite" && s.sqlitePath != "" {
		if fi, statErr := os.Stat(s.sqlitePath); statErr == nil && fi.Size() > 0 {
			// Check whether existing tables already contain data (i.e. real upgrade, not brand-new empty DB)
			var tableCount int
			_ = s.db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name LIKE 'kb_%' AND name != 'kb_schema_migrations'`).Scan(&tableCount)
			if tableCount > 0 {
				bakPath := fmt.Sprintf("%s.bak-v%d-%s", s.sqlitePath, curVer, time.Now().UTC().Format("20060102-150405"))
				if err := s.VacuumBackup(context.Background(), bakPath); err != nil {
					// Fallback to direct file copy if VACUUM INTO fails on older state
					if cpErr := copyFileStrict(s.sqlitePath, bakPath); cpErr != nil {
						log.Printf("[store] warning: failed to create pre-upgrade SQLite backup %s: %v", bakPath, cpErr)
					} else {
						_ = os.Chmod(bakPath, 0o600)
						log.Printf("[store] created pre-upgrade SQLite backup before schema v%d -> v%d: %s", curVer, CurrentSchemaVersion, bakPath)
					}
				} else {
					_ = os.Chmod(bakPath, 0o600)
					log.Printf("[store] created pre-upgrade SQLite backup before schema v%d -> v%d: %s", curVer, CurrentSchemaVersion, bakPath)
				}
			}
		}
	}

	textType := "TEXT"
	blobType := "BLOB"
	autoInc := "INTEGER PRIMARY KEY AUTOINCREMENT"
	marketCollation := ""
	if s.driver == "postgres" {
		blobType = "BYTEA"
		autoInc = "BIGSERIAL PRIMARY KEY"
	} else if s.driver == "mysql" {
		textType = "LONGTEXT"
		blobType = "LONGBLOB"
		autoInc = "BIGINT PRIMARY KEY AUTO_INCREMENT"
		// Version identifiers, including SemVer prerelease labels, are case-sensitive.
		marketCollation = " DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin"
	}

	stmts := []string{
		fmt.Sprintf(`CREATE TABLE IF NOT EXISTS kb_teams (
			id VARCHAR(128) PRIMARY KEY,
			name VARCHAR(255) NOT NULL UNIQUE,
			payload %s NOT NULL,
			created_at VARCHAR(64) NOT NULL,
			updated_at VARCHAR(64) NOT NULL
		)`, textType),
		fmt.Sprintf(`CREATE TABLE IF NOT EXISTS kb_members (
			id VARCHAR(128) PRIMARY KEY,
			username VARCHAR(255) NOT NULL UNIQUE,
			team_id VARCHAR(128) NOT NULL,
			can_login INT NOT NULL DEFAULT 0,
			password_hash VARCHAR(255) NOT NULL DEFAULT '',
			payload %s NOT NULL,
			created_at VARCHAR(64) NOT NULL,
			updated_at VARCHAR(64) NOT NULL
		)`, textType),
		`CREATE TABLE IF NOT EXISTS kb_sessions (
			token_hash VARCHAR(128) PRIMARY KEY,
			member_id VARCHAR(128) NOT NULL,
			expires_at VARCHAR(64) NOT NULL
		)`,
		fmt.Sprintf(`CREATE TABLE IF NOT EXISTS kb_clusters (
			id VARCHAR(128) PRIMARY KEY,
			name VARCHAR(255) NOT NULL UNIQUE,
			kubeconfig_raw %s NOT NULL,
			payload %s NOT NULL,
			created_at VARCHAR(64) NOT NULL,
			updated_at VARCHAR(64) NOT NULL
		)`, textType, textType),
		fmt.Sprintf(`CREATE TABLE IF NOT EXISTS kb_spaces (
			id VARCHAR(128) PRIMARY KEY,
			cluster_id VARCHAR(128) NOT NULL,
			team_id VARCHAR(128) NOT NULL,
			namespace VARCHAR(255) NOT NULL,
			payload %s NOT NULL,
			created_at VARCHAR(64) NOT NULL,
			updated_at VARCHAR(64) NOT NULL,
			UNIQUE(cluster_id, namespace)
		)`, textType),
		fmt.Sprintf(`CREATE TABLE IF NOT EXISTS kb_space_snapshots (
			id VARCHAR(128) PRIMARY KEY,
			space_id VARCHAR(128) NOT NULL,
			payload %s NOT NULL,
			manifest_yaml %s NOT NULL,
			created_at VARCHAR(64) NOT NULL
		)`, textType, textType),
		fmt.Sprintf(`CREATE TABLE IF NOT EXISTS kb_registries (
			id VARCHAR(128) PRIMARY KEY,
			name VARCHAR(255) NOT NULL UNIQUE,
			password %s NOT NULL,
			payload %s NOT NULL,
			created_at VARCHAR(64) NOT NULL,
			updated_at VARCHAR(64) NOT NULL
		)`, textType, textType),
		fmt.Sprintf(`CREATE TABLE IF NOT EXISTS kb_builds (
			id VARCHAR(128) PRIMARY KEY,
			space_id VARCHAR(128) NOT NULL,
			payload %s NOT NULL,
			created_at VARCHAR(64) NOT NULL,
			updated_at VARCHAR(64) NOT NULL
		)`, textType),
		fmt.Sprintf(`CREATE TABLE IF NOT EXISTS kb_tokens (
			id VARCHAR(128) PRIMARY KEY,
			token_hash VARCHAR(128) NOT NULL UNIQUE,
			member_id VARCHAR(128) NOT NULL,
			space_id VARCHAR(128) NOT NULL,
			payload %s NOT NULL,
			created_at VARCHAR(64) NOT NULL
		)`, textType),
		fmt.Sprintf(`CREATE TABLE IF NOT EXISTS kb_requests (
			id VARCHAR(128) PRIMARY KEY,
			cluster_id VARCHAR(128) NOT NULL,
			space_id VARCHAR(128) NOT NULL,
			status VARCHAR(32) NOT NULL,
			payload %s NOT NULL,
			created_at VARCHAR(64) NOT NULL,
			updated_at VARCHAR(64) NOT NULL
		)`, textType),
		fmt.Sprintf(`CREATE TABLE IF NOT EXISTS kb_charts (
			id VARCHAR(128) PRIMARY KEY,
			name VARCHAR(255) NOT NULL,
			version VARCHAR(128) NOT NULL,
			payload %s NOT NULL,
			archive_bytes %s,
			created_at VARCHAR(64) NOT NULL
		)`, textType, blobType),
		fmt.Sprintf(`CREATE TABLE IF NOT EXISTS kb_market_versions (
			id VARCHAR(128) PRIMARY KEY,
			team_id VARCHAR(128) NOT NULL,
			name VARCHAR(255) NOT NULL,
			version VARCHAR(255) NOT NULL,
			revision BIGINT NOT NULL,
			payload %s NOT NULL,
			archive_bytes %s NOT NULL,
			created_at VARCHAR(64) NOT NULL,
			UNIQUE (team_id, name, version)
		)%s`, textType, blobType, marketCollation),
		fmt.Sprintf(`CREATE TABLE IF NOT EXISTS kb_market_installs (
			id VARCHAR(128) PRIMARY KEY,
			space_id VARCHAR(128) NOT NULL,
			cluster_id VARCHAR(128) NOT NULL,
			release_name VARCHAR(255) NOT NULL,
			payload %s NOT NULL,
			created_at VARCHAR(64) NOT NULL,
			updated_at VARCHAR(64) NOT NULL,
			UNIQUE (space_id, release_name)
		)%s`, textType, marketCollation),
		fmt.Sprintf(`CREATE TABLE IF NOT EXISTS kb_attributions (
			attr_key VARCHAR(512) PRIMARY KEY,
			cluster_id VARCHAR(128) NOT NULL,
			namespace VARCHAR(255) NOT NULL,
			member_id VARCHAR(128) NOT NULL,
			payload %s NOT NULL,
			updated_at VARCHAR(64) NOT NULL
		)`, textType),
		fmt.Sprintf(`CREATE TABLE IF NOT EXISTS kb_audit_events (
			id %s,
			cluster_id VARCHAR(128) NOT NULL,
			team_id VARCHAR(128) NOT NULL,
			space_id VARCHAR(128) NOT NULL,
			namespace VARCHAR(255) NOT NULL,
			member_id VARCHAR(128) NOT NULL,
			username VARCHAR(255) NOT NULL,
			verb VARCHAR(64) NOT NULL,
			is_exec INT NOT NULL DEFAULT 0,
			payload %s NOT NULL,
			created_at VARCHAR(64) NOT NULL
		)`, autoInc, textType),
		fmt.Sprintf(`CREATE TABLE IF NOT EXISTS kb_plugins (
			id VARCHAR(128) PRIMARY KEY,
			plugin_type VARCHAR(128) NOT NULL,
			secret_token %s NOT NULL,
			payload %s NOT NULL,
			created_at VARCHAR(64) NOT NULL,
			updated_at VARCHAR(64) NOT NULL
		)`, textType, textType),
		fmt.Sprintf(`CREATE TABLE IF NOT EXISTS kb_metric_points (
			id %s,
			cluster_id VARCHAR(128) NOT NULL,
			space_count INT NOT NULL,
			running_pods INT NOT NULL,
			total_pods INT NOT NULL,
			storage_bytes BIGINT NOT NULL,
			cpu_milli BIGINT NOT NULL,
			pending_count INT NOT NULL,
			recorded_at VARCHAR(64) NOT NULL
		)`, autoInc),
		fmt.Sprintf(`CREATE TABLE IF NOT EXISTS kb_release_tracks (
			id VARCHAR(128) PRIMARY KEY,
			team_id VARCHAR(128) NOT NULL,
			payload %s NOT NULL,
			created_at VARCHAR(64) NOT NULL,
			updated_at VARCHAR(64) NOT NULL
		)`, textType),
		fmt.Sprintf(`CREATE TABLE IF NOT EXISTS kb_app_releases (
			id VARCHAR(128) PRIMARY KEY,
			track_id VARCHAR(128) NOT NULL,
			payload %s NOT NULL,
			manifest_yaml %s NOT NULL,
			created_at VARCHAR(64) NOT NULL,
			updated_at VARCHAR(64) NOT NULL
		)`, textType, textType),
		fmt.Sprintf(`CREATE TABLE IF NOT EXISTS kb_space_templates (
			id VARCHAR(128) PRIMARY KEY,
			team_id VARCHAR(128) NOT NULL,
			payload %s NOT NULL,
			created_at VARCHAR(64) NOT NULL,
			updated_at VARCHAR(64) NOT NULL
		)`, textType),
		fmt.Sprintf(`CREATE TABLE IF NOT EXISTS kb_team_invites (
			id VARCHAR(128) PRIMARY KEY,
			code VARCHAR(128) NOT NULL UNIQUE,
			team_id VARCHAR(128) NOT NULL,
			payload %s NOT NULL,
			created_at VARCHAR(64) NOT NULL
		)`, textType),
		fmt.Sprintf(`CREATE TABLE IF NOT EXISTS kb_sso_config (
			id VARCHAR(64) PRIMARY KEY,
			secret %s NOT NULL,
			payload %s NOT NULL,
			updated_at VARCHAR(64) NOT NULL
		)`, textType, textType),
		fmt.Sprintf(`CREATE TABLE IF NOT EXISTS kb_settings (
			k VARCHAR(128) PRIMARY KEY,
			v %s NOT NULL,
			updated_at VARCHAR(64) NOT NULL
		)`, textType),
	}

	for _, stmt := range stmts {
		if _, err := s.db.Exec(stmt); err != nil {
			return fmt.Errorf("exec ddl: %w", err)
		}
	}

	if curVer < 1 {
		if _, err := s.exec(context.Background(),
			`INSERT INTO kb_schema_migrations (version, name, applied_at) VALUES (?, ?, ?)`,
			1, "v1.0.1-baseline-schema", time.Now().UTC().Format(time.RFC3339),
		); err != nil && !isUniqueErr(err) {
			return fmt.Errorf("record schema migration v1: %w", err)
		}
	}
	if curVer < 2 {
		// Existing Charts have no market owner or review. Keep them out of the market.
		if _, err := s.exec(context.Background(),
			`INSERT INTO kb_schema_migrations (version, name, applied_at) VALUES (?, ?, ?)`,
			2, "private-market-versions", time.Now().UTC().Format(time.RFC3339),
		); err != nil && !isUniqueErr(err) {
			return fmt.Errorf("record schema migration v2: %w", err)
		}
	}
	return nil
}

func mustJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

func isUniqueErr(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "unique") || strings.Contains(msg, "duplicate")
}

// --- Teams ---

func (s *SQLStore) CreateTeam(ctx context.Context, t *Team) error {
	now := time.Now().UTC()
	t.CreatedAt = now
	t.UpdatedAt = now
	_, err := s.exec(ctx, `INSERT INTO kb_teams (id, name, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
		t.ID, t.Name, mustJSON(t), now.Format(time.RFC3339Nano), now.Format(time.RFC3339Nano))
	if isUniqueErr(err) {
		return ErrConflict
	}
	return err
}

func (s *SQLStore) UpdateTeam(ctx context.Context, t *Team) error {
	t.UpdatedAt = time.Now().UTC()
	res, err := s.exec(ctx, `UPDATE kb_teams SET name=?, payload=?, updated_at=? WHERE id=?`,
		t.Name, mustJSON(t), t.UpdatedAt.Format(time.RFC3339Nano), t.ID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *SQLStore) GetTeam(ctx context.Context, id string) (*Team, error) {
	var raw string
	if err := s.queryRow(ctx, `SELECT payload FROM kb_teams WHERE id=?`, id).Scan(&raw); err != nil {
		if err == sql.ErrNoRows {
			return nil, ErrNotFound
		}
		return nil, err
	}
	var t Team
	_ = json.Unmarshal([]byte(raw), &t)
	return &t, nil
}

func (s *SQLStore) ListTeams(ctx context.Context) ([]*Team, error) {
	rows, err := s.query(ctx, `SELECT payload FROM kb_teams ORDER BY created_at ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]*Team, 0)
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err == nil {
			var t Team
			_ = json.Unmarshal([]byte(raw), &t)
			out = append(out, &t)
		}
	}
	return out, nil
}

func (s *SQLStore) DeleteTeam(ctx context.Context, id string) error {
	res, err := s.exec(ctx, `DELETE FROM kb_teams WHERE id=?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// --- Members & Sessions ---

func (s *SQLStore) CountLoginMembers(ctx context.Context) (int, error) {
	var cnt int
	err := s.queryRow(ctx, `SELECT COUNT(*) FROM kb_members WHERE can_login=1`).Scan(&cnt)
	return cnt, err
}

func (s *SQLStore) CreateMember(ctx context.Context, m *Member) error {
	now := time.Now().UTC()
	m.CreatedAt = now
	m.UpdatedAt = now
	cl := 0
	if m.CanLogin {
		cl = 1
	}
	_, err := s.exec(ctx, `INSERT INTO kb_members (id, username, team_id, can_login, password_hash, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		m.ID, m.Username, m.TeamID, cl, m.PasswordHash, mustJSON(m), now.Format(time.RFC3339Nano), now.Format(time.RFC3339Nano))
	if isUniqueErr(err) {
		return ErrConflict
	}
	return err
}

func (s *SQLStore) UpdateMember(ctx context.Context, m *Member) error {
	m.UpdatedAt = time.Now().UTC()
	cl := 0
	if m.CanLogin {
		cl = 1
	}
	res, err := s.exec(ctx, `UPDATE kb_members SET team_id=?, can_login=?, password_hash=?, payload=?, updated_at=? WHERE id=?`,
		m.TeamID, cl, m.PasswordHash, mustJSON(m), m.UpdatedAt.Format(time.RFC3339Nano), m.ID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *SQLStore) GetMemberByUsername(ctx context.Context, username string) (*Member, error) {
	var raw, passHash string
	if err := s.queryRow(ctx, `SELECT payload, password_hash FROM kb_members WHERE username=?`, username).Scan(&raw, &passHash); err != nil {
		if err == sql.ErrNoRows {
			return nil, ErrNotFound
		}
		return nil, err
	}
	var m Member
	_ = json.Unmarshal([]byte(raw), &m)
	m.PasswordHash = passHash
	return &m, nil
}

func (s *SQLStore) GetMemberByID(ctx context.Context, id string) (*Member, error) {
	var raw, passHash string
	if err := s.queryRow(ctx, `SELECT payload, password_hash FROM kb_members WHERE id=?`, id).Scan(&raw, &passHash); err != nil {
		if err == sql.ErrNoRows {
			return nil, ErrNotFound
		}
		return nil, err
	}
	var m Member
	_ = json.Unmarshal([]byte(raw), &m)
	m.PasswordHash = passHash
	return &m, nil
}

func (s *SQLStore) ListMembers(ctx context.Context, teamID string) ([]*Member, error) {
	var (
		rows *sql.Rows
		err  error
	)
	if teamID != "" {
		rows, err = s.query(ctx, `SELECT payload FROM kb_members WHERE team_id=? ORDER BY created_at DESC`, teamID)
	} else {
		rows, err = s.query(ctx, `SELECT payload FROM kb_members ORDER BY created_at DESC`)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]*Member, 0)
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err == nil {
			var m Member
			_ = json.Unmarshal([]byte(raw), &m)
			out = append(out, &m)
		}
	}
	return out, nil
}

func (s *SQLStore) DeleteMember(ctx context.Context, id string) error {
	res, err := s.exec(ctx, `DELETE FROM kb_members WHERE id=?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *SQLStore) CreateSession(ctx context.Context, tokenHash, memberID string, expiresAt time.Time) error {
	_, _ = s.exec(ctx, `DELETE FROM kb_sessions WHERE token_hash=?`, tokenHash)
	_, err := s.exec(ctx, `INSERT INTO kb_sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)`,
		tokenHash, memberID, expiresAt.UTC().Format(time.RFC3339Nano))
	return err
}

func (s *SQLStore) GetMemberBySessionHash(ctx context.Context, tokenHash string) (*Member, error) {
	var memberID, expStr string
	if err := s.queryRow(ctx, `SELECT member_id, expires_at FROM kb_sessions WHERE token_hash=?`, tokenHash).Scan(&memberID, &expStr); err != nil {
		if err == sql.ErrNoRows {
			return nil, ErrNotFound
		}
		return nil, err
	}
	if exp, err := time.Parse(time.RFC3339Nano, expStr); err == nil && time.Now().UTC().After(exp) {
		_, _ = s.exec(ctx, `DELETE FROM kb_sessions WHERE token_hash=?`, tokenHash)
		return nil, ErrNotFound
	}
	return s.GetMemberByID(ctx, memberID)
}

func (s *SQLStore) DeleteSession(ctx context.Context, tokenHash string) error {
	_, err := s.exec(ctx, `DELETE FROM kb_sessions WHERE token_hash=?`, tokenHash)
	return err
}

// --- Clusters ---

func (s *SQLStore) CreateCluster(ctx context.Context, c *Cluster) error {
	now := time.Now().UTC()
	c.CreatedAt = now
	c.UpdatedAt = now
	if c.PoolConfig.NodePortStart == 0 {
		c.PoolConfig = DefaultClusterPoolConfig()
	}
	_, err := s.exec(ctx, `INSERT INTO kb_clusters (id, name, kubeconfig_raw, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
		c.ID, c.Name, EncryptSecret(c.KubeconfigRaw), mustJSON(c), now.Format(time.RFC3339Nano), now.Format(time.RFC3339Nano))
	if isUniqueErr(err) {
		return ErrConflict
	}
	return err
}

func (s *SQLStore) UpdateClusterMeta(ctx context.Context, c *Cluster) error {
	c.UpdatedAt = time.Now().UTC()
	res, err := s.exec(ctx, `UPDATE kb_clusters SET name=?, payload=?, updated_at=? WHERE id=?`,
		c.Name, mustJSON(c), c.UpdatedAt.Format(time.RFC3339Nano), c.ID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *SQLStore) GetCluster(ctx context.Context, id string) (*Cluster, error) {
	var raw, kc string
	if err := s.queryRow(ctx, `SELECT payload, kubeconfig_raw FROM kb_clusters WHERE id=?`, id).Scan(&raw, &kc); err != nil {
		if err == sql.ErrNoRows {
			return nil, ErrNotFound
		}
		return nil, err
	}
	var c Cluster
	_ = json.Unmarshal([]byte(raw), &c)
	c.KubeconfigRaw = DecryptSecret(kc)
	if c.PoolConfig.NodePortStart == 0 {
		c.PoolConfig = DefaultClusterPoolConfig()
	}
	return &c, nil
}

func (s *SQLStore) ListClusters(ctx context.Context) ([]*Cluster, error) {
	rows, err := s.query(ctx, `SELECT payload, kubeconfig_raw FROM kb_clusters ORDER BY created_at DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]*Cluster, 0)
	for rows.Next() {
		var raw, kc string
		if err := rows.Scan(&raw, &kc); err == nil {
			var c Cluster
			_ = json.Unmarshal([]byte(raw), &c)
			c.KubeconfigRaw = DecryptSecret(kc)
			if c.PoolConfig.NodePortStart == 0 {
				c.PoolConfig = DefaultClusterPoolConfig()
			}
			out = append(out, &c)
		}
	}
	return out, nil
}

func (s *SQLStore) DeleteCluster(ctx context.Context, id string) error {
	res, err := s.exec(ctx, `DELETE FROM kb_clusters WHERE id=?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// --- Spaces ---

func (s *SQLStore) CreateSpace(ctx context.Context, sp *Space) error {
	now := time.Now().UTC()
	sp.CreatedAt = now
	sp.UpdatedAt = now
	_, err := s.exec(ctx, `INSERT INTO kb_spaces (id, cluster_id, team_id, namespace, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		sp.ID, sp.ClusterID, sp.TeamID, sp.Namespace, mustJSON(sp), now.Format(time.RFC3339Nano), now.Format(time.RFC3339Nano))
	if isUniqueErr(err) {
		return ErrConflict
	}
	return err
}

func (s *SQLStore) UpdateSpace(ctx context.Context, sp *Space) error {
	sp.UpdatedAt = time.Now().UTC()
	res, err := s.exec(ctx, `UPDATE kb_spaces SET team_id=?, payload=?, updated_at=? WHERE id=?`,
		sp.TeamID, mustJSON(sp), sp.UpdatedAt.Format(time.RFC3339Nano), sp.ID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *SQLStore) GetSpace(ctx context.Context, id string) (*Space, error) {
	var raw string
	if err := s.queryRow(ctx, `SELECT payload FROM kb_spaces WHERE id=?`, id).Scan(&raw); err != nil {
		if err == sql.ErrNoRows {
			return nil, ErrNotFound
		}
		return nil, err
	}
	var sp Space
	_ = json.Unmarshal([]byte(raw), &sp)
	return &sp, nil
}

func (s *SQLStore) ListSpaces(ctx context.Context, clusterID, teamID string) ([]*Space, error) {
	var conds []string
	var args []any
	if clusterID != "" {
		conds = append(conds, "cluster_id=?")
		args = append(args, clusterID)
	}
	if teamID != "" {
		conds = append(conds, "team_id=?")
		args = append(args, teamID)
	}
	q := `SELECT payload FROM kb_spaces`
	if len(conds) > 0 {
		q += ` WHERE ` + strings.Join(conds, " AND ")
	}
	q += ` ORDER BY created_at DESC`
	rows, err := s.query(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]*Space, 0)
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err == nil {
			var sp Space
			_ = json.Unmarshal([]byte(raw), &sp)
			out = append(out, &sp)
		}
	}
	return out, nil
}

func (s *SQLStore) DeleteSpace(ctx context.Context, id string) error {
	res, err := s.exec(ctx, `DELETE FROM kb_spaces WHERE id=?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// --- Space Snapshots ---

func (s *SQLStore) CreateSpaceSnapshot(ctx context.Context, snap *SpaceSnapshot) error {
	snap.CreatedAt = time.Now().UTC()
	meta := *snap
	meta.ManifestYAML = ""
	_, err := s.exec(ctx, `INSERT INTO kb_space_snapshots (id, space_id, payload, manifest_yaml, created_at) VALUES (?, ?, ?, ?, ?)`,
		snap.ID, snap.SpaceID, mustJSON(&meta), snap.ManifestYAML, snap.CreatedAt.Format(time.RFC3339Nano))
	return err
}

func (s *SQLStore) GetSpaceSnapshot(ctx context.Context, id string) (*SpaceSnapshot, error) {
	var raw, yml string
	if err := s.queryRow(ctx, `SELECT payload, manifest_yaml FROM kb_space_snapshots WHERE id=?`, id).Scan(&raw, &yml); err != nil {
		if err == sql.ErrNoRows {
			return nil, ErrNotFound
		}
		return nil, err
	}
	var snap SpaceSnapshot
	_ = json.Unmarshal([]byte(raw), &snap)
	snap.ManifestYAML = yml
	return &snap, nil
}

func (s *SQLStore) ListSpaceSnapshots(ctx context.Context, spaceID string) ([]*SpaceSnapshot, error) {
	rows, err := s.query(ctx, `SELECT payload FROM kb_space_snapshots WHERE space_id=? ORDER BY created_at DESC`, spaceID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]*SpaceSnapshot, 0)
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err == nil {
			var snap SpaceSnapshot
			_ = json.Unmarshal([]byte(raw), &snap)
			out = append(out, &snap)
		}
	}
	return out, nil
}

func (s *SQLStore) DeleteSpaceSnapshot(ctx context.Context, id string) error {
	res, err := s.exec(ctx, `DELETE FROM kb_space_snapshots WHERE id=?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// --- Container Registries ---

func (s *SQLStore) CreateRegistry(ctx context.Context, reg *RegistryConfig) error {
	now := time.Now().UTC()
	reg.CreatedAt = now
	reg.UpdatedAt = now
	reg.HasAuth = reg.Username != "" || reg.Password != ""
	_, err := s.exec(ctx, `INSERT INTO kb_registries (id, name, password, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
		reg.ID, reg.Name, EncryptSecret(reg.Password), mustJSON(reg), now.Format(time.RFC3339Nano), now.Format(time.RFC3339Nano))
	if isUniqueErr(err) {
		return ErrConflict
	}
	return err
}

func (s *SQLStore) UpdateRegistry(ctx context.Context, reg *RegistryConfig) error {
	reg.UpdatedAt = time.Now().UTC()
	reg.HasAuth = reg.Username != "" || reg.Password != ""
	res, err := s.exec(ctx, `UPDATE kb_registries SET name=?, password=?, payload=?, updated_at=? WHERE id=?`,
		reg.Name, EncryptSecret(reg.Password), mustJSON(reg), reg.UpdatedAt.Format(time.RFC3339Nano), reg.ID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *SQLStore) GetRegistry(ctx context.Context, id string) (*RegistryConfig, error) {
	var raw, pass string
	if err := s.queryRow(ctx, `SELECT payload, password FROM kb_registries WHERE id=?`, id).Scan(&raw, &pass); err != nil {
		if err == sql.ErrNoRows {
			return nil, ErrNotFound
		}
		return nil, err
	}
	var reg RegistryConfig
	_ = json.Unmarshal([]byte(raw), &reg)
	reg.Password = DecryptSecret(pass)
	return &reg, nil
}

func (s *SQLStore) ListRegistries(ctx context.Context) ([]*RegistryConfig, error) {
	rows, err := s.query(ctx, `SELECT payload, password FROM kb_registries ORDER BY created_at DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]*RegistryConfig, 0)
	for rows.Next() {
		var raw, pass string
		if err := rows.Scan(&raw, &pass); err == nil {
			var reg RegistryConfig
			_ = json.Unmarshal([]byte(raw), &reg)
			reg.Password = DecryptSecret(pass)
			out = append(out, &reg)
		}
	}
	return out, nil
}

func (s *SQLStore) DeleteRegistry(ctx context.Context, id string) error {
	res, err := s.exec(ctx, `DELETE FROM kb_registries WHERE id=?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// --- Source Builds ---

func (s *SQLStore) CreateBuild(ctx context.Context, b *BuildRecord) error {
	now := time.Now().UTC()
	b.CreatedAt = now
	b.UpdatedAt = now
	_, err := s.exec(ctx, `INSERT INTO kb_builds (id, space_id, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
		b.ID, b.SpaceID, mustJSON(b), now.Format(time.RFC3339Nano), now.Format(time.RFC3339Nano))
	return err
}

func (s *SQLStore) UpdateBuild(ctx context.Context, b *BuildRecord) error {
	b.UpdatedAt = time.Now().UTC()
	res, err := s.exec(ctx, `UPDATE kb_builds SET payload=?, updated_at=? WHERE id=?`,
		mustJSON(b), b.UpdatedAt.Format(time.RFC3339Nano), b.ID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *SQLStore) GetBuild(ctx context.Context, id string) (*BuildRecord, error) {
	var raw string
	if err := s.queryRow(ctx, `SELECT payload FROM kb_builds WHERE id=?`, id).Scan(&raw); err != nil {
		if err == sql.ErrNoRows {
			return nil, ErrNotFound
		}
		return nil, err
	}
	var b BuildRecord
	_ = json.Unmarshal([]byte(raw), &b)
	return &b, nil
}

func (s *SQLStore) ListBuilds(ctx context.Context, spaceID string) ([]*BuildRecord, error) {
	var (
		rows *sql.Rows
		err  error
	)
	if spaceID != "" {
		rows, err = s.query(ctx, `SELECT payload FROM kb_builds WHERE space_id=? ORDER BY created_at DESC LIMIT 100`, spaceID)
	} else {
		rows, err = s.query(ctx, `SELECT payload FROM kb_builds ORDER BY created_at DESC LIMIT 100`)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]*BuildRecord, 0)
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err == nil {
			var b BuildRecord
			_ = json.Unmarshal([]byte(raw), &b)
			out = append(out, &b)
		}
	}
	return out, nil
}

// --- Kubeconfig Tokens ---

const insertGrant = `INSERT INTO kb_tokens (id, token_hash, member_id, space_id, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)`

func (s *SQLStore) CreateKubeconfigToken(ctx context.Context, t *KubeconfigToken) error {
	t.CreatedAt = time.Now().UTC()
	_, err := s.exec(ctx, insertGrant,
		t.ID, t.TokenHash, t.MemberID, t.SpaceID, mustJSON(t), t.CreatedAt.Format(time.RFC3339Nano))
	return err
}

func (s *SQLStore) GetKubeconfigToken(ctx context.Context, id string) (*KubeconfigToken, error) {
	t, _, err := s.grantSnapshot(ctx, id)
	return t, err
}

func (s *SQLStore) GetKubeconfigTokenByHash(ctx context.Context, tokenHash string) (*KubeconfigToken, error) {
	var raw string
	if err := s.queryRow(ctx, `SELECT payload FROM kb_tokens WHERE token_hash=?`, tokenHash).Scan(&raw); err != nil {
		if err == sql.ErrNoRows {
			return nil, ErrNotFound
		}
		return nil, err
	}
	var t KubeconfigToken
	_ = json.Unmarshal([]byte(raw), &t)
	t.TokenHash = tokenHash
	return &t, nil
}

func (s *SQLStore) ListKubeconfigTokens(ctx context.Context, memberID, spaceID string) ([]*KubeconfigToken, error) {
	var conds []string
	var args []any
	if memberID != "" {
		conds = append(conds, "member_id=?")
		args = append(args, memberID)
	}
	if spaceID != "" {
		conds = append(conds, "space_id=?")
		args = append(args, spaceID)
	}
	q := `SELECT payload FROM kb_tokens`
	if len(conds) > 0 {
		q += ` WHERE ` + strings.Join(conds, " AND ")
	}
	q += ` ORDER BY created_at DESC`
	rows, err := s.query(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]*KubeconfigToken, 0)
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err == nil {
			var t KubeconfigToken
			_ = json.Unmarshal([]byte(raw), &t)
			out = append(out, &t)
		}
	}
	return out, nil
}

func (s *SQLStore) UpdateKubeconfigTokenPermissions(ctx context.Context, id string, perms Permissions) error {
	return s.updateGrant(ctx, id, func(g *KubeconfigToken) error {
		if g.Revoked || g.ExpiredAt(time.Now()) {
			return ErrConflict
		}
		g.Permissions = perms
		return nil
	})
}
func (s *SQLStore) RevokeKubeconfigToken(ctx context.Context, id string) error {
	return s.updateGrant(ctx, id, func(g *KubeconfigToken) error { g.Revoked = true; return nil })
}
func (s *SQLStore) TouchKubeconfigToken(ctx context.Context, id string) error {
	return s.updateGrant(ctx, id, func(g *KubeconfigToken) error {
		if g.Revoked || g.ExpiredAt(time.Now()) {
			return ErrConflict
		}
		now := time.Now().UTC()
		g.LastUsedAt = &now
		return nil
	})
}

// --- Resource Requests ---

func (s *SQLStore) CreateResourceRequest(ctx context.Context, r *ResourceRequest) error {
	now := time.Now().UTC()
	r.CreatedAt = now
	r.UpdatedAt = now
	_, err := s.exec(ctx, `INSERT INTO kb_requests (id, cluster_id, space_id, status, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		r.ID, r.ClusterID, r.SpaceID, r.Status, mustJSON(r), now.Format(time.RFC3339Nano), now.Format(time.RFC3339Nano))
	return err
}

func (s *SQLStore) UpdateResourceRequest(ctx context.Context, r *ResourceRequest) error {
	r.UpdatedAt = time.Now().UTC()
	res, err := s.exec(ctx, `UPDATE kb_requests SET status=?, payload=?, updated_at=? WHERE id=?`,
		r.Status, mustJSON(r), r.UpdatedAt.Format(time.RFC3339Nano), r.ID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *SQLStore) GetResourceRequest(ctx context.Context, id string) (*ResourceRequest, error) {
	var raw string
	if err := s.queryRow(ctx, `SELECT payload FROM kb_requests WHERE id=?`, id).Scan(&raw); err != nil {
		if err == sql.ErrNoRows {
			return nil, ErrNotFound
		}
		return nil, err
	}
	var r ResourceRequest
	_ = json.Unmarshal([]byte(raw), &r)
	return &r, nil
}

func (s *SQLStore) ListResourceRequests(ctx context.Context, clusterID, spaceID, status string) ([]*ResourceRequest, error) {
	var conds []string
	var args []any
	if clusterID != "" {
		conds = append(conds, "cluster_id=?")
		args = append(args, clusterID)
	}
	if spaceID != "" {
		conds = append(conds, "space_id=?")
		args = append(args, spaceID)
	}
	if status != "" {
		conds = append(conds, "status=?")
		args = append(args, status)
	}
	q := `SELECT payload FROM kb_requests`
	if len(conds) > 0 {
		q += ` WHERE ` + strings.Join(conds, " AND ")
	}
	q += ` ORDER BY created_at DESC`
	rows, err := s.query(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]*ResourceRequest, 0)
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err == nil {
			var r ResourceRequest
			_ = json.Unmarshal([]byte(raw), &r)
			out = append(out, &r)
		}
	}
	return out, nil
}

func (s *SQLStore) DeleteResourceRequest(ctx context.Context, id string) error {
	res, err := s.exec(ctx, `DELETE FROM kb_requests WHERE id=?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// --- Chart Catalog ---

func (s *SQLStore) CreateChartRecord(ctx context.Context, ch *ChartRecord) error {
	ch.CreatedAt = time.Now().UTC()
	_, err := s.exec(ctx, `INSERT INTO kb_charts (id, name, version, payload, archive_bytes, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
		ch.ID, ch.Name, ch.Version, mustJSON(ch), ch.ArchiveBytes, ch.CreatedAt.Format(time.RFC3339Nano))
	return err
}

func (s *SQLStore) GetChartRecord(ctx context.Context, id string, withArchive bool) (*ChartRecord, error) {
	var raw string
	var blob []byte
	var err error
	if withArchive {
		err = s.queryRow(ctx, `SELECT payload, archive_bytes FROM kb_charts WHERE id=?`, id).Scan(&raw, &blob)
	} else {
		err = s.queryRow(ctx, `SELECT payload FROM kb_charts WHERE id=?`, id).Scan(&raw)
	}
	if err != nil {
		if err == sql.ErrNoRows {
			return nil, ErrNotFound
		}
		return nil, err
	}
	var ch ChartRecord
	_ = json.Unmarshal([]byte(raw), &ch)
	ch.ArchiveBytes = blob
	return &ch, nil
}

func (s *SQLStore) ListChartRecords(ctx context.Context, name string) ([]*ChartRecord, error) {
	var (
		rows *sql.Rows
		err  error
	)
	if name != "" {
		rows, err = s.query(ctx, `SELECT payload FROM kb_charts WHERE name=? ORDER BY created_at DESC`, name)
	} else {
		rows, err = s.query(ctx, `SELECT payload FROM kb_charts ORDER BY created_at DESC`)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]*ChartRecord, 0)
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err == nil {
			var ch ChartRecord
			_ = json.Unmarshal([]byte(raw), &ch)
			out = append(out, &ch)
		}
	}
	return out, nil
}

func (s *SQLStore) DeleteChartRecord(ctx context.Context, id string) error {
	res, err := s.exec(ctx, `DELETE FROM kb_charts WHERE id=?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// --- Resource Attributions ---

func (s *SQLStore) UpsertResourceAttribution(ctx context.Context, a *ResourceAttribution) error {
	key := fmt.Sprintf("%s/%s/%s/%s/%s", a.ClusterID, a.Namespace, a.APIGroup, a.Resource, a.Name)
	now := time.Now().UTC()
	var prevRaw string
	if err := s.queryRow(ctx, `SELECT payload FROM kb_attributions WHERE attr_key=?`, key).Scan(&prevRaw); err == nil {
		var prev ResourceAttribution
		_ = json.Unmarshal([]byte(prevRaw), &prev)
		a.CreatedByUserID = prev.CreatedByUserID
		a.CreatedByUser = prev.CreatedByUser
		a.CreatedByTokenID = prev.CreatedByTokenID
		a.CreatedAt = prev.CreatedAt
		a.UpdatedAt = now
		_, err = s.exec(ctx, `UPDATE kb_attributions SET payload=?, updated_at=? WHERE attr_key=?`,
			mustJSON(a), now.Format(time.RFC3339Nano), key)
		return err
	}
	a.CreatedAt = now
	a.UpdatedAt = now
	_, err := s.exec(ctx, `INSERT INTO kb_attributions (attr_key, cluster_id, namespace, member_id, payload, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
		key, a.ClusterID, a.Namespace, a.CreatedByUserID, mustJSON(a), now.Format(time.RFC3339Nano))
	return err
}

func (s *SQLStore) DeleteResourceAttribution(ctx context.Context, clusterID, namespace, apiGroup, resource, name string) error {
	key := fmt.Sprintf("%s/%s/%s/%s/%s", clusterID, namespace, apiGroup, resource, name)
	_, err := s.exec(ctx, `DELETE FROM kb_attributions WHERE attr_key=?`, key)
	return err
}

func (s *SQLStore) ListResourceAttributions(ctx context.Context, clusterID, namespace, memberID string) ([]*ResourceAttribution, error) {
	var conds []string
	var args []any
	if clusterID != "" {
		conds = append(conds, "cluster_id=?")
		args = append(args, clusterID)
	}
	if namespace != "" {
		conds = append(conds, "namespace=?")
		args = append(args, namespace)
	}
	if memberID != "" {
		conds = append(conds, "member_id=?")
		args = append(args, memberID)
	}
	q := `SELECT payload FROM kb_attributions`
	if len(conds) > 0 {
		q += ` WHERE ` + strings.Join(conds, " AND ")
	}
	rows, err := s.query(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]*ResourceAttribution, 0)
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err == nil {
			var a ResourceAttribution
			_ = json.Unmarshal([]byte(raw), &a)
			out = append(out, &a)
		}
	}
	return out, nil
}

// --- Unlimited Audit Events ---

func (s *SQLStore) RecordAuditEvent(ctx context.Context, e *AuditEvent) error {
	e.CreatedAt = time.Now().UTC()
	ex := 0
	if e.IsExec {
		ex = 1
	}
	res, err := s.exec(ctx, `INSERT INTO kb_audit_events (cluster_id, team_id, space_id, namespace, member_id, username, verb, is_exec, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		e.ClusterID, e.TeamID, e.SpaceID, e.Namespace, e.MemberID, e.Username, e.Verb, ex, mustJSON(e), e.CreatedAt.Format(time.RFC3339Nano))
	if err == nil {
		if id, err := res.LastInsertId(); err == nil && id > 0 {
			e.ID = id
		}
	}
	return err
}

func (s *SQLStore) ListAuditEvents(ctx context.Context, f AuditFilter) ([]*AuditEvent, error) {
	limit := f.Limit
	if limit <= 0 || limit > 1000 {
		limit = 200
	}
	var conds []string
	var args []any
	if f.ClusterID != "" {
		conds = append(conds, "cluster_id=?")
		args = append(args, f.ClusterID)
	}
	if f.TeamID != "" {
		conds = append(conds, "team_id=?")
		args = append(args, f.TeamID)
	}
	if f.SpaceID != "" {
		conds = append(conds, "space_id=?")
		args = append(args, f.SpaceID)
	}
	if f.Namespace != "" {
		conds = append(conds, "namespace=?")
		args = append(args, f.Namespace)
	}
	if f.MemberID != "" {
		conds = append(conds, "member_id=?")
		args = append(args, f.MemberID)
	}
	if uq := strings.TrimSpace(f.Username); uq != "" || len(f.Usernames) > 0 {
		var uConds []string
		if uq != "" {
			uConds = append(uConds, "LOWER(username) LIKE ?")
			args = append(args, "%"+strings.ToLower(uq)+"%")
		}
		if len(f.Usernames) > 0 {
			placeholders := make([]string, len(f.Usernames))
			for i, name := range f.Usernames {
				placeholders[i] = "?"
				args = append(args, name)
			}
			uConds = append(uConds, "username IN ("+strings.Join(placeholders, ",")+")")
		}
		conds = append(conds, "("+strings.Join(uConds, " OR ")+")")
	}
	if f.Verb != "" {
		conds = append(conds, "verb=?")
		args = append(args, f.Verb)
	}
	if f.OnlyExec {
		conds = append(conds, "is_exec=1")
	}
	q := `SELECT id, payload FROM kb_audit_events`
	if len(conds) > 0 {
		q += ` WHERE ` + strings.Join(conds, " AND ")
	}
	q += ` ORDER BY id DESC`
	if f.TaskID == "" && f.TokenID == "" && !f.OnlyDenied {
		q += fmt.Sprintf(` LIMIT %d`, limit)
	}
	rows, err := s.query(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]*AuditEvent, 0)
	for rows.Next() {
		var id int64
		var raw string
		if err := rows.Scan(&id, &raw); err == nil {
			var ev AuditEvent
			_ = json.Unmarshal([]byte(raw), &ev)
			ev.ID = id
			if f.TokenID != "" && ev.TokenID != f.TokenID {
				continue
			}
			if f.TaskID != "" && ev.TaskID != f.TaskID {
				continue
			}
			if f.OnlyDenied && !ev.Denied {
				continue
			}
			out = append(out, &ev)
			if len(out) >= limit {
				break
			}
		}
	}
	return out, nil
}

// --- Plugins ---

func (s *SQLStore) CreatePlugin(ctx context.Context, p *Plugin) error {
	now := time.Now().UTC()
	p.CreatedAt = now
	p.UpdatedAt = now
	p.HasSecret = p.SecretToken != ""
	_, err := s.exec(ctx, `INSERT INTO kb_plugins (id, plugin_type, secret_token, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
		p.ID, p.Type, EncryptSecret(p.SecretToken), mustJSON(p), now.Format(time.RFC3339Nano), now.Format(time.RFC3339Nano))
	return err
}

func (s *SQLStore) UpdatePlugin(ctx context.Context, p *Plugin) error {
	p.UpdatedAt = time.Now().UTC()
	p.HasSecret = p.SecretToken != ""
	res, err := s.exec(ctx, `UPDATE kb_plugins SET plugin_type=?, secret_token=?, payload=?, updated_at=? WHERE id=?`,
		p.Type, EncryptSecret(p.SecretToken), mustJSON(p), p.UpdatedAt.Format(time.RFC3339Nano), p.ID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *SQLStore) GetPlugin(ctx context.Context, id string) (*Plugin, error) {
	var raw, sec string
	if err := s.queryRow(ctx, `SELECT payload, secret_token FROM kb_plugins WHERE id=?`, id).Scan(&raw, &sec); err != nil {
		if err == sql.ErrNoRows {
			return nil, ErrNotFound
		}
		return nil, err
	}
	var p Plugin
	_ = json.Unmarshal([]byte(raw), &p)
	p.SecretToken = DecryptSecret(sec)
	p.HasSecret = p.SecretToken != ""
	return &p, nil
}

func (s *SQLStore) ListPlugins(ctx context.Context, pluginType string) ([]*Plugin, error) {
	var (
		rows *sql.Rows
		err  error
	)
	if pluginType != "" {
		rows, err = s.query(ctx, `SELECT payload, secret_token FROM kb_plugins WHERE plugin_type=? ORDER BY created_at DESC`, pluginType)
	} else {
		rows, err = s.query(ctx, `SELECT payload, secret_token FROM kb_plugins ORDER BY created_at DESC`)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]*Plugin, 0)
	for rows.Next() {
		var raw, sec string
		if err := rows.Scan(&raw, &sec); err == nil {
			var p Plugin
			_ = json.Unmarshal([]byte(raw), &p)
			p.SecretToken = DecryptSecret(sec)
			p.HasSecret = p.SecretToken != ""
			out = append(out, &p)
		}
	}
	return out, nil
}

func (s *SQLStore) DeletePlugin(ctx context.Context, id string) error {
	res, err := s.exec(ctx, `DELETE FROM kb_plugins WHERE id=?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *SQLStore) RecordMetricPoint(ctx context.Context, mp *MetricPoint) error {
	if mp.RecordedAt.IsZero() {
		mp.RecordedAt = time.Now().UTC()
	}
	_, err := s.exec(ctx,
		`INSERT INTO kb_metric_points (cluster_id, space_count, running_pods, total_pods, storage_bytes, cpu_milli, pending_count, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		mp.ClusterID, mp.SpaceCount, mp.RunningPods, mp.TotalPods, mp.StorageBytes, mp.CPUMilli, mp.PendingCount, mp.RecordedAt.Format(time.RFC3339Nano),
	)
	if err != nil {
		return err
	}
	// Keep table compact: retain latest 500 points per cluster key
	_, _ = s.exec(ctx, `DELETE FROM kb_metric_points WHERE cluster_id=? AND id NOT IN (SELECT id FROM kb_metric_points WHERE cluster_id=? ORDER BY id DESC LIMIT 500)`, mp.ClusterID, mp.ClusterID)
	return nil
}

func (s *SQLStore) ListMetricPoints(ctx context.Context, clusterID string, limit int) ([]*MetricPoint, error) {
	if limit <= 0 || limit > 200 {
		limit = 24
	}
	rows, err := s.query(ctx,
		`SELECT id, cluster_id, space_count, running_pods, total_pods, storage_bytes, cpu_milli, pending_count, recorded_at FROM kb_metric_points WHERE cluster_id=? ORDER BY id DESC LIMIT ?`,
		clusterID, limit,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]*MetricPoint, 0)
	for rows.Next() {
		var mp MetricPoint
		var rec string
		if err := rows.Scan(&mp.ID, &mp.ClusterID, &mp.SpaceCount, &mp.RunningPods, &mp.TotalPods, &mp.StorageBytes, &mp.CPUMilli, &mp.PendingCount, &rec); err == nil {
			if ts, err := time.Parse(time.RFC3339Nano, rec); err == nil {
				mp.RecordedAt = ts
			}
			out = append(out, &mp)
		}
	}
	// Reverse to chronological order (oldest -> newest)
	for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
		out[i], out[j] = out[j], out[i]
	}
	return out, nil
}

func (s *SQLStore) DeleteSessionsByMemberID(ctx context.Context, memberID string) error {
	_, err := s.exec(ctx, `DELETE FROM kb_sessions WHERE member_id=?`, memberID)
	return err
}

// --- v0.3 Release Tracks & App Releases ---

func (s *SQLStore) CreateReleaseTrack(ctx context.Context, tr *ReleaseTrack) error {
	now := time.Now().UTC()
	if tr.CreatedAt.IsZero() {
		tr.CreatedAt = now
	}
	tr.UpdatedAt = now
	_, err := s.exec(ctx, `INSERT INTO kb_release_tracks (id, team_id, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
		tr.ID, tr.TeamID, mustJSON(tr), tr.CreatedAt.Format(time.RFC3339Nano), tr.UpdatedAt.Format(time.RFC3339Nano))
	return err
}

func (s *SQLStore) UpdateReleaseTrack(ctx context.Context, tr *ReleaseTrack) error {
	tr.UpdatedAt = time.Now().UTC()
	res, err := s.exec(ctx, `UPDATE kb_release_tracks SET team_id=?, payload=?, updated_at=? WHERE id=?`,
		tr.TeamID, mustJSON(tr), tr.UpdatedAt.Format(time.RFC3339Nano), tr.ID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *SQLStore) GetReleaseTrack(ctx context.Context, id string) (*ReleaseTrack, error) {
	var raw string
	if err := s.queryRow(ctx, `SELECT payload FROM kb_release_tracks WHERE id=?`, id).Scan(&raw); err != nil {
		if err == sql.ErrNoRows {
			return nil, ErrNotFound
		}
		return nil, err
	}
	var tr ReleaseTrack
	_ = json.Unmarshal([]byte(raw), &tr)
	return &tr, nil
}

func (s *SQLStore) ListReleaseTracks(ctx context.Context, teamID string) ([]*ReleaseTrack, error) {
	var (
		rows *sql.Rows
		err  error
	)
	if teamID != "" {
		rows, err = s.query(ctx, `SELECT payload FROM kb_release_tracks WHERE team_id=? ORDER BY created_at DESC`, teamID)
	} else {
		rows, err = s.query(ctx, `SELECT payload FROM kb_release_tracks ORDER BY created_at DESC`)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]*ReleaseTrack, 0)
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err == nil {
			var tr ReleaseTrack
			_ = json.Unmarshal([]byte(raw), &tr)
			out = append(out, &tr)
		}
	}
	return out, nil
}

func (s *SQLStore) DeleteReleaseTrack(ctx context.Context, id string) error {
	_, _ = s.exec(ctx, `DELETE FROM kb_app_releases WHERE track_id=?`, id)
	res, err := s.exec(ctx, `DELETE FROM kb_release_tracks WHERE id=?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *SQLStore) CreateAppRelease(ctx context.Context, rel *AppRelease) error {
	now := time.Now().UTC()
	if rel.CreatedAt.IsZero() {
		rel.CreatedAt = now
	}
	rel.UpdatedAt = now
	cp := *rel
	cp.ManifestYAML = ""
	_, err := s.exec(ctx, `INSERT INTO kb_app_releases (id, track_id, payload, manifest_yaml, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
		rel.ID, rel.TrackID, mustJSON(&cp), rel.ManifestYAML, rel.CreatedAt.Format(time.RFC3339Nano), rel.UpdatedAt.Format(time.RFC3339Nano))
	return err
}

func (s *SQLStore) UpdateAppRelease(ctx context.Context, rel *AppRelease) error {
	rel.UpdatedAt = time.Now().UTC()
	cp := *rel
	cp.ManifestYAML = ""
	res, err := s.exec(ctx, `UPDATE kb_app_releases SET payload=?, updated_at=? WHERE id=?`,
		mustJSON(&cp), rel.UpdatedAt.Format(time.RFC3339Nano), rel.ID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *SQLStore) GetAppRelease(ctx context.Context, id string) (*AppRelease, error) {
	var raw, yml string
	if err := s.queryRow(ctx, `SELECT payload, manifest_yaml FROM kb_app_releases WHERE id=?`, id).Scan(&raw, &yml); err != nil {
		if err == sql.ErrNoRows {
			return nil, ErrNotFound
		}
		return nil, err
	}
	var rel AppRelease
	_ = json.Unmarshal([]byte(raw), &rel)
	rel.ManifestYAML = yml
	return &rel, nil
}

func (s *SQLStore) ListAppReleases(ctx context.Context, trackID string) ([]*AppRelease, error) {
	var (
		rows *sql.Rows
		err  error
	)
	if trackID != "" {
		rows, err = s.query(ctx, `SELECT payload FROM kb_app_releases WHERE track_id=? ORDER BY created_at DESC`, trackID)
	} else {
		rows, err = s.query(ctx, `SELECT payload FROM kb_app_releases ORDER BY created_at DESC`)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]*AppRelease, 0)
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err == nil {
			var rel AppRelease
			_ = json.Unmarshal([]byte(raw), &rel)
			out = append(out, &rel)
		}
	}
	return out, nil
}

// --- v0.3 Space Templates, Team Invites & SSO Config ---

func (s *SQLStore) CreateSpaceTemplate(ctx context.Context, tpl *SpaceTemplate) error {
	now := time.Now().UTC()
	if tpl.CreatedAt.IsZero() {
		tpl.CreatedAt = now
	}
	tpl.UpdatedAt = now
	_, err := s.exec(ctx, `INSERT INTO kb_space_templates (id, team_id, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
		tpl.ID, tpl.TeamID, mustJSON(tpl), tpl.CreatedAt.Format(time.RFC3339Nano), tpl.UpdatedAt.Format(time.RFC3339Nano))
	return err
}

func (s *SQLStore) UpdateSpaceTemplate(ctx context.Context, tpl *SpaceTemplate) error {
	tpl.UpdatedAt = time.Now().UTC()
	res, err := s.exec(ctx, `UPDATE kb_space_templates SET team_id=?, payload=?, updated_at=? WHERE id=?`,
		tpl.TeamID, mustJSON(tpl), tpl.UpdatedAt.Format(time.RFC3339Nano), tpl.ID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *SQLStore) GetSpaceTemplate(ctx context.Context, id string) (*SpaceTemplate, error) {
	var raw string
	if err := s.queryRow(ctx, `SELECT payload FROM kb_space_templates WHERE id=?`, id).Scan(&raw); err != nil {
		if err == sql.ErrNoRows {
			return nil, ErrNotFound
		}
		return nil, err
	}
	var tpl SpaceTemplate
	_ = json.Unmarshal([]byte(raw), &tpl)
	return &tpl, nil
}

func (s *SQLStore) ListSpaceTemplates(ctx context.Context, teamID string) ([]*SpaceTemplate, error) {
	var (
		rows *sql.Rows
		err  error
	)
	if teamID != "" {
		rows, err = s.query(ctx, `SELECT payload FROM kb_space_templates WHERE team_id='' OR team_id=? ORDER BY created_at DESC`, teamID)
	} else {
		rows, err = s.query(ctx, `SELECT payload FROM kb_space_templates ORDER BY created_at DESC`)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]*SpaceTemplate, 0)
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err == nil {
			var tpl SpaceTemplate
			_ = json.Unmarshal([]byte(raw), &tpl)
			out = append(out, &tpl)
		}
	}
	return out, nil
}

func (s *SQLStore) DeleteSpaceTemplate(ctx context.Context, id string) error {
	res, err := s.exec(ctx, `DELETE FROM kb_space_templates WHERE id=?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *SQLStore) CreateTeamInvite(ctx context.Context, inv *TeamInvite) error {
	if inv.CreatedAt.IsZero() {
		inv.CreatedAt = time.Now().UTC()
	}
	_, err := s.exec(ctx, `INSERT INTO kb_team_invites (id, code, team_id, payload, created_at) VALUES (?, ?, ?, ?, ?)`,
		inv.ID, inv.Code, inv.TeamID, mustJSON(inv), inv.CreatedAt.Format(time.RFC3339Nano))
	return err
}

func (s *SQLStore) UpdateTeamInvite(ctx context.Context, inv *TeamInvite) error {
	res, err := s.exec(ctx, `UPDATE kb_team_invites SET payload=? WHERE id=?`, mustJSON(inv), inv.ID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *SQLStore) GetTeamInviteByCode(ctx context.Context, code string) (*TeamInvite, error) {
	var raw string
	if err := s.queryRow(ctx, `SELECT payload FROM kb_team_invites WHERE code=?`, code).Scan(&raw); err != nil {
		if err == sql.ErrNoRows {
			return nil, ErrNotFound
		}
		return nil, err
	}
	var inv TeamInvite
	_ = json.Unmarshal([]byte(raw), &inv)
	return &inv, nil
}

func (s *SQLStore) ListTeamInvites(ctx context.Context, teamID string) ([]*TeamInvite, error) {
	var (
		rows *sql.Rows
		err  error
	)
	if teamID != "" {
		rows, err = s.query(ctx, `SELECT payload FROM kb_team_invites WHERE team_id=? ORDER BY created_at DESC`, teamID)
	} else {
		rows, err = s.query(ctx, `SELECT payload FROM kb_team_invites ORDER BY created_at DESC`)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]*TeamInvite, 0)
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err == nil {
			var inv TeamInvite
			_ = json.Unmarshal([]byte(raw), &inv)
			out = append(out, &inv)
		}
	}
	return out, nil
}

func (s *SQLStore) DeleteTeamInvite(ctx context.Context, id string) error {
	res, err := s.exec(ctx, `DELETE FROM kb_team_invites WHERE id=?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *SQLStore) GetSSOConfig(ctx context.Context) (*SSOConfig, error) {
	var raw, sec string
	err := s.queryRow(ctx, `SELECT payload, secret FROM kb_sso_config WHERE id='default'`).Scan(&raw, &sec)
	if err == sql.ErrNoRows {
		return &SSOConfig{Provider: "disabled", Enabled: false, DefaultTeamID: "default", AutoCreate: true}, nil
	}
	if err != nil {
		return nil, err
	}
	var cfg SSOConfig
	_ = json.Unmarshal([]byte(raw), &cfg)
	cfg.ClientSecret = DecryptSecret(sec)
	cfg.HasSecret = cfg.ClientSecret != ""
	return &cfg, nil
}

func (s *SQLStore) SaveSSOConfig(ctx context.Context, cfg *SSOConfig) error {
	prev, _ := s.GetSSOConfig(ctx)
	sec := cfg.ClientSecret
	if sec == "" && prev != nil {
		sec = prev.ClientSecret
	}
	cfg.HasSecret = sec != ""
	encSec := EncryptSecret(sec)
	now := time.Now().UTC().Format(time.RFC3339Nano)
	res, err := s.exec(ctx, `UPDATE kb_sso_config SET secret=?, payload=?, updated_at=? WHERE id='default'`, encSec, mustJSON(cfg), now)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		_, err = s.exec(ctx, `INSERT INTO kb_sso_config (id, secret, payload, updated_at) VALUES ('default', ?, ?, ?)`, encSec, mustJSON(cfg), now)
		return err
	}
	return nil
}

func (s *SQLStore) GetSetting(ctx context.Context, key string) (string, error) {
	var val string
	err := s.queryRow(ctx, `SELECT v FROM kb_settings WHERE k=?`, key).Scan(&val)
	if err == sql.ErrNoRows {
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	return DecryptSecret(val), nil
}

func (s *SQLStore) SaveSetting(ctx context.Context, key, value string) error {
	now := time.Now().UTC().Format(time.RFC3339Nano)
	enc := EncryptSecret(value)
	res, err := s.exec(ctx, `UPDATE kb_settings SET v=?, updated_at=? WHERE k=?`, enc, now, key)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		_, err = s.exec(ctx, `INSERT INTO kb_settings (k, v, updated_at) VALUES (?, ?, ?)`, key, enc, now)
		return err
	}
	return nil
}
