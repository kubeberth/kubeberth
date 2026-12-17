package store

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
)

func TestAESGCMEncryptionAtRest(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "test.db")
	if err := InitEncryptionKey("my-super-secret-master-key", dbPath); err != nil {
		t.Fatalf("InitEncryptionKey failed: %v", err)
	}
	if !EncryptionEnabled() {
		t.Fatalf("expected EncryptionEnabled=true")
	}

	plain := "apiVersion: v1\nkind: Config\nsecret-token-xyz-999"
	enc := EncryptSecret(plain)
	if !strings.HasPrefix(enc, "enc:v1:") || strings.Contains(enc, "secret-token-xyz-999") {
		t.Fatalf("expected enc:v1 ciphertext, got %q", enc)
	}
	if got := DecryptSecret(enc); got != plain {
		t.Fatalf("decrypt mismatch: got %q, want %q", got, plain)
	}
	// Legacy plaintext passes through transparently
	if got := DecryptSecret("legacy-plain-value"); got != "legacy-plain-value" {
		t.Fatalf("legacy plaintext passthrough failed: got %q", got)
	}

	// Verify actual SQLite row stores encrypted ciphertext while GetCluster returns plaintext!
	st, err := OpenSQLStore("sqlite", dbPath)
	if err != nil {
		t.Fatalf("OpenSQLStore failed: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	err = st.CreateCluster(ctx, &Cluster{
		ID:            "c1",
		Name:          "prod-1",
		Env:           "prod",
		KubeconfigRaw: plain,
		Status:        "connected",
	})
	if err != nil {
		t.Fatalf("CreateCluster failed: %v", err)
	}

	var rawOnDisk string
	if err := st.db.QueryRow(`SELECT kubeconfig_raw FROM kb_clusters WHERE id='c1'`).Scan(&rawOnDisk); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(rawOnDisk, "enc:v1:") || strings.Contains(rawOnDisk, "secret-token-xyz-999") {
		t.Fatalf("expected encrypted kubeconfig_raw on disk, got %q", rawOnDisk)
	}

	gotCl, err := st.GetCluster(ctx, "c1")
	if err != nil {
		t.Fatal(err)
	}
	if gotCl.KubeconfigRaw != plain {
		t.Fatalf("GetCluster did not decrypt kubeconfig_raw: got %q", gotCl.KubeconfigRaw)
	}
}
