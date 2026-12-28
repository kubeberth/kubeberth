#!/bin/sh
# Repeatable builder for KubeBerth's embedded Envoy Gateway plugin package.
# Usage:
#   ./internal/plugincenter/build_builtin_envoy.sh /path/to/envoy-1.10.1-install.yaml [output.tgz] [seed.tgz]
#
# Does NOT download from the network, does NOT invent China mirrors, and does NOT
# connect to any private registry or Kubernetes cluster.
set -eu

if [ "$#" -lt 1 ] || [ "$#" -gt 3 ]; then
  echo "Usage: $0 /path/to/envoy-1.10.1-install.yaml [output.tgz] [seed.tgz]" >&2
  exit 1
fi

UPSTREAM_YAML="$1"
if [ ! -f "$UPSTREAM_YAML" ]; then
  echo "Upstream manifest not found: $UPSTREAM_YAML" >&2
  exit 1
fi

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
OUT_TGZ="${2:-$SCRIPT_DIR/builtin/envoy-gateway-0.1.2.tgz}"
SEED_ARG="${3:-}"

PKG_VERSION="0.1.2"
ENVOY_VERSION="v1.10.1"
GATEWAY_API_VERSION="v1.6.1"
EXPECTED_SHA256="fee298f4b50aecf1e61a356ca89df7efa12b07e897ed1e1a86f57e9fbe0ffb70"

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_SHA256=$(sha256sum "$UPSTREAM_YAML" | awk '{print $1}')
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL_SHA256=$(shasum -a 256 "$UPSTREAM_YAML" | awk '{print $1}')
else
  echo "Missing sha256sum or shasum tool to verify upstream manifest digest" >&2
  exit 1
fi

if [ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]; then
  echo "Upstream manifest SHA256 mismatch: expected $EXPECTED_SHA256, got $ACTUAL_SHA256" >&2
  exit 1
fi

if ! grep -q "envoyproxy/gateway:${ENVOY_VERSION}" "$UPSTREAM_YAML"; then
  echo "Expected Envoy Gateway controller image ${ENVOY_VERSION} in $UPSTREAM_YAML" >&2
  exit 1
fi
if ! grep -q "gateway.networking.k8s.io/bundle-version: ${GATEWAY_API_VERSION}" "$UPSTREAM_YAML"; then
  echo "Expected Gateway API bundle-version ${GATEWAY_API_VERSION} in $UPSTREAM_YAML" >&2
  exit 1
fi

SEED_TGZ=""
if [ -n "$SEED_ARG" ] && [ -f "$SEED_ARG" ]; then
  SEED_TGZ="$SEED_ARG"
elif [ -f "$SCRIPT_DIR/builtin/envoy-gateway-0.1.2.tgz" ]; then
  SEED_TGZ="$SCRIPT_DIR/builtin/envoy-gateway-0.1.2.tgz"
elif [ -f "$SCRIPT_DIR/builtin/envoy-gateway-0.1.1.tgz" ]; then
  SEED_TGZ="$SCRIPT_DIR/builtin/envoy-gateway-0.1.1.tgz"
elif [ -f "$OUT_TGZ" ]; then
  SEED_TGZ="$OUT_TGZ"
else
  echo "Cannot locate existing LICENSE / gatewayclass.yaml seed tarball" >&2
  exit 1
fi

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

STAGE="$WORK/envoy-gateway"
mkdir -p "$STAGE/manifests"

tar -xzf "$SEED_TGZ" -C "$WORK" envoy-gateway/LICENSE envoy-gateway/LICENSE.gateway-api envoy-gateway/manifests/gatewayclass.yaml

cp "$UPSTREAM_YAML" "$STAGE/manifests/install.yaml"

