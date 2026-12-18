package k8s

import (
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	k8syaml "k8s.io/apimachinery/pkg/util/yaml"
)

func TestGatewayAPIBootstrapPreservesExistingCRDs(t *testing.T) {
	for _, scenario := range []string{"fresh", "complete", "partial", "query-error"} {
		t.Run(scenario, func(t *testing.T) {
			dir := t.TempDir()
			kubectl := `#!/bin/sh
printf '%s\n' "$*" >> "$BOOTSTRAP_TEST_LOG"
if [ "$1 $2" = 'get crds' ]; then
 [ "$BOOTSTRAP_TEST_SCENARIO" != query-error ] || exit 1
 [ "$BOOTSTRAP_TEST_SCENARIO" = fresh ] || echo customresourcedefinition.apiextensions.k8s.io/gateways.gateway.networking.k8s.io
 exit 0
fi
if [ "$1 $2" = 'get crd' ]; then
 if [ "$BOOTSTRAP_TEST_SCENARIO" = partial ] && [ "$3" = tcproutes.gateway.networking.k8s.io ]; then echo v1; else echo 'v1 v1beta1 v1alpha2 '; fi
 exit 0
fi
if [ "$1" = create ] && [ "$BOOTSTRAP_TEST_SCENARIO" = fresh ]; then exit 0; fi
exit 99
`
			if err := os.WriteFile(filepath.Join(dir, "kubectl"), []byte(kubectl), 0700); err != nil {
				t.Fatal(err)
			}
			logPath := filepath.Join(dir, "commands")
			cmd := exec.Command("sh", "-c", GatewayAPIBootstrapScript("kubectl create -f official-manifest.yaml"))
			cmd.Env = append(os.Environ(), "PATH="+dir+":"+os.Getenv("PATH"), "BOOTSTRAP_TEST_LOG="+logPath, "BOOTSTRAP_TEST_SCENARIO="+scenario)
			output, err := cmd.CombinedOutput()
			wantOK := scenario == "fresh" || scenario == "complete"
			if (err == nil) != wantOK {
				t.Fatalf("success=%v, want %v: %s", err == nil, wantOK, output)
			}
			commands, err := os.ReadFile(logPath)
			if err != nil {
				t.Fatal(err)
			}
			mutated := strings.Contains(string(commands), "create -f")
			if mutated != (scenario == "fresh") {
				t.Fatal("existing CRDs modified")
			}
			if strings.Contains(string(commands), "apply") || strings.Contains(string(commands), "force-conflicts") {
				t.Fatal("unsafe CRD ownership change")
			}
			if scenario == "partial" && (!strings.Contains(string(output), "tcproutes") || !strings.Contains(string(output), "manually")) {
				t.Fatal("missing actionable experimental CRD guidance")
			}
		})
	}
}

func TestEnvoyBootstrapOmitsGatewayAPICRDs(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "applied.yaml")
	stub := "#!/bin/sh\ncat \"$4\" > \"$BOOTSTRAP_TEST_LOG\"\n"
	if err := os.WriteFile(filepath.Join(dir, "kubectl"), []byte(stub), 0700); err != nil {
		t.Fatal(err)
	}
	download := `cat > "$kb_envoy_tmp/install.yaml" <<'MANIFEST'
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: gateways.gateway.networking.k8s.io
spec:
  group: gateway.networking.k8s.io
---
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: envoyproxies.gateway.envoyproxy.io
spec:
  group: gateway.envoyproxy.io
  description: References gateway.networking.k8s.io without owning its CRDs
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: envoy-gateway
MANIFEST`
	cmd := exec.Command("sh", "-c", EnvoyGatewayBootstrapScript(download))
	cmd.Env = append(os.Environ(), "PATH="+dir+":"+os.Getenv("PATH"), "BOOTSTRAP_TEST_LOG="+logPath)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("filter failed: %v %s", err, out)
	}
	applied, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	decoder := k8syaml.NewYAMLOrJSONDecoder(strings.NewReader(string(applied)), 4096)
	names := map[string]string{}
	for {
		var object struct {
			Kind     string `json:"kind"`
			Metadata struct {
				Name string `json:"name"`
			} `json:"metadata"`
			Spec struct {
				Group string `json:"group"`
			} `json:"spec"`
		}
		if err := decoder.Decode(&object); err == io.EOF {
			break
		} else if err != nil {
			t.Fatalf("invalid multi-document YAML sent to kubectl: %v", err)
		}
		if object.Kind == "" {
			continue
		}
		if object.Spec.Group == "gateway.networking.k8s.io" {
			t.Fatal("Gateway API CRD passed through filter")
		}
		names[object.Metadata.Name] = object.Kind
	}
	if len(names) != 2 || names["envoyproxies.gateway.envoyproxy.io"] != "CustomResourceDefinition" || names["envoy-gateway"] != "Deployment" {
		t.Fatal("filtered YAML documents lost their object boundaries or metadata")
	}
	text := string(applied)
	if strings.Contains(text, "group: gateway.networking.k8s.io") || !strings.Contains(text, "envoyproxies.gateway.envoyproxy.io") || !strings.Contains(text, "kind: Deployment") {
		t.Fatal("Gateway API CRDs not excluded or controller resources lost")
	}
}
