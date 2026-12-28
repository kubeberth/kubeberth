package main

import (
	"os"
	"strings"
	"testing"

	"github.com/kubeberth/kubeberth/internal/k8s"
)

func captureInitClusterDryRun(t *testing.T, args ...string) string {
	t.Helper()
	capture, err := os.CreateTemp(t.TempDir(), "plan")
	if err != nil {
		t.Fatal(err)
	}
	defer capture.Close()
	old := os.Stdout
	os.Stdout = capture
	defer func() { os.Stdout = old }()
	cmd := newInitClusterCmd()
	cmd.SetArgs(args)
	if err := cmd.Execute(); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(capture.Name())
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestInitClusterDefaultDryRunIsMinimalAndOptional(t *testing.T) {
	cmd := newInitClusterCmd()
	if strings.Contains(cmd.Short, "+ Gateway API CRDs + Envoy Gateway + systemd unit") {
		t.Fatalf("Short help still advertises optional gateway/systemd as default: %q", cmd.Short)
	}
	if !strings.Contains(cmd.Short, "--with-envoy-gateway") || !strings.Contains(cmd.Short, "--install-systemd") {
		t.Fatalf("Short help should clarify optional flags: %q", cmd.Short)
	}

	plan := captureInitClusterDryRun(t, "--dry-run")
	for _, want := range []string{
		"no commands executed",
		"Gateway: skipped (optional)",
		"--with-envoy-gateway",
		"Gateway API v1.7",
		"Systemd: skipped (pass --install-systemd explicitly",
	} {
		if !strings.Contains(plan, want) {
			t.Fatalf("default dry-run plan missing %q:\n%s", want, plan)
		}
	}
	for _, forbidden := range []string{
		"Install Envoy Gateway controller",
		"Register Envoy GatewayClass",
		"Install & start kubeberth systemd service",
	} {
		if strings.Contains(plan, forbidden) {
			t.Fatalf("default dry-run plan unexpectedly included optional step %q:\n%s", forbidden, plan)
		}
	}

	systemdPlan := captureInitClusterDryRun(t, "--dry-run", "--install-systemd")
	if !strings.Contains(systemdPlan, "Install & start kubeberth systemd service") {
		t.Fatalf("explicit --install-systemd did not add systemd step:\n%s", systemdPlan)
	}
}

func TestDoctorGatewayLinesTreatMissingGatewayAndTCPAsOptional(t *testing.T) {
	lines := formatGatewayDoctorLines(k8s.GatewayAdapterStatus{
		HTTPRouteReady: false,
		TCPRouteReady:  false,
		DetectedDetail: "no Accepted GatewayClass controller",
	}, nil, nil)
	joined := strings.Join(lines, "\n")
	if strings.Contains(joined, "[FAIL]") {
		t.Fatalf("missing optional gateway/TCP must not report [FAIL]:\n%s", joined)
	}
	for _, want := range []string{
		"[WARN] Gateway API HTTPRoute v1 CRD missing",
		"port-forward",
		"Cluster Add-ons",
		"[WARN] Gateway API TCPRoute CRD: not installed / 未安装（可选",
		"Gateway API v1.7",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("doctor lines missing %q:\n%s", want, joined)
		}
	}
	if strings.Contains(joined, "--with-envoy-gateway") {
		t.Fatalf("missing HTTPRoute doctor line should guide Cluster Add-ons instead of blindly suggesting --with-envoy-gateway:\n%s", joined)
	}
}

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
	cmd.SetArgs([]string{"--dry-run", "--with-envoy-gateway=true", "--china-mirror", "--github-release-proxy=https://proxy.example.com", "--gateway-api-source=/opt/gateway.yaml"})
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