cat > "$STAGE/plugin.yaml" <<EOF
apiVersion: kubeberth.io/v1alpha1
kind: PluginPackage
metadata:
  id: envoy-gateway
  name: envoy-gateway
  displayName: Envoy Gateway (Gateway API)
  displayNameZh: Envoy Gateway 网关控制器
  version: ${PKG_VERSION}
  category: gateway
  license: Apache-2.0
  homepage: https://github.com/kubeberth/plugins/tree/main/plugins/envoy-gateway
  description: Installs Gateway API ${GATEWAY_API_VERSION} (with safe-upgrades admission policy), Envoy Gateway ${ENVOY_VERSION}, and GatewayClass \`eg\` for HTTP/TCP routing. Official compatibility matrix covers up to Gateway API ${GATEWAY_API_VERSION}; clusters with Gateway API v1.7+ are blocked before any write. No built-in private or third-party mirrors are bundled.
  descriptionZh: 使用包内上游清单安装 Gateway API ${GATEWAY_API_VERSION}（含 safe-upgrades 准入保护策略）、Envoy Gateway ${ENVOY_VERSION} 和 GatewayClass \`eg\`，支持 HTTP/TCP 路由。官方兼容矩阵最高覆盖 Gateway API ${GATEWAY_API_VERSION}；检测到既有 v1.7+ 会在写入前阻止安装，不降级。未内置私服或伪造镜像地址。
spec:
  type: route-provider
  displayTier: infrastructure
  gatewayKind: envoy-gateway
  installMode: k8s-manifest
  targetNamespace: envoy-gateway-system
  uiSlots: []
  capabilities:
    - route-provider
    - gateway-api-http
    - gateway-api-tcp
  aiTools: []
  images:
    - name: gateway
      upstream: docker.io/envoyproxy/gateway:${ENVOY_VERSION}
    - name: ratelimit
      upstream: docker.io/envoyproxy/ratelimit:a7a61514
  manifests:
    # Upstream Envoy Gateway ${ENVOY_VERSION} manifest bundles Gateway API ${GATEWAY_API_VERSION} and safe-upgrades admission resources.
    - path: manifests/install.yaml
      optional: false
    - path: manifests/gatewayclass.yaml
      optional: false
  configSchema:
    - key: gatewayClassName
      label: GatewayClass Name
      labelZh: GatewayClass 名称
      type: string
      default: eg
      required: true
    - key: useChinaMirror
      label: Use China Image Mirror
      labelZh: 启用国内镜像加速
      type: boolean
      default: false
      required: false
EOF

cat > "$STAGE/README.md" <<EOF
# Envoy Gateway

This package contains the unmodified Envoy Gateway ${ENVOY_VERSION} install manifest
and a KubeBerth GatewayClass named \`eg\`. The upstream manifest bundles the matched
Gateway API ${GATEWAY_API_VERSION} CRDs (including HTTPRoute v1 and optional experimental
TCPRoute v1alpha2) and \`safe-upgrades.gateway.networking.k8s.io\` ValidatingAdmissionPolicy
and ValidatingAdmissionPolicyBinding. Both projects use Apache-2.0.

Official compatibility matrix for Envoy Gateway ${ENVOY_VERSION} covers up to
Gateway API ${GATEWAY_API_VERSION}. If a cluster already runs Gateway API v1.7+,
installation aborts before any write instead of downgrading CRDs or disabling
\`safe-upgrades\`. Reuse existing compatible CRDs, policies, and controllers.

No fake China mirrors or private registries are bundled. Cluster nodes need access
to the upstream container images or an administrator-configured mirror.

本包包含 Envoy Gateway ${ENVOY_VERSION} 官方安装清单和默认 GatewayClass \`eg\`。
上游清单已内置配套的 Gateway API ${GATEWAY_API_VERSION} CRD 以及
\`safe-upgrades.gateway.networking.k8s.io\` 准入保护策略和绑定。
官方兼容矩阵最高覆盖 Gateway API ${GATEWAY_API_VERSION}；检测到既有 v1.7+ 时会在
任何写入前停止，不降级、不覆盖或接管共享安全策略。未内置伪造国内镜像或私服地址。
EOF

if ! command -v python3 >/dev/null 2>&1; then
  echo "python3 is required to produce a deterministic .tgz archive" >&2
  exit 1
fi

mkdir -p "$(dirname -- "$OUT_TGZ")"
python3 - "$WORK" "$OUT_TGZ" <<'PY'
import gzip
import os
import sys
import tarfile

work_dir, out_path = sys.argv[1], sys.argv[2]
members = [
    "envoy-gateway/LICENSE",
    "envoy-gateway/LICENSE.gateway-api",
    "envoy-gateway/README.md",
    "envoy-gateway/manifests/gatewayclass.yaml",
    "envoy-gateway/manifests/install.yaml",
    "envoy-gateway/plugin.yaml",
]

with open(out_path, "wb") as raw_file:
    with gzip.GzipFile(filename="", mode="wb", fileobj=raw_file, mtime=0) as gz:
        with tarfile.open(fileobj=gz, mode="w", format=tarfile.USTAR_FORMAT) as tf:
            for rel in members:
                full = os.path.join(work_dir, rel)
                info = tf.gettarinfo(full, arcname=rel)
                info.uid = 0
                info.gid = 0
                info.uname = ""
                info.gname = ""
                info.mtime = 0
                info.mode = 0o644
                with open(full, "rb") as f:
                    tf.addfile(info, f)
PY

echo "Built $OUT_TGZ"
