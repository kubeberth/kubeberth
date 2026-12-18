package server

import "github.com/kubeberth/kubeberth/internal/k8s"

func clusterBootstrapManifestScripts(sources k8s.BootstrapSources) (gateway, envoy string) {
	gateway = `set -eu
KC=/etc/rancher/k3s/k3s.yaml
[ -f /etc/rancher/rke2/rke2.yaml ] && KC=/etc/rancher/rke2/rke2.yaml
export KUBECONFIG=$KC
` + sources.GatewayScript()
	envoy = `set -eu
KC=/etc/rancher/k3s/k3s.yaml
[ -f /etc/rancher/rke2/rke2.yaml ] && KC=/etc/rancher/rke2/rke2.yaml
export KUBECONFIG=$KC
` + sources.EnvoyScript() + `
KUBECONFIG=$KC kubectl wait --timeout=5m -n envoy-gateway-system deployment/envoy-gateway --for=condition=Available
KUBECONFIG=$KC kubectl apply -f - <<'EOF'
apiVersion: gateway.networking.k8s.io/v1
kind: GatewayClass
metadata:
  name: eg
spec:
  controllerName: gateway.envoyproxy.io/gatewayclass-controller
EOF`
	return
}
