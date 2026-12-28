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
	for _, scenario := range []string{"fresh", "complete", "partial-tcp-only", "referencegrant-v1", "missing-httproute", "query-error"} {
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
 if [ "$BOOTSTRAP_TEST_SCENARIO" = partial-tcp-only ] && [ "$3" = tcproutes.gateway.networking.k8s.io ]; then echo ''
 elif [ "$BOOTSTRAP_TEST_SCENARIO" = referencegrant-v1 ] && [ "$3" = referencegrants.gateway.networking.k8s.io ]; then echo 'v1 '
 elif [ "$BOOTSTRAP_TEST_SCENARIO" = referencegrant-v1 ] && [ "$3" = tcproutes.gateway.networking.k8s.io ]; then echo ''
 elif [ "$BOOTSTRAP_TEST_SCENARIO" = missing-httproute ] && [ "$3" = httproutes.gateway.networking.k8s.io ]; then echo 'v1beta1 '
 else echo 'v1 v1beta1 v1alpha2 '
 fi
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
			wantOK := scenario == "fresh" || scenario == "complete" || scenario == "partial-tcp-only" || scenario == "referencegrant-v1"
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
			if (scenario == "partial-tcp-only" || scenario == "referencegrant-v1") && (!strings.Contains(string(output), "HTTPRoute") || !strings.Contains(string(output), "tcproutes")) {
				t.Fatalf("expected HTTPRoute reuse note with optional tcproutes warning, got: %s", output)
			}
			if scenario == "missing-httproute" && (!strings.Contains(string(output), "httproutes") || !strings.Contains(string(output), "safe-upgrades")) {
				t.Fatalf("missing actionable core HTTPRoute guidance: %s", output)
			}
		})
	}
}

