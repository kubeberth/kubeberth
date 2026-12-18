package main

import (
	"encoding/pem"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestLoadAccessPackCA(t *testing.T) {
	endpoint := httptest.NewTLSServer(nil)
	defer endpoint.Close()
	cert := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: endpoint.Certificate().Raw})
	for _, tc := range []struct {
		name   string
		data   []byte
		wantOK bool
	}{
		{"public certificate", cert, true},
		{"empty", nil, false},
		{"unexpected PEM block", pem.EncodeToMemory(&pem.Block{Type: "UNSUPPORTED", Bytes: []byte("invalid")}), false},
		{"invalid certificate", pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: []byte("invalid")}), false},
		{"trailing content", append(append([]byte{}, cert...), []byte("unexpected")...), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "public-ca.pem")
			if err := os.WriteFile(path, tc.data, 0600); err != nil {
				t.Fatal(err)
			}
			_, err := loadAccessPackCA(path)
			if (err == nil) != tc.wantOK {
				t.Fatalf("accepted = %v, want %v", err == nil, tc.wantOK)
			}
		})
	}
	if data, err := loadAccessPackCA("system"); err != nil || len(data) != 0 {
		t.Fatal("system trust override failed")
	}
}
