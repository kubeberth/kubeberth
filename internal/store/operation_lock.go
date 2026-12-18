package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"database/sql/driver"
	"encoding/binary"
	"fmt"
	"log"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// LockResourceOperations serializes allocation and approval within a cluster,
// including separate control-plane replicas sharing the same SQL database.
// SQL advisory locks and SQLite file locks are released when their owning
// connection or process exits. SQLite requires a shared local filesystem; this
// is not a distributed lock for independent SQLite files or network filesystems.
func LockResourceOperations(ctx context.Context, repo Repository, clusterID string) (func(), error) {
	locker, ok := repo.(interface {
		tryOperationLock(context.Context, string) (func() error, error)
	})
	if !ok {
		return nil, fmt.Errorf("repository does not support operation locking")
	}
	key := fmt.Sprintf("%x", sha256.Sum256([]byte("resource:"+clusterID)))
	waitCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	for {
		release, err := locker.tryOperationLock(waitCtx, key)
		if err == nil {
			return func() {
				if release() != nil {
					log.Print("resource operation lock cleanup failed; connection discarded")
				}
			}, nil
		}
		if err != ErrConflict {
			return nil, err
		}
		timer := time.NewTimer(10 * time.Millisecond)
		select {
		case <-waitCtx.Done():
			timer.Stop()
			return nil, ErrConflict
		case <-timer.C:
		}
	}
}

func (s *SQLStore) tryOperationLock(ctx context.Context, key string) (func() error, error) {
	if s.driver == "sqlite" {
		path, memory, err := sqliteOperationPath(s.operationDSN)
		if err != nil {
			return nil, err
		}
		if memory {
			scope := fmt.Sprintf("private:%p", s)
			if u, err := url.Parse(s.operationDSN); err == nil && u.Scheme == "file" && u.Query().Get("cache") == "shared" {
				name := u.Path
				if u.Opaque != "" {
					name, _ = url.PathUnescape(u.Opaque)
				}
				scope = "shared-memory:" + name
			}

			lockKey := scope + ":" + key
			if _, loaded := sqliteMemoryOperationLocks.LoadOrStore(lockKey, true); loaded {
				return nil, ErrConflict
			}
			return func() error { sqliteMemoryOperationLocks.Delete(lockKey); return nil }, nil
		}
		path, err = filepath.Abs(path)
		if err != nil {
			return nil, err
		}
		if resolved, err := filepath.EvalSymlinks(path); err == nil {
			path = resolved
		}
		dir := path + ".operation-locks"
		if err := os.MkdirAll(dir, 0700); err != nil {
			return nil, err
		}
		return tryFileOperationLock(filepath.Join(dir, key))
	}

	conn, err := s.db.Conn(ctx)
	if err != nil {
		return nil, err
	}
	var acquired bool
	var query string
	var arg any = key
	switch s.driver {
	case "postgres":
		digest := sha256.Sum256([]byte(key))
		arg = int64(binary.BigEndian.Uint64(digest[:8]))
		query = `SELECT pg_try_advisory_lock($1)`
	case "mysql":
		query = `SELECT GET_LOCK(?, 0)`
	default:
		conn.Close()
		return nil, fmt.Errorf("unsupported operation lock driver")
	}
	if err := conn.QueryRowContext(ctx, query, arg).Scan(&acquired); err != nil {
		discardLockConnection(conn)
		return nil, err
	}
	if !acquired {
		conn.Close()
		return nil, ErrConflict
	}
	return func() error {
		cleanup, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		query := `SELECT pg_advisory_unlock($1)`
		if s.driver == "mysql" {
			query = `SELECT RELEASE_LOCK(?)`
		}
		var released bool
		err := conn.QueryRowContext(cleanup, query, arg).Scan(&released)
		if err != nil || !released {
			discardLockConnection(conn)
			return fmt.Errorf("operation lock release failed")
		}
		return conn.Close()
	}, nil
}

// A session lock must never be returned to the pool on an uncertain unlock.
func discardLockConnection(conn *sql.Conn) {
	_ = conn.Raw(func(any) error { return driver.ErrBadConn })
	_ = conn.Close()
}

func (m *MemoryStore) tryOperationLock(ctx context.Context, key string) (func() error, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.operationLocks == nil {
		m.operationLocks = make(map[string]bool)
	}
	if m.operationLocks[key] {
		return nil, ErrConflict
	}
	m.operationLocks[key] = true
	return func() error { m.mu.Lock(); defer m.mu.Unlock(); delete(m.operationLocks, key); return nil }, nil
}

// SameRequestTarget includes the requesting member to avoid exposing another
// member's request details through duplicate submission responses.
func SameRequestTarget(a, b *ResourceRequest) bool {
	if a.ClusterID != b.ClusterID || a.SpaceID != b.SpaceID || a.MemberID != b.MemberID || a.Type != b.Type {
		return false
	}
	switch a.Type {
	case "storage":
		return a.VolumeName == b.VolumeName
	case "nodeport":
		return a.ServiceName == b.ServiceName && a.ServicePort == b.ServicePort
	case "route":
		if a.Protocol != b.Protocol {
			return false
		}
		if a.Protocol == "tcp" {
			return a.ServiceName == b.ServiceName && a.ServicePort == b.ServicePort
		}
		return a.Subdomain == b.Subdomain
	case "quota":
		return a.TargetQuota == b.TargetQuota
	case "release_prod":
		return a.ReleaseID == b.ReleaseID
	}
	return false
}

var sqliteMemoryOperationLocks sync.Map

func sqliteOperationPath(dsn string) (string, bool, error) {
	if dsn == ":memory:" {
		return "", true, nil
	}
	if !strings.HasPrefix(dsn, "file:") {
		return strings.SplitN(dsn, "?", 2)[0], false, nil
	}
	u, err := url.Parse(dsn)
	if err != nil {
		return "", false, fmt.Errorf("invalid SQLite file URI")
	}
	if u.Host != "" && u.Host != "localhost" {
		return "", false, fmt.Errorf("SQLite locking requires a local file URI")
	}
	path := u.Path
	if u.Opaque != "" {
		path, err = url.PathUnescape(u.Opaque)
		if err != nil {
			return "", false, fmt.Errorf("invalid SQLite file URI path")
		}
	}
	if path == ":memory:" || u.Query().Get("mode") == "memory" {
		return "", true, nil
	}
	if path == "" {
		return "", false, fmt.Errorf("SQLite file URI has no path")
	}
	return path, false, nil
}
