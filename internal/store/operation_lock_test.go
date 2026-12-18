package store_test

import (
	"context"
	"errors"
	"github.com/google/uuid"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kubeberth/kubeberth/internal/store"
	"github.com/kubeberth/kubeberth/internal/testutil"
)

func TestResourceOperationLock(t *testing.T) {
	testutil.Stores(t, func(t *testing.T, a, b store.Repository) {
		unlock, err := store.LockResourceOperations(context.Background(), a, "cluster-a")
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
		_, err = store.LockResourceOperations(ctx, b, "cluster-a")
		cancel()
		if !errors.Is(err, store.ErrConflict) && !errors.Is(err, context.DeadlineExceeded) {
			t.Errorf("same cluster was not excluded: %v", err)
		}
		other, err := store.LockResourceOperations(context.Background(), b, "cluster-b")
		if err != nil {
			t.Fatal(err)
		}
		other()
		unlock()
		again, err := store.LockResourceOperations(context.Background(), b, "cluster-a")
		if err != nil {
			t.Fatal(err)
		}
		again()
	})
}

func TestSQLiteLockCrashRecovery(t *testing.T) {
	if path := os.Getenv("KUBEBERTH_LOCK_CRASH_HELPER"); path != "" {
		s, err := store.OpenSQLStore("sqlite", path)
		if err != nil {
			os.Exit(2)
		}
		if _, err := store.LockResourceOperations(context.Background(), s, "crash"); err != nil {
			os.Exit(3)
		}
		if err := os.WriteFile(path+".ready", nil, 0600); err != nil {
			os.Exit(4)
		}
		time.Sleep(time.Minute)
		os.Exit(5)
	}
	path := filepath.Join(t.TempDir(), "crash.db")
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestSQLiteLockCrashRecovery$")
	cmd.Env = append(os.Environ(), "KUBEBERTH_LOCK_CRASH_HELPER="+path)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { cmd.Process.Kill(); cmd.Wait() }()
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := os.Stat(path + ".ready"); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("crash helper did not acquire lock")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err := cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	_ = cmd.Wait()
	s, err := store.OpenSQLStore("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	unlock, err := store.LockResourceOperations(ctx, s, "crash")
	if err != nil {
		t.Fatal("process crash left an unrecoverable lock")
	}
	unlock()
}

func TestSQLiteOperationLockDSNs(t *testing.T) {
	for _, kind := range []string{"plain", "file-path", "file-url", "private-memory", "shared-memory"} {
		t.Run(kind, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "uri database.db")
			dsn := path
			switch kind {
			case "file-path":
				dsn = "file:" + path
			case "file-url":
				dsn = (&url.URL{Scheme: "file", Path: path}).String()
			case "private-memory":
				dsn = ":memory:"
			case "shared-memory":
				dsn = "file:" + strings.ReplaceAll(uuid.NewString(), "-", "") + "?mode=memory&cache=shared"
			}
			a, err := store.OpenSQLStore("sqlite", dsn)
			if err != nil {
				t.Fatal(err)
			}
			defer a.Close()
			b := a
			if kind != "private-memory" {
				otherDSN := dsn
				if kind == "shared-memory" {
					otherDSN = strings.Replace(dsn, "mode=memory&cache=shared", "cache=shared&mode=memory", 1)
				}
				b, err = store.OpenSQLStore("sqlite", otherDSN)
				if err != nil {
					t.Fatal(err)
				}
				defer b.Close()
			}
			unlock, err := store.LockResourceOperations(context.Background(), a, "same")
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
			_, err = store.LockResourceOperations(ctx, b, "same")
			cancel()
			if err == nil {
				t.Fatal("DSN aliases bypassed exclusion")
			}
			unlock()
			release, err := store.LockResourceOperations(context.Background(), b, "same")
			if err != nil {
				t.Fatal(err)
			}
			release()
		})
	}
}
