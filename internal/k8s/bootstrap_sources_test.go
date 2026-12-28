package k8s

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestBootstrapSourceValidation(t *testing.T) {
	for _, value := range []string{"https://files.example.com/base", "http://files.internal/install.yaml", "/opt/kubeberth/install.yaml"} {
		if err := (BootstrapSources{GatewayAPISource: value}).Validate(); err != nil {
			t.Fatal(err)
		}
	}
	for _, value := range []string{"relative.yaml", "file:///tmp/install.yaml", "https://files.example.com/a?private=value", "https://files.example.com/#fragment", "https://operator@files.example.com/a", "https://files.example.com/\nexit", " https://files.example.com"} {
		err := (BootstrapSources{GatewayAPISource: value}).Validate()
		if err == nil {
			t.Fatal("unsafe source accepted")
		}
		if strings.Contains(err.Error(), value) {
			t.Fatal("validation echoed untrusted source")
		}
	}
	if (BootstrapSources{GitHubReleaseProxy: "/tmp/proxy"}).Validate() == nil {
		t.Fatal("local proxy accepted")
	}
}

func TestBootstrapSourcePrecedence(t *testing.T) {
	s := BootstrapSources{GitHubReleaseProxy: "https://proxy.example.com/base/"}
	if got := s.source("", GatewayAPIManifestURL); got != "https://proxy.example.com/base/"+GatewayAPIManifestURL {
		t.Fatal("proxy prefix contract changed")
	}
	if got := s.source("/opt/manifest.yaml", GatewayAPIManifestURL); got != "/opt/manifest.yaml" {
		t.Fatal("explicit file must override proxy")
	}
	if got := (BootstrapSources{}).source("", GatewayAPIManifestURL); got != GatewayAPIManifestURL {
		t.Fatal("direct default changed")
	}
}

func TestManifestFailureStopsBeforeMutation(t *testing.T) {
	for _, stage := range []string{"gateway", "envoy"} {
		t.Run(stage, func(t *testing.T) {
			dir := t.TempDir()
			log := filepath.Join(dir, "commands")
			stub := `#!/bin/sh
printf '%s\n' "$1" >> "$BOOTSTRAP_TEST_LOG"
[ "$1 $2" = 'get crds' ] && exit 0
exit 99
`
			if err := os.WriteFile(filepath.Join(dir, "kubectl"), []byte(stub), 0700); err != nil {
				t.Fatal(err)
			}
			// A failing download with a partial file must never reach kubectl create/apply.
			curl := `#!/bin/sh
echo 'source-address-must-be-hidden' >&2
exit 28
`
			if err := os.WriteFile(filepath.Join(dir, "curl"), []byte(curl), 0700); err != nil {
				t.Fatal(err)
			}
			s := BootstrapSources{}
			script := s.GatewayScript()
			if stage == "envoy" {
				script = s.EnvoyScript()
			}
			cmd := exec.Command("sh", "-c", script+"\nprintf 'unsafe continuation'\n")
			cmd.Env = append(os.Environ(), "PATH="+dir+":"+os.Getenv("PATH"), "BOOTSTRAP_TEST_LOG="+log, "TMPDIR="+dir)
			out, err := cmd.CombinedOutput()
			if err == nil || strings.Contains(string(out), "unsafe continuation") || strings.Contains(string(out), "source-address-must-be-hidden") {
				t.Fatal("unsafe failure handling")
			}
			if !strings.Contains(string(out), "180s") || !strings.Contains(string(out), "absolute path") {
				t.Fatal("missing manual recovery guidance")
			}
			commands, _ := os.ReadFile(log)
			if strings.Contains(string(commands), "create") || strings.Contains(string(commands), "apply") {
				t.Fatal("mutation after failed download")
			}
			entries, _ := os.ReadDir(dir)
			for _, e := range entries {
				if e.IsDir() {
					t.Fatal("temporary download directory leaked")
				}
			}
		})
	}
}

