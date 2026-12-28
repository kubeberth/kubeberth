package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"

	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
)

func TestServeOnlyControlPlaneFlagAndConflictBeforeDB(t *testing.T) {
	cmd := newServeCmd()
	f := cmd.Flags().Lookup("only-control-plane")
	if f == nil {
		t.Fatal("expected --only-control-plane flag on serve command")
	}
	if f.DefValue != "false" {
		t.Fatalf("expected --only-control-plane default false, got %q", f.DefValue)
	}

	tmpDir := t.TempDir()
	dbPath := filepath.Join(tmpDir, "must-not-exist.db")
	keyPath := filepath.Join(tmpDir, ".kubeberth.key")

	// Explicit --only-control-plane + --kubeconfig must fail BEFORE creating DB or encryption key.
	cmd.SetArgs([]string{
		"--only-control-plane",
		"--kubeconfig", filepath.Join(tmpDir, "fake-kc.yaml"),
		"--db-driver", "sqlite",
		"--db-dsn", dbPath,
	})
	if err := cmd.Execute(); err == nil {
		t.Fatal("expected conflict error when --only-control-plane and --kubeconfig are both set")
	}
	for _, p := range []string{dbPath, keyPath} {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Fatalf("expected %s not to be created on flag conflict, stat err=%v", p, err)
		}
	}

	// Empty explicit --kubeconfig also conflicts with --only-control-plane.
	cmd2 := newServeCmd()
	cmd2.SetArgs([]string{
		"--only-control-plane",
		"--kubeconfig=",
		"--db-driver", "sqlite",
		"--db-dsn", dbPath,
	})
	if err := cmd2.Execute(); err == nil {
		t.Fatal("expected conflict error when --only-control-plane and explicit empty --kubeconfig are both set")
	}
}

func TestOnlyControlPlaneSkipsDiscoveryEvenWithKubeconfigPresent(t *testing.T) {
	var apiHits atomic.Int32
	fakeAPI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		apiHits.Add(1)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"gitVersion":"v1.31.0"}`))
	}))
	defer fakeAPI.Close()

	tmpHome := t.TempDir()
	kubeDir := filepath.Join(tmpHome, ".kube")
	if err := os.MkdirAll(kubeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	fakeKC := filepath.Join(kubeDir, "config")
	// Synthetic non-credential kubeconfig pointing at local fakeAPI.
	kcContent := `apiVersion: v1
kind: Config
clusters:
- name: local-mock
  cluster:
    server: ` + fakeAPI.URL + `
contexts:
- name: local-mock
  context:
    cluster: local-mock
    user: local-mock
current-context: local-mock
users:
- name: local-mock
  user: {}
`
	if err := os.WriteFile(fakeKC, []byte(kcContent), 0o600); err != nil {
		t.Fatal(err)
	}

	t.Setenv("HOME", tmpHome)
	t.Setenv("KUBECONFIG", fakeKC)

	repo := store.NewMemoryStore()
	k8sMgr := k8s.NewManager()

	ran := maybeAutoRegisterHostCluster(context.Background(), repo, k8sMgr, "", true)
	if ran {
		t.Fatal("expected maybeAutoRegisterHostCluster to return false in --only-control-plane mode")
	}
	if apiHits.Load() != 0 {
		t.Fatalf("expected 0 cluster API probes in --only-control-plane mode, got %d", apiHits.Load())
	}
	clusters, err := repo.ListClusters(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(clusters) != 0 {
		t.Fatalf("expected 0 auto-registered clusters in --only-control-plane mode, got %d", len(clusters))
	}
}
