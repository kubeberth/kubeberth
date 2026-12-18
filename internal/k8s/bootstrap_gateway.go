package k8s

// GatewayAPIBootstrapScript reuses compatible existing CRDs without taking ownership.
// The caller sets KUBECONFIG and supplies a create-only install command for a fresh cluster.
func GatewayAPIBootstrapScript(createCommand string) string {
	return `set -eu
all_crds=$(kubectl get crds -o name) || { echo 'Cannot inspect existing CRDs; refusing Gateway API installation.' >&2; exit 1; }
case "$all_crds" in
  *'.gateway.networking.k8s.io'*)
    missing=''
    for required in gatewayclasses:v1 gateways:v1 httproutes:v1 referencegrants:v1beta1 tcproutes:v1alpha2; do
      crd=${required%:*}.gateway.networking.k8s.io
      version=${required#*:}
      versions=$(kubectl get crd "$crd" --ignore-not-found -o 'jsonpath={range .spec.versions[?(@.served==true)]}{.name}{" "}{end}') || { echo 'Cannot inspect Gateway API versions; refusing changes.' >&2; exit 1; }
      case " $versions " in
        *" $version "*) ;;
        *) missing="$missing $crd/$version" ;;
      esac
    done
    if [ -n "$missing" ]; then
      echo "Existing Gateway API CRDs are missing required served versions:$missing" >&2
      echo 'No CRDs were modified. Check the installed controller and Gateway API compatibility; ask the cluster administrator to install compatible missing experimental CRDs manually, then retry. Do not downgrade or force ownership.' >&2
      exit 1
    fi
    echo 'Reusing existing Gateway API CRDs with required HTTPRoute and experimental TCPRoute versions; no CRDs modified.'
    ;;
  *)
` + createCommand + `
    ;;
esac
`
}

// EnvoyGatewayBootstrapScript removes Gateway API CRDs bundled with Envoy's manifest.
// Existing API ownership/version decisions remain with GatewayAPIBootstrapScript.
func EnvoyGatewayBootstrapScript(downloadCommand string) string {
	return `set -eu
kb_envoy_tmp=$(mktemp -d)
trap 'rm -rf "$kb_envoy_tmp"' EXIT
` + downloadCommand + `
awk '
function emit() {
  crd = doc ~ /CustomResourceDefinition/
  yaml_crd = doc ~ /(^|\n)["\047]?kind["\047]?:[[:space:]]*["\047]?CustomResourceDefinition["\047]?([[:space:]]|$)/
  yaml_group = doc ~ /(^|\n)[[:space:]]+["\047]?group["\047]?:[[:space:]]*["\047]?[a-zA-Z0-9.-]+["\047]?([[:space:]]|$)/
  if (crd && (!yaml_crd || !yaml_group)) {
    print "Unsupported CRD manifest structure; no resources applied. Use separate standard YAML documents and retry." > "/dev/stderr"
    exit 1
  }
  gateway_group = doc ~ /(^|\n)[[:space:]]+["\047]?group["\047]?:[[:space:]]*["\047]?gateway[.]networking[.]k8s[.]io["\047]?([[:space:]]|$)/
  if (doc ~ /[^[:space:]]/ && !(yaml_crd && gateway_group)) print "---\n" doc
  doc=""
}
/^---[[:space:]]*$/ { emit(); next }
{ doc=doc $0 "\n" }
END { emit() }
' "$kb_envoy_tmp/install.yaml" > "$kb_envoy_tmp/controller.yaml"
kubectl apply --server-side -f "$kb_envoy_tmp/controller.yaml"
`
}
