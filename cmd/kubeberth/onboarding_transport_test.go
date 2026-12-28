package main

import (
	"encoding/pem"
	"io"
	"log"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestBootstrapPublicURL(t *testing.T) {
	for _, tc := range []struct{ host, addr, want string }{
		{"example.org", ":8080", "http://example.org:8080"},
		{"example.org", "127.0.0.1:18080", "http://example.org:18080"},
		{"", "127.0.0.1:18080", "http://127.0.0.1:18080"},
		{"", ":8080", "http://127.0.0.1:8080"},
		{"2001:db8::1", "[::1]:8080", "http://[2001:db8::1]:8080"},
	} {
		got, err := bootstrapPublicURL(tc.host, tc.addr)
		if err != nil || got != tc.want {
			t.Fatalf("bootstrap URL = %q, want %q (%v)", got, tc.want, err)
		}
	}
	for _, host := range []string{"https://example.org", "example.org:8080", "example.org\ninvalid"} {
		if _, err := bootstrapPublicURL(host, ":8080"); err == nil {
			t.Fatal("invalid host accepted")
		}
	}
}

func TestOnboardingTLSClient(t *testing.T) {
	endpoint := httptest.NewUnstartedServer(nil)
	endpoint.Config.ErrorLog = log.New(io.Discard, "", 0)
	endpoint.StartTLS()
	defer endpoint.Close()
	path := filepath.Join(t.TempDir(), "public-ca.pem")
	if err := os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: endpoint.Certificate().Raw}), 0600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		file, url string
		wantOK    bool
	}{
		{"", endpoint.URL, false},
		{path, endpoint.URL, true},
		{path, strings.Replace(endpoint.URL, "127.0.0.1", "localhost", 1), false},
	} {
		client, err := onboardingHTTPClient(tc.file)
		if err != nil {
			t.Fatal(err)
		}
		resp, err := client.Get(tc.url)
		if resp != nil {
			resp.Body.Close()
		}
		if (err == nil) != tc.wantOK {
			t.Fatalf("TLS connection success = %v, want %v", err == nil, tc.wantOK)
		}
	}
}

func TestInitClusterGeneratedService(t *testing.T) {
	for _, tc := range []struct {
		args []string
		want string
	}{
		{nil, "--addr 127.0.0.1:8080 --public-url http://127.0.0.1:8080"},
		{[]string{"--addr", "127.0.0.1:18080", "--public-host", "example.org"}, "--addr 127.0.0.1:18080 --public-url http://example.org:18080"},
		{[]string{"--addr", ":8080", "--public-host", "example.org"}, "--addr :8080 --public-url http://example.org:8080"},
	} {
		output, writer, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		previous := os.Stdout
		os.Stdout = writer
		done := make(chan string, 1)
		go func() { data, _ := io.ReadAll(output); done <- string(data) }()
		cmd := newInitClusterCmd()
		cmd.SetArgs(append([]string{"--dry-run", "--install-systemd", "--with-envoy-gateway=false"}, tc.args...))
		err = cmd.Execute()
		writer.Close()
		os.Stdout = previous
		text := <-done
		output.Close()
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(text, tc.want) || !strings.Contains(text, "first-admin registration") {
			t.Fatal("generated service address or first-admin guidance incorrect")
		}
	}
}

func TestInitClusterDefaultSkipsGatewaySteps(t *testing.T) {
	output, writer, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	previous := os.Stdout
	os.Stdout = writer
	done := make(chan string, 1)
	go func() { data, _ := io.ReadAll(output); done <- string(data) }()
	cmd := newInitClusterCmd()
	cmd.SetArgs([]string{"--dry-run", "--install-systemd"})
	err = cmd.Execute()
	writer.Close()
	os.Stdout = previous
	text := <-done
	output.Close()
	if err != nil {
		t.Fatalf("init-cluster default dry-run failed: %v", err)
	}
	for _, forbidden := range []string{"Check/reuse Gateway API CRDs", "Install Envoy Gateway controller", "Register Envoy GatewayClass"} {
		if strings.Contains(text, forbidden) {
			t.Fatalf("default init-cluster must not include gateway step %q:\n%s", forbidden, text)
		}
	}
	if !strings.Contains(text, "kubeberth.service") {
		t.Fatalf("expected systemd console step in default init-cluster plan:\n%s", text)
	}
}