func TestEnvoyBootstrapOmitsGatewayAPICRDs(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "applied.yaml")
	cmdLog := filepath.Join(dir, "commands.log")
	stub := `#!/bin/sh
printf '%s\n' "$*" >> "$BOOTSTRAP_CMD_LOG"
case "$1 $2" in
  'get crds') exit 0 ;;
  'get deployment') exit 0 ;;
  'create -f') cat "$3" >> "$BOOTSTRAP_TEST_LOG"; exit 0 ;;
  'apply --server-side')
    if [ "$3" = "-f" ]; then cat "$4" >> "$BOOTSTRAP_TEST_LOG"; fi
    exit 0
    ;;
esac
exit 99
`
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
	cmd.Env = append(os.Environ(), "PATH="+dir+":"+os.Getenv("PATH"), "BOOTSTRAP_TEST_LOG="+logPath, "BOOTSTRAP_CMD_LOG="+cmdLog)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("filter failed: %v %s", err, out)
	}
	cmds, _ := os.ReadFile(cmdLog)
	if strings.Contains(string(cmds), "force-conflicts") {
		t.Fatal("unsafe --force-conflicts passed to kubectl")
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

func TestEnvoyBootstrapRegressionScenarios(t *testing.T) {
	manifest := `cat > "$kb_envoy_tmp/install.yaml" <<'MANIFEST'
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: gateways.gateway.networking.k8s.io
spec:
  group: gateway.networking.k8s.io
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata:
  name: safe-upgrades.gateway.networking.k8s.io
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata:
  name: safe-upgrades.gateway.networking.k8s.io
---
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: envoyproxies.gateway.envoyproxy.io
spec:
  group: gateway.envoyproxy.io
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: envoy-gateway
  namespace: envoy-gateway-system
MANIFEST`

	cases := []struct {
		name         string
		wantOK       bool
		wantMutated  bool
		wantContains string
	}{
		{name: "v161-experimental-reuse", wantOK: true, wantMutated: true, wantContains: "Reusing existing Gateway API CRDs"},
		{name: "v161-standard-http-reuse", wantOK: true, wantMutated: true, wantContains: "optional experimental tcproutes"},
		{name: "v17-blocked-refuse", wantOK: false, wantMutated: false, wantContains: "v1.6.1"},
		{name: "v161-missing-httproute-refuse", wantOK: false, wantMutated: false, wantContains: "safe-upgrades"},
		{name: "unknown-channel-refuse", wantOK: false, wantMutated: false, wantContains: "unrecognized channel"},
		{name: "existing-envoy-skip", wantOK: true, wantMutated: false, wantContains: "skipping duplicate installation"},
		{name: "existing-envoy-unready-refuse", wantOK: false, wantMutated: false, wantContains: "not Available"},
		{name: "existing-envoy-mismatch-refuse", wantOK: false, wantMutated: false, wantContains: "does not match expected"},
		{name: "existing-eg-conflict-refuse", wantOK: false, wantMutated: false, wantContains: "refusing Envoy Gateway installation"},
		{name: "fresh-no-gateway-api", wantOK: true, wantMutated: true, wantContains: ""},
		{name: "existing-envoy-crd-reuse", wantOK: true, wantMutated: true, wantContains: "Reusing existing compatible Envoy Gateway CRDs"},
		{name: "query-error-refuse", wantOK: false, wantMutated: false, wantContains: "Cannot inspect existing CRDs"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			cmdLog := filepath.Join(dir, "commands.log")
			appliedLog := filepath.Join(dir, "applied.yaml")
			stub := `#!/bin/sh
printf '%s\n' "$*" >> "$BOOTSTRAP_CMD_LOG"
case "$1 $2" in
  'get crds')
    [ "$BOOTSTRAP_TEST_SCENARIO" != query-error-refuse ] || exit 1
    [ "$BOOTSTRAP_TEST_SCENARIO" != fresh-no-gateway-api ] || exit 0
    echo customresourcedefinition.apiextensions.k8s.io/gateways.gateway.networking.k8s.io
    if [ "$BOOTSTRAP_TEST_SCENARIO" = existing-eg-conflict-refuse ]; then
      echo customresourcedefinition.apiextensions.k8s.io/gatewayclasses.gateway.networking.k8s.io
    fi
    if [ "$BOOTSTRAP_TEST_SCENARIO" = existing-envoy-crd-reuse ]; then
      echo customresourcedefinition.apiextensions.k8s.io/envoyproxies.gateway.envoyproxy.io
    fi
    exit 0
    ;;
  'get gatewayclass')
    if [ "$BOOTSTRAP_TEST_SCENARIO" = existing-eg-conflict-refuse ]; then
      echo example.com/other-controller
    fi
    exit 0
    ;;
  'get crd')
    case "$*" in
      *bundle-version*)
        case "$BOOTSTRAP_TEST_SCENARIO" in
          v17-blocked-refuse) echo 'v1.7.0|experimental||gateway-api|' ;;
          v161-standard-http-reuse|v161-missing-httproute-refuse) echo 'v1.6.1|standard||gateway-api|' ;;
          unknown-channel-refuse) echo 'v1.6.1|nightly||gateway-api|' ;;
          *) echo 'v1.6.1|experimental||gateway-api|' ;;
        esac
        exit 0
        ;;
      *)
        if [ "$BOOTSTRAP_TEST_SCENARIO" = v161-standard-http-reuse ] && [ "$3" = tcproutes.gateway.networking.k8s.io ]; then
          echo ''
        elif [ "$BOOTSTRAP_TEST_SCENARIO" = v161-standard-http-reuse ] && [ "$3" = referencegrants.gateway.networking.k8s.io ]; then
          echo 'v1 '
        elif [ "$BOOTSTRAP_TEST_SCENARIO" = v161-missing-httproute-refuse ] && [ "$3" = httproutes.gateway.networking.k8s.io ]; then
          echo ''
        elif [ "$3" = envoyproxies.gateway.envoyproxy.io ]; then
          echo 'v1alpha1 '
        else
          echo 'v1 v1beta1 v1alpha2 '
        fi
        exit 0
        ;;
    esac
    ;;
  'get deployment')
    case "$*" in
      *containers\[0\].image*)
        if [ "$BOOTSTRAP_TEST_SCENARIO" = existing-envoy-mismatch-refuse ]; then
          echo 'docker.io/envoyproxy/gateway:v1.2.6'
        else
          echo 'docker.io/envoyproxy/gateway:v1.10.1'
        fi
        exit 0
        ;;
      *Available*)
        if [ "$BOOTSTRAP_TEST_SCENARIO" = existing-envoy-unready-refuse ]; then
          echo 'False'
        else
          echo 'True'
        fi
        exit 0
        ;;
      *)
        case "$BOOTSTRAP_TEST_SCENARIO" in
          existing-envoy-skip|existing-envoy-unready-refuse|existing-envoy-mismatch-refuse)
            echo deployment.apps/envoy-gateway
            ;;
        esac
        exit 0
        ;;
    esac
    ;;
  'create -f')
    cat "$3" >> "$BOOTSTRAP_APPLIED_LOG"
    exit 0
    ;;
  'apply --server-side')
    cat "$4" >> "$BOOTSTRAP_APPLIED_LOG"
    exit 0
    ;;
esac
exit 99
`
			if err := os.WriteFile(filepath.Join(dir, "kubectl"), []byte(stub), 0700); err != nil {
				t.Fatal(err)
			}
			cmd := exec.Command("sh", "-c", EnvoyGatewayBootstrapScript(manifest))
			cmd.Env = append(os.Environ(),
				"PATH="+dir+":"+os.Getenv("PATH"),
				"BOOTSTRAP_CMD_LOG="+cmdLog,
				"BOOTSTRAP_APPLIED_LOG="+appliedLog,
				"BOOTSTRAP_TEST_SCENARIO="+tc.name,
			)
			out, err := cmd.CombinedOutput()
			if (err == nil) != tc.wantOK {
				t.Fatalf("success=%v, want %v: %s", err == nil, tc.wantOK, out)
			}
			if tc.wantContains != "" && !strings.Contains(string(out), tc.wantContains) {
				t.Fatalf("output %q missing %q", string(out), tc.wantContains)
			}
			cmds, _ := os.ReadFile(cmdLog)
			mutated := strings.Contains(string(cmds), "create -f") || strings.Contains(string(cmds), "apply --server-side")
			if mutated != tc.wantMutated {
				t.Fatalf("mutated=%v, want %v; commands:\n%s", mutated, tc.wantMutated, cmds)
			}
			if strings.Contains(string(cmds), "force-conflicts") || strings.Contains(string(cmds), "delete ") {
				t.Fatalf("unsafe command executed:\n%s", cmds)
			}
			if tc.wantMutated {
				applied, _ := os.ReadFile(appliedLog)
				if strings.Contains(string(applied), "safe-upgrades.gateway.networking.k8s.io") {
					t.Fatalf("Gateway API ValidatingAdmissionPolicy/Binding must not be overwritten:\n%s", applied)
				}
			}
			if tc.name == "existing-envoy-crd-reuse" {
				applied, _ := os.ReadFile(appliedLog)
				if strings.Contains(string(applied), "envoyproxies.gateway.envoyproxy.io") {
					t.Fatalf("existing Envoy CRD should not have been overwritten:\n%s", applied)
				}
			}
		})
	}
}

