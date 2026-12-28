#!/bin/sh
# Repeatable offline builder for KubeBerth's embedded Traefik (Gateway API) plugin package.
# Usage:
#   ./internal/plugincenter/build_builtin_traefik.sh /path/to/traefik-43.4.0.tgz [output.tgz]
#
# Does NOT download from the network, does NOT invent China mirrors, and does NOT
# connect to any private registry or Kubernetes cluster.
set -eu

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  echo "Usage: $0 /path/to/traefik-43.4.0.tgz [output.tgz]" >&2
  exit 1
fi

UPSTREAM_TGZ="$1"
if [ ! -f "$UPSTREAM_TGZ" ]; then
  echo "Upstream Traefik chart not found: $UPSTREAM_TGZ" >&2
  exit 1
fi

if ! command -v helm >/dev/null 2>&1; then
  echo "helm is required to render the upstream chart offline" >&2
  exit 1
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "python3 is required to produce a deterministic .tgz archive" >&2
  exit 1
fi

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
OUT_TGZ="${2:-$SCRIPT_DIR/builtin/traefik-0.1.0.tgz}"

PKG_VERSION="0.1.0"
CHART_VERSION="43.4.0"
TRAEFIK_VERSION="v3.8.3"
EXPECTED_UPSTREAM_SHA256="5a76c662e184b27149eb920fdefe45a1cc32f8bd564fbaa5b861f5112daa9233"
GATEWAY_API_REQ="1.7"
NAMESPACE="kubeberth-traefik"
RELEASE_NAME="kubeberth-traefik"
GATEWAY_CLASS="kubeberth-traefik"

ACTUAL_SHA256=$(shasum -a 256 "$UPSTREAM_TGZ" | awk '{print $1}')
if [ "$ACTUAL_SHA256" != "$EXPECTED_UPSTREAM_SHA256" ]; then
  echo "Upstream chart SHA-256 mismatch: got $ACTUAL_SHA256, want $EXPECTED_UPSTREAM_SHA256" >&2
  exit 1
fi

CHART_META=$(helm show chart "$UPSTREAM_TGZ")
if ! printf '%s\n' "$CHART_META" | grep -q "^version: ${CHART_VERSION}$"; then
  echo "Expected Traefik chart version ${CHART_VERSION} in $UPSTREAM_TGZ" >&2
  exit 1
fi
if ! printf '%s\n' "$CHART_META" | grep -q "^appVersion: ${TRAEFIK_VERSION}$"; then
  echo "Expected Traefik appVersion ${TRAEFIK_VERSION} in $UPSTREAM_TGZ" >&2
  exit 1
fi

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

STAGE="$WORK/traefik"
mkdir -p "$STAGE/manifests"

tar -xzOf "$UPSTREAM_TGZ" traefik/LICENSE > "$STAGE/LICENSE"

cat > "$STAGE/manifests/namespace.yaml" <<EOF
apiVersion: v1
kind: Namespace
metadata:
  name: ${NAMESPACE}
  labels:
    app.kubernetes.io/name: traefik
    app.kubernetes.io/managed-by: kubeberth
EOF

helm template "$RELEASE_NAME" "$UPSTREAM_TGZ" \
  --namespace "$NAMESPACE" \
  --skip-crds \
  --set image.registry=docker.io \
  --set image.repository=traefik \
  --set image.tag="$TRAEFIK_VERSION" \
  --set providers.kubernetesGateway.enabled=true \
  --set providers.kubernetesGateway.gatewayClass="$GATEWAY_CLASS" \
  --set providers.kubernetesCRD.enabled=false \
  --set providers.kubernetesIngress.enabled=false \
  --set providers.kubernetesIngressNGINX.enabled=false \
  --set providers.file.enabled=false \
  --set ingressClass.enabled=false \
  --set ingressClass.isDefaultClass=false \
  --set gateway.enabled=false \
  --set gatewayClass.enabled=true \
  --set gatewayClass.name="$GATEWAY_CLASS" \
  --set api.dashboard=false \
  --set api.insecure=false \
  --set api.debug=false \
  --set ports.traefik.expose.default=false \
  --set ports.web.expose.default=true \
  --set ports.web.exposedPort=80 \
  --set ports.web.port=8000 \
  --set ports.websecure.expose.default=true \
  --set ports.websecure.exposedPort=443 \
  --set ports.websecure.port=8443 \
  --set service.enabled=true \
  --set global.checkNewVersion=false \
  --set global.sendAnonymousUsage=false \
  --set deployment.kind=Deployment \
  --set deployment.replicas=1 \
  > "$STAGE/manifests/install.yaml"

