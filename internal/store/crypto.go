package store

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

const encPrefix = "enc:v1:"

var (
	encMu  sync.RWMutex
	encKey []byte
)

// InitEncryptionKey initializes the 32-byte AES-256-GCM key used to encrypt sensitive DB columns at rest
// (cluster kubeconfig_raw, registry passwords, plugin secrets, SSO client secrets, catalog bearer tokens).
// Priority: explicitKey arg > KUBEBERTH_ENCRYPTION_KEY env > persisted key file next to DB (<dir>/.kubeberth.key).
func InitEncryptionKey(explicitKey, dbPath string) error {
	raw := strings.TrimSpace(explicitKey)
	if raw == "" {
		raw = strings.TrimSpace(os.Getenv("KUBEBERTH_ENCRYPTION_KEY"))
	}
	var key []byte
	if raw != "" {
		sum := sha256.Sum256([]byte(raw))
		key = sum[:]
	} else {
		keyFile := ".kubeberth.key"
		if dbPath != "" && !strings.Contains(dbPath, "://") && dbPath != ":memory:" {
			dir := filepath.Dir(dbPath)
			if dir != "" && dir != "." {
				_ = os.MkdirAll(dir, 0o755)
			}
			keyFile = filepath.Join(dir, ".kubeberth.key")
		}
		if b, err := os.ReadFile(keyFile); err == nil {
			dec, err2 := hex.DecodeString(strings.TrimSpace(string(b)))
			if err2 == nil && len(dec) == 32 {
				key = dec
			}
		}
		if len(key) != 32 {
			key = make([]byte, 32)
			if _, err := io.ReadFull(rand.Reader, key); err != nil {
				return fmt.Errorf("generate encryption key: %w", err)
			}
			if dbPath != ":memory:" {
				_ = os.WriteFile(keyFile, []byte(hex.EncodeToString(key)+"\n"), 0o600)
			}
		}
	}
	encMu.Lock()
	encKey = key
	encMu.Unlock()
	return nil
}

// EncryptionEnabled reports whether AES-256-GCM encryption-at-rest is currently active.
func EncryptionEnabled() bool {
	encMu.RLock()
	defer encMu.RUnlock()
	return len(encKey) == 32
}

// EncryptSecret encrypts plaintext using AES-256-GCM with a random 12-byte nonce.
// Empty strings and already-encrypted strings are returned unchanged.
func EncryptSecret(plain string) string {
	if plain == "" || strings.HasPrefix(plain, encPrefix) {
		return plain
	}
	encMu.RLock()
	key := encKey
	encMu.RUnlock()
	if len(key) != 32 {
		return plain
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return plain
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return plain
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return plain
	}
	sealed := gcm.Seal(nonce, nonce, []byte(plain), nil)
	return encPrefix + base64.StdEncoding.EncodeToString(sealed)
}

// DecryptSecret decrypts an `enc:v1:...` string; legacy plaintext strings pass through unchanged
// so existing v0.2/v0.3 databases upgrade seamlessly without data loss.
func DecryptSecret(stored string) string {
	if stored == "" || !strings.HasPrefix(stored, encPrefix) {
		return stored
	}
	encMu.RLock()
	key := encKey
	encMu.RUnlock()
	if len(key) != 32 {
		return stored
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(stored, encPrefix))
	if err != nil {
		return stored
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return stored
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil || len(raw) < gcm.NonceSize() {
		return stored
	}
	nonce, ct := raw[:gcm.NonceSize()], raw[gcm.NonceSize():]
	pt, err := gcm.Open(nil, nonce, ct, nil)
	if err != nil {
		return stored
	}
	return string(pt)
}
