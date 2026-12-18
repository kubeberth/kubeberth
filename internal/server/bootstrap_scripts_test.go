package server

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kubeberth/kubeberth/internal/k8s"
)

func TestWebBootstrapSourceCommands(t *testing.T) {
	sources := k8s.BootstrapSources{GitHubReleaseProxy: "https://proxy.example.com", GatewayAPISource: "/opt/gateway.yaml", EnvoyGatewaySource: "http://files.internal/envoy.yaml"}
	gateway, envoy := clusterBootstrapManifestScripts(sources)
	if !strings.Contains(gateway, "cp -- '/opt/gateway.yaml'") || !strings.Contains(envoy, "'http://files.internal/envoy.yaml'") {
		t.Fatal("Web source override not used")
	}
	if strings.Contains(gateway+envoy, "proxy.example.com") {
		t.Fatal("explicit sources did not override proxy")
	}
	gateway, envoy = clusterBootstrapManifestScripts(k8s.BootstrapSources{GitHubReleaseProxy: "https://proxy.example.com"})
	if !strings.Contains(gateway, "https://proxy.example.com/"+k8s.GatewayAPIManifestURL) || !strings.Contains(envoy, "https://proxy.example.com/"+k8s.EnvoyGatewayManifestURL) {
		t.Fatal("Web proxy prefix missing")
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "curl"), []byte("#!/bin/sh\nexit 28\n"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "kubectl"), []byte("#!/bin/sh\necho unsafe-kubectl-call\n"), 0700); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("sh", "-c", envoy)
	cmd.Env = append(os.Environ(), "PATH="+dir+":"+os.Getenv("PATH"))
	out, err := cmd.CombinedOutput()
	if err == nil || strings.Contains(string(out), "unsafe-kubectl-call") {
		t.Fatal("Web continued to wait/apply after failed download")
	}
}
