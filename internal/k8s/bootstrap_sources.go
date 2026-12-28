package k8s

import (
	"fmt"
	"net/url"
	"path/filepath"
	"strings"
	"unicode"
)

const GatewayAPIManifestURL = "https://github.com/kubernetes-sigs/gateway-api/releases/download/v1.6.1/experimental-install.yaml"
const EnvoyGatewayManifestURL = "https://github.com/envoyproxy/gateway/releases/download/v1.10.1/install.yaml"

// BootstrapSources are administrator-trusted manifests on the target host/network.
// Explicit sources override the proxy. No implicit third-party fallback is used.
type BootstrapSources struct {
	GitHubReleaseProxy string `json:"githubReleaseProxy"`
	GatewayAPISource   string `json:"gatewayApiSource"`
	EnvoyGatewaySource string `json:"envoyGatewaySource"`
}

func validateBootstrapURL(value string) error {
	u, err := url.Parse(value)
	if err != nil || u == nil || (u.Scheme != "https" && u.Scheme != "http") || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || strings.ContainsAny(value, "?#") {
		return fmt.Errorf("use an HTTP(S) URL without credentials, query or fragment")
	}
	return nil
}

func (s BootstrapSources) Validate() error {
	for _, field := range []struct {
		name, value string
		proxy       bool
	}{
		{"githubReleaseProxy", s.GitHubReleaseProxy, true},
		{"gatewayApiSource", s.GatewayAPISource, false},
		{"envoyGatewaySource", s.EnvoyGatewaySource, false},
	} {
		if field.value == "" {
			continue
		}
		if strings.ContainsFunc(field.value, unicode.IsControl) || strings.TrimSpace(field.value) != field.value {
			return fmt.Errorf("%s: control characters or surrounding whitespace are not allowed", field.name)
		}
		if !field.proxy && filepath.IsAbs(field.value) {
			continue
		}
		if err := validateBootstrapURL(field.value); err != nil {
			return fmt.Errorf("%s: %s; manifest sources also accept absolute target-host paths", field.name, err)
		}
	}
	return nil
}

func bootstrapQuote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", "'\"'\"'") + "'"
}

func (s BootstrapSources) source(explicit, official string) string {
	if explicit != "" {
		return explicit
	}
	if s.GitHubReleaseProxy != "" {
		return strings.TrimRight(s.GitHubReleaseProxy, "/") + "/" + official
	}
	return official
}

// download never streams a partial download into kubectl or emits source addresses.
func bootstrapDownload(source, destination string) string {
	failure := " || { echo 'Manifest unavailable (download limit 180s). Check the trusted file source/proxy or copy the manifest to the target host and retry with an absolute path. No automatic fallback was attempted.' >&2; exit 1; }"
	if filepath.IsAbs(source) {
		return "cp -- " + bootstrapQuote(source) + " " + destination + " 2>/dev/null" + failure
	}
	return "curl -fsL --proto '=http,https' --proto-redir '=http,https' --connect-timeout 15 --max-time 180 " + bootstrapQuote(source) + " -o " + destination + " 2>/dev/null" + failure
}

func (s BootstrapSources) GatewayScript() string {
	create := `kb_gateway_tmp=$(mktemp -d)
trap 'rm -rf "$kb_gateway_tmp"' EXIT
` + bootstrapDownload(s.source(s.GatewayAPISource, GatewayAPIManifestURL), `"$kb_gateway_tmp/install.yaml"`) + `
kubectl create -f "$kb_gateway_tmp/install.yaml"`
	return GatewayAPIBootstrapScript(create)
}

func (s BootstrapSources) EnvoyScript() string {
	return EnvoyGatewayBootstrapScript(bootstrapDownload(s.source(s.EnvoyGatewaySource, EnvoyGatewayManifestURL), `"$kb_envoy_tmp/install.yaml"`))
}

// Preserve administrator configuration and skip mirrors on existing clusters.
func ChinaRegistryBootstrapScript() string {
	return `set -eu
if [ -e /etc/rancher/k3s/k3s.yaml ] || [ -e /etc/rancher/rke2/rke2.yaml ] || [ -e /etc/rancher/k3s/registries.yaml ]; then
 echo 'Preserving existing cluster/registry configuration; China mirrors were not changed.'
else
 mkdir -p /etc/rancher/k3s
 (set -C; cat > /etc/rancher/k3s/registries.yaml <<'KB_MIRRORS'
mirrors:
  "docker.io":
    endpoint:
      - "https://docker.m.daocloud.io"
      - "https://docker.1ms.run"
  "registry.k8s.io":
    endpoint:
      - "https://k8s.m.daocloud.io"
  "gcr.io":
    endpoint:
      - "https://gcr.m.daocloud.io"
  "ghcr.io":
    endpoint:
      - "https://ghcr.m.daocloud.io"
KB_MIRRORS
 )
fi`
}

func K3sBootstrapScript(china bool) string {
	source := "https://get.k3s.io"
	env := ""
	if china {
		source = "https://rancher-mirror.rancher.cn/k3s/k3s-install.sh"
		env = "INSTALL_K3S_MIRROR=cn "
	}
	return `set -eu
if [ -e /etc/rancher/k3s/k3s.yaml ] || [ -e /etc/rancher/rke2/rke2.yaml ]; then
 echo 'Existing cluster detected; skipping k3s installation.'
else
 kb_k3s_tmp=$(mktemp -d)
 trap 'rm -rf "$kb_k3s_tmp"' EXIT
 curl -fsL --connect-timeout 15 --max-time 180 ` + source + ` -o "$kb_k3s_tmp/install.sh" || { echo 'k3s installer download failed within 180s; check network or install k3s manually before retrying.' >&2; exit 1; }
 ` + env + `INSTALL_K3S_EXEC='--disable traefik' sh "$kb_k3s_tmp/install.sh"
fi`
}