cat > "$STAGE/plugin.yaml" <<EOF
apiVersion: kubeberth.io/v1alpha1
kind: PluginPackage
metadata:
  id: traefik
  name: traefik
  displayName: Traefik (Gateway API)
  displayNameZh: Traefik 网关控制器 (Gateway API)
  version: ${PKG_VERSION}
  category: gateway
  license: Apache-2.0
  homepage: https://github.com/traefik/traefik
  description: Deploys Traefik ${TRAEFIK_VERSION} (Gateway API only, fixed GatewayClass \`${GATEWAY_CLASS}\`, namespace \`${NAMESPACE}\`). Requires Gateway API ${GATEWAY_API_REQ} CRDs. Admins create Gateway resources separately; Service 80/443 map to HTTP/HTTPS listener ports 8000/8443 (type LoadBalancer may provision a billable cloud LB). Disables dashboard, Ingress, IngressClass, and CRD provider; no CRDs or unverified mirrors bundled.
  descriptionZh: 在隔离命名空间 \`${NAMESPACE}\` 部署 Traefik ${TRAEFIK_VERSION}（仅启用 Gateway API，固定 GatewayClass \`${GATEWAY_CLASS}\`）。需预装 Gateway API ${GATEWAY_API_REQ} CRD；管理员需另建 Gateway。Service 80/443 对应 HTTP/HTTPS 监听端口 8000/8443（LoadBalancer 环境会申请负载均衡并可能产生费用）。已禁用 Dashboard、Ingress、IngressClass 与 CRD provider，不自带 CRD 或未验证镜像源。
spec:
  type: route-provider
  displayTier: infrastructure
  gatewayKind: traefik
  installMode: k8s-manifest
  targetNamespace: ${NAMESPACE}
  uiSlots: []
  capabilities:
    - route-provider
    - gateway-api-http
  aiTools: []
  images:
    - name: traefik
      upstream: docker.io/traefik:${TRAEFIK_VERSION}
  manifests:
    - path: manifests/namespace.yaml
      optional: false
    - path: manifests/install.yaml
      optional: false
  configSchema: []
EOF

cat > "$STAGE/README.md" <<EOF
# Traefik (Gateway API)

This offline package is rendered deterministically from the verified upstream
Traefik Helm chart \`traefik-${CHART_VERSION}.tgz\` (SHA-256: \`${EXPECTED_UPSTREAM_SHA256}\`,
Traefik \`${TRAEFIK_VERSION}\`, Apache-2.0).

## Prerequisites

- Standard Kubernetes Gateway API \`${GATEWAY_API_REQ}\` CRDs must already be installed in the cluster.
- This package does **not** bundle, modify, or downgrade CRDs, ValidatingAdmissionPolicy,
  IngressClass, or existing cluster Gateways.

## Installed Resources & Isolation

- Namespace: \`${NAMESPACE}\`
- GatewayClass: \`${GATEWAY_CLASS}\` (\`controllerName: traefik.io/gateway-controller\`)
- Deployment: \`${RELEASE_NAME}\` (1 replica, \`docker.io/traefik:${TRAEFIK_VERSION}\`)
- Service: \`${RELEASE_NAME}\` (\`type: LoadBalancer\`, no \`hostPort\`, \`hostNetwork: false\`)
- ServiceAccount / Role / RoleBinding: \`${RELEASE_NAME}\` (namespace \`${NAMESPACE}\`)
- ClusterRole / ClusterRoleBinding: \`${RELEASE_NAME}-${RELEASE_NAME}\`

Enabled provider: Kubernetes Gateway API only (scoped to \`--providers.kubernetesgateway.gatewayClass=${GATEWAY_CLASS}\`).
Disabled: Ingress, IngressClass, CRD provider, IngressNGINX provider, File provider,
Dashboard, insecure API, debug API, telemetry, and default business Gateway.

## Port Mapping

| Entrypoint | Service External Port | Container / Gateway Listener Port | Exposed on Service |
| --- | --- | --- | --- |
| \`web\` (HTTP) | \`80/TCP\` | \`8000/TCP\` | Yes |
| \`websecure\` (HTTPS) | \`443/TCP\` | \`8443/TCP\` | Yes |
| \`traefik\` (\`/ping\` probe) | — | \`8080/TCP\` | No |
| \`metrics\` (Prometheus) | — | \`9100/TCP\` | No |

No \`hostPort\` is requested. Control-plane/dashboard ports are not exposed.
No unverified China mirrors or private registries are bundled.
In environments with a LoadBalancer controller, Service \`type: LoadBalancer\` may provision an external load balancer and incur costs.
Admins create their own \`Gateway\` resources referencing fixed \`gatewayClassName: ${GATEWAY_CLASS}\` with listener ports \`8000\` (HTTP) / \`8443\` (HTTPS).

---

本离线包由已核验上游 Helm chart \`traefik-${CHART_VERSION}.tgz\`（SHA-256: \`${EXPECTED_UPSTREAM_SHA256}\`，
Traefik \`${TRAEFIK_VERSION}\`，Apache-2.0）离线确定性渲染生成。

- 要求集群预先安装标准 Gateway API \`${GATEWAY_API_REQ}\` CRD；本包不自带、不修改、不降级任何 CRD 或准入策略。
- 仅启用 Kubernetes Gateway API provider，固定使用 GatewayClass \`${GATEWAY_CLASS}\`，管理员需另建 \`Gateway\`。
- 禁用 Ingress、IngressClass、CRD provider、Dashboard、非安全 API、遥测及默认业务 Gateway。
- Service 仅对外暴露 \`80 -> 8000\`（HTTP）和 \`443 -> 8443\`（HTTPS），不抢占 \`hostPort\`，不暴露控制面端口。
- 在支持 \`LoadBalancer\` 的集群中，安装会申请外部负载均衡并可能产生费用。
- 未内置未验证的国内镜像或私服地址。
EOF

mkdir -p "$(dirname -- "$OUT_TGZ")"
python3 - "$WORK" "$OUT_TGZ" <<'PY'
import gzip
import os
import sys
import tarfile

work_dir, out_path = sys.argv[1], sys.argv[2]
members = [
    "traefik/LICENSE",
    "traefik/README.md",
    "traefik/manifests/install.yaml",
    "traefik/manifests/namespace.yaml",
    "traefik/plugin.yaml",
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

echo "Built $OUT_TGZ ($(shasum -a 256 "$OUT_TGZ" | awk '{print $1}'))"