func TestLocalManifestShellQuoting(t *testing.T) {
	dir := t.TempDir()
	source := filepath.Join(dir, "manifest ' $(touch INJECTION) .yaml")
	if err := os.WriteFile(source, []byte("kind: Deployment\n"), 0600); err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(dir, "copied.yaml")
	cmd := exec.Command("sh", "-c", bootstrapDownload(source, bootstrapQuote(dest)))
	cmd.Dir = dir
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("copy failed: %v %s", err, out)
	}
	if _, err := os.Stat(filepath.Join(dir, "INJECTION")); !os.IsNotExist(err) {
		t.Fatal("shell interpolation occurred")
	}
	if data, err := os.ReadFile(dest); err != nil || string(data) != "kind: Deployment\n" {
		t.Fatal("local manifest not reused")
	}
}

func TestMirrorPreservationAndK3sDownloadFailure(t *testing.T) {
	dir := t.TempDir()
	script := strings.ReplaceAll(ChinaRegistryBootstrapScript(), "/etc/rancher", dir)
	if out, err := exec.Command("sh", "-c", script).CombinedOutput(); err != nil {
		t.Fatalf("fresh mirrors: %v %s", err, out)
	}
	path := filepath.Join(dir, "k3s/registries.yaml")
	original := []byte("administrator settings\n")
	if err := os.WriteFile(path, original, 0600); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("sh", "-c", script).CombinedOutput(); err != nil {
		t.Fatalf("existing mirrors: %v %s", err, out)
	}
	if got, _ := os.ReadFile(path); string(got) != string(original) {
		t.Fatal("existing registry configuration overwritten")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "k3s/k3s.yaml"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("sh", "-c", script).CombinedOutput(); err != nil {
		t.Fatalf("existing cluster: %v %s", err, out)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("existing cluster registry changed")
	}
	if err := os.WriteFile(filepath.Join(dir, "curl"), []byte("#!/bin/sh\nexit 28\n"), 0700); err != nil {
		t.Fatal(err)
	}
	k3s := strings.ReplaceAll(K3sBootstrapScript(true), "/etc/rancher", filepath.Join(dir, "fresh"))
	cmd := exec.Command("sh", "-c", k3s+"\necho unsafe-continuation")
	cmd.Env = append(os.Environ(), "PATH="+dir+":"+os.Getenv("PATH"))
	if out, err := cmd.CombinedOutput(); err == nil || strings.Contains(string(out), "unsafe-continuation") {
		t.Fatal("failed k3s download did not stop bootstrap")
	}
}

func TestEnvoyBootstrapRejectsAmbiguousCRDStructure(t *testing.T) {
	dir := t.TempDir()
	marker := filepath.Join(dir, "mutation")
	stub := "#!/bin/sh\ncase \"$1\" in\n  create|apply|patch|delete) touch \"$BOOTSTRAP_TEST_MARKER\" ;;\nesac\nexit 0\n"
	if err := os.WriteFile(filepath.Join(dir, "kubectl"), []byte(stub), 0700); err != nil {
		t.Fatal(err)
	}
	download := `cat > "$kb_envoy_tmp/install.yaml" <<'MANIFEST'
{"apiVersion":"v1","kind":"List","items":[{"kind":"CustomResourceDefinition","spec":{"group":"gateway.networking.k8s.io"}}]}
MANIFEST`
	cmd := exec.Command("sh", "-c", EnvoyGatewayBootstrapScript(download))
	cmd.Env = append(os.Environ(), "PATH="+dir+":"+os.Getenv("PATH"), "BOOTSTRAP_TEST_MARKER="+marker)
	if out, err := cmd.CombinedOutput(); err == nil || !strings.Contains(string(out), "Unsupported CRD") {
		t.Fatal("ambiguous CRD structure accepted")
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatal("ambiguous CRDs reached kubectl apply")
	}
}