func TestEnvoyGatewayClassBootstrapScript(t *testing.T) {
	for _, tc := range []struct {
		name         string
		wantOK       bool
		wantCreate   bool
		wantContains string
	}{
		{name: "fresh", wantOK: true, wantCreate: true},
		{name: "matching", wantOK: true, wantCreate: false, wantContains: "Reusing existing GatewayClass eg"},
		{name: "conflict", wantOK: false, wantCreate: false, wantContains: "refusing overwrite"},
		{name: "query-error", wantOK: false, wantCreate: false, wantContains: "Cannot inspect existing GatewayClass eg"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			cmdLog := filepath.Join(dir, "commands.log")
			stub := `#!/bin/sh
printf '%s\n' "$*" >> "$BOOTSTRAP_CMD_LOG"
case "$1 $2" in
  'get gatewayclass')
    case "$BOOTSTRAP_TEST_SCENARIO" in
      query-error) exit 1 ;;
      matching) echo 'gateway.envoyproxy.io/gatewayclass-controller' ;;
      conflict) echo 'example.com/other-controller' ;;
    esac
    exit 0
    ;;
  'create -f')
    cat >/dev/null
    exit 0
    ;;
esac
exit 99
`
			if err := os.WriteFile(filepath.Join(dir, "kubectl"), []byte(stub), 0700); err != nil {
				t.Fatal(err)
			}
			cmd := exec.Command("sh", "-c", EnvoyGatewayClassBootstrapScript())
			cmd.Env = append(os.Environ(),
				"PATH="+dir+":"+os.Getenv("PATH"),
				"BOOTSTRAP_CMD_LOG="+cmdLog,
				"BOOTSTRAP_TEST_SCENARIO="+tc.name,
			)
			out, err := cmd.CombinedOutput()
			if (err == nil) != tc.wantOK {
				t.Fatalf("success=%v, want %v: %s", err == nil, tc.wantOK, out)
			}
			if tc.wantContains != "" && !strings.Contains(string(out), tc.wantContains) {
				t.Fatalf("output %q missing %q", string(out), tc.wantContains)
			}
			cmds, _ := os.ReadFile(cmdLog)
			if strings.Contains(string(cmds), "apply") {
				t.Fatalf("must not use kubectl apply for GatewayClass eg:\n%s", cmds)
			}
			if strings.Contains(string(cmds), "create -f") != tc.wantCreate {
				t.Fatalf("create=%v, want %v; commands:\n%s", strings.Contains(string(cmds), "create -f"), tc.wantCreate, cmds)
			}
		})
	}
}
