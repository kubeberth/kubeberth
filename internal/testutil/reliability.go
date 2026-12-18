// Package testutil supplies isolated stores for control-plane regression tests.
package testutil

import (
	"context"
	"database/sql"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/go-sql-driver/mysql"
	"github.com/google/uuid"
	"github.com/kubeberth/kubeberth/internal/store"
)

// Stores runs the same contract against memory, two independent SQLite handles,
// and explicitly opted-in disposable PostgreSQL/MySQL instances. External tests
// create and drop a unique database; DSNs and driver errors are never logged.
func Stores(t *testing.T, run func(*testing.T, store.Repository, store.Repository)) {
	t.Helper()
	t.Run("memory", func(t *testing.T) { s := store.NewMemoryStore(); t.Cleanup(func() { s.Close() }); run(t, s, s) })
	t.Run("sqlite", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "regression.db")
		a, err := store.OpenSQLStore("sqlite", path)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { a.Close() })
		b, err := store.OpenSQLStore("sqlite", path)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { b.Close() })
		run(t, a, b)
	})
	for _, kind := range []string{"postgres", "mysql"} {
		t.Run(kind, func(t *testing.T) {
			dsn := os.Getenv("KUBEBERTH_TEST_" + strings.ToUpper(kind) + "_DSN")
			if dsn == "" {
				t.Skip("disposable database DSN not supplied")
			}
			if os.Getenv("KUBEBERTH_TEST_DATABASE_IS_DISPOSABLE") != "1" {
				t.Fatal("external regression requires explicit disposable database opt-in")
			}
			name := "kb_test_" + strings.ReplaceAll(uuid.NewString(), "-", "")
			sqlDriver := kind
			var target string
			if kind == "postgres" {
				sqlDriver = "pgx"
				u, err := url.Parse(dsn)
				if err != nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") {
					t.Fatal("PostgreSQL test DSN must be a local URI")
				}
				host := u.Hostname()
				if h := u.Query().Get("host"); h != "" {
					host = h
				}
				requireLocal(t, host)
				u.Path = "/" + name
				target = u.String()
			} else {
				cfg, err := mysql.ParseDSN(dsn)
				if err != nil {
					t.Fatal("invalid MySQL test DSN")
				}
				host := cfg.Addr
				if cfg.Net == "tcp" {
					host, _, err = net.SplitHostPort(cfg.Addr)
					if err != nil {
						t.Fatal("invalid MySQL test address")
					}
				}
				requireLocal(t, host)
				cfg.DBName = name
				target = cfg.FormatDSN()
			}
			admin, err := sql.Open(sqlDriver, dsn)
			if err != nil {
				t.Fatal("cannot open disposable database")
			}
			t.Cleanup(func() { admin.Close() })
			if _, err = admin.ExecContext(context.Background(), "CREATE DATABASE "+name); err != nil {
				t.Fatal("cannot create isolated regression database")
			}
			t.Cleanup(func() {
				if _, err := admin.ExecContext(context.Background(), "DROP DATABASE "+name); err != nil {
					t.Error("cannot drop isolated regression database")
				}
			})
			a, err := store.OpenSQLStore(kind, target)
			if err != nil {
				t.Fatal("cannot initialize isolated regression store")
			}
			t.Cleanup(func() { a.Close() })
			b, err := store.OpenSQLStore(kind, target)
			if err != nil {
				t.Fatal("cannot open second isolated regression store")
			}
			t.Cleanup(func() { b.Close() })
			run(t, a, b)
		})
	}
}

func requireLocal(t *testing.T, host string) {
	t.Helper()
	if host == "localhost" || host == "127.0.0.1" || host == "::1" {
		return
	}
	if filepath.IsAbs(host) && (strings.HasPrefix(host, "/tmp/") || strings.HasPrefix(host, "/private/tmp/")) {
		return
	}
	t.Fatal("regression database must use loopback or a temporary Unix socket")
}
