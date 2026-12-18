package main

import (
	"os"
	"strings"
	"testing"
)

func TestInitClusterSourceDryRun(t *testing.T) {
	capture, err := os.CreateTemp(t.TempDir(), "plan")
	if err != nil {
		t.Fatal(err)
	}
	defer capture.Close()
	old := os.Stdout
	os.Stdout = capture
	defer func() { os.Stdout = old }()
	cmd := newInitClusterCmd()
	cmd.SetArgs([]string{"--dry-run", "--china-mirror", "--github-release-proxy=https://proxy.example.com", "--gateway-api-source=/opt/gateway.yaml"})
	if err := cmd.Execute(); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(capture.Name())
	if err != nil {
		t.Fatal(err)
	}
	plan := string(data)
	for _, want := range []string{"no commands executed", "/opt/gateway.yaml", "https://proxy.example.com/https://github.com/envoyproxy/", "--max-time 180", "Preserving existing"} {
		if !strings.Contains(plan, want) {
			t.Fatalf("missing plan detail: %s", want)
		}
	}
	if strings.Contains(plan, "ghfast.top") || strings.Contains(plan, "| kubectl") {
		t.Fatal("implicit proxy or unsafe download pipeline")
	}
	invalid := newInitClusterCmd()
	invalid.SilenceUsage = true
	invalid.SilenceErrors = true
	invalid.SetArgs([]string{"--dry-run", "--gateway-api-source=relative.yaml"})
	if invalid.Execute() == nil {
		t.Fatal("invalid source accepted")
	}
}
