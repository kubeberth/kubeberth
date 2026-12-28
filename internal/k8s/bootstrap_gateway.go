package k8s

// gatewayAPICompatCheckShell verifies existing Gateway API CRDs without modifying them.
// Requires $all_crds to be populated via `kubectl get crds -o name`.
func gatewayAPICompatCheckShell() string {
	return `    missing=''
    missing_exp=''
    bad_channel=''
    too_new=''
    found_info=''
    for required in gatewayclasses:v1 gateways:v1 httproutes:v1 referencegrants:v1,v1beta1; do
      crd=${required%:*}.gateway.networking.k8s.io
      accepted_versions=${required#*:}
      versions=$(kubectl get crd "$crd" --ignore-not-found -o 'jsonpath={range .spec.versions[?(@.served==true)]}{.name}{" "}{end}') || { echo "Cannot inspect Gateway API CRD $crd versions; refusing changes." >&2; exit 1; }
      meta=$(kubectl get crd "$crd" --ignore-not-found -o 'jsonpath={.metadata.annotations.gateway\.networking\.k8s\.io/bundle-version}|{.metadata.annotations.gateway\.networking\.k8s\.io/channel}|{.metadata.labels.app\.kubernetes\.io/managed-by}|{.metadata.annotations.meta\.helm\.sh/release-name}|{.metadata.managedFields[0].manager}' 2>/dev/null || true)
      case "$meta" in
        *'|'*)
        bver=$(printf '%s' "$meta" | cut -d'|' -f1)
        chan=$(printf '%s' "$meta" | cut -d'|' -f2)
        mby=$(printf '%s' "$meta" | cut -d'|' -f3)
        hrel=$(printf '%s' "$meta" | cut -d'|' -f4)
        mgr=$(printf '%s' "$meta" | cut -d'|' -f5)
        owner=${hrel:-${mby:-${mgr:-unknown}}}
        if [ -n "$bver" ]; then
          clean_v=${bver#v}
          clean_v=${clean_v%%[-+]*}
          maj=$(printf '%s' "$clean_v" | cut -d'.' -f1)
          min=$(printf '%s' "$clean_v" | cut -d'.' -f2)
          pat=$(printf '%s' "$clean_v" | cut -d'.' -f3)
          case "$maj.$min.$pat" in
            [0-9]*.[0-9]*.[0-9]*)
              if [ "$maj" -gt 1 ] || { [ "$maj" -eq 1 ] && [ "$min" -gt 6 ]; } || { [ "$maj" -eq 1 ] && [ "$min" -eq 6 ] && [ "$pat" -gt 1 ]; }; then
                too_new="$too_new $crd(version=$bver,channel=${chan:-unknown},owner=$owner)"
              fi
              ;;
          esac
        fi
        if [ -n "$chan" ] && [ "$chan" != "experimental" ] && [ "$chan" != "standard" ]; then
          bad_channel="$bad_channel $crd(channel=$chan,version=${bver:-unknown},owner=$owner)"
        fi
        if [ -z "$found_info" ] && { [ -n "$bver" ] || [ -n "$chan" ]; }; then
          found_info="version=${bver:-unknown} channel=${chan:-unknown} owner=$owner"
        fi
        ;;
      esac
      ok_ver=''
      old_ifs=$IFS
      IFS=','
      for v in $accepted_versions; do
        case " $versions " in
          *" $v "*) ok_ver=1 ;;
        esac
      done
      IFS=$old_ifs
      if [ -z "$ok_ver" ]; then
        missing="$missing $crd/$accepted_versions"
      fi
    done
    # TCPRoute v1alpha2 is experimental and optional for ordinary HTTPRoute traffic.
    tcp_versions=$(kubectl get crd tcproutes.gateway.networking.k8s.io --ignore-not-found -o 'jsonpath={range .spec.versions[?(@.served==true)]}{.name}{" "}{end}') || { echo 'Cannot inspect Gateway API CRD tcproutes.gateway.networking.k8s.io versions; refusing changes.' >&2; exit 1; }
    case " $tcp_versions " in
      *" v1alpha2 "*) ;;
      *) missing_exp='tcproutes.gateway.networking.k8s.io/v1alpha2' ;;
    esac
    if [ -n "$too_new" ]; then
      echo "Existing Gateway API CRDs exceed Envoy Gateway v1.10.1 official compatibility matrix (max v1.6.1):$too_new" >&2
      echo 'No CRDs or admission policies were modified. Reuse the existing or a compatible gateway; do not downgrade Gateway API CRDs or disable safe-upgrades.' >&2
      exit 1
    fi
    if [ -n "$bad_channel" ]; then
      echo "Existing Gateway API CRDs have unrecognized channel:$bad_channel" >&2
      echo 'No CRDs or admission policies were modified. Do not disable safe-upgrades, downgrade Gateway API CRDs, or force ownership.' >&2
      exit 1
    fi
    if [ -n "$missing" ]; then
      if [ -n "$found_info" ]; then
        echo "Existing Gateway API CRDs ($found_info) are missing required core served versions:$missing" >&2
      else
        echo "Existing Gateway API CRDs are missing required core served versions:$missing" >&2
      fi
      echo 'No CRDs were modified. Check the installed controller and Gateway API compatibility; ask the cluster administrator to install compatible CRDs manually, then retry. Do not disable safe-upgrades, downgrade, or force ownership.' >&2
      exit 1
    fi
    if [ -n "$missing_exp" ]; then
      if [ -n "$found_info" ]; then
        echo "Reusing existing Gateway API CRDs ($found_info) for HTTPRoute; optional experimental $missing_exp is not installed (TCP routing unavailable unless installed manually). No CRDs modified."
      else
        echo "Reusing existing Gateway API CRDs for HTTPRoute; optional experimental $missing_exp is not installed (TCP routing unavailable unless installed manually). No CRDs modified."
      fi
    elif [ -n "$found_info" ]; then
      echo "Reusing existing Gateway API CRDs ($found_info) with required HTTPRoute and experimental TCPRoute versions; no CRDs modified."
    else
      echo 'Reusing existing Gateway API CRDs with required HTTPRoute and experimental TCPRoute versions; no CRDs modified.'
    fi`
}

// GatewayAPIBootstrapScript reuses compatible existing CRDs without taking ownership.
// The caller sets KUBECONFIG and supplies a create-only install command for a fresh cluster.
func GatewayAPIBootstrapScript(createCommand string) string {
	return `set -eu
all_crds=$(kubectl get crds -o name) || { echo 'Cannot inspect existing CRDs; refusing Gateway API installation.' >&2; exit 1; }
case "$all_crds" in
  *'.gateway.networking.k8s.io'*)
` + gatewayAPICompatCheckShell() + `
    ;;
  *)
` + createCommand + `
    ;;
esac
`
}

// EnvoyGatewayClassBootstrapScript safely ensures GatewayClass "eg" exists without
// overwriting conflicting controllers or using kubectl apply.
func EnvoyGatewayClassBootstrapScript() string {
	return `set -eu
eg_ctrl=$(kubectl get gatewayclass eg --ignore-not-found -o 'jsonpath={.spec.controllerName}') || { echo 'Cannot inspect existing GatewayClass eg; refusing changes.' >&2; exit 1; }
if [ -n "$eg_ctrl" ]; then
  if [ "$eg_ctrl" != "gateway.envoyproxy.io/gatewayclass-controller" ]; then
    echo "Existing GatewayClass eg uses controller $eg_ctrl (expected gateway.envoyproxy.io/gatewayclass-controller); refusing overwrite." >&2
    exit 1
  fi
  echo 'Reusing existing GatewayClass eg (gateway.envoyproxy.io/gatewayclass-controller); no changes made.'
else
  kubectl create -f - <<'EOF'
apiVersion: gateway.networking.k8s.io/v1
kind: GatewayClass
metadata:
  name: eg
spec:
  controllerName: gateway.envoyproxy.io/gatewayclass-controller
EOF
fi
`
}

// EnvoyGatewayBootstrapScript removes Gateway API CRDs and safe-upgrades admission policies
// bundled with Envoy's manifest, verifies existing Gateway API, GatewayClass eg, and Envoy CRDs
// before any write, rejects mismatched/unready existing deployments, and never forces ownership.
func EnvoyGatewayBootstrapScript(downloadCommand string) string {
	return `set -eu
kb_envoy_tmp=$(mktemp -d)
trap 'rm -rf "$kb_envoy_tmp"' EXIT
` + downloadCommand + `
awk -v crd_out="$kb_envoy_tmp/envoy-crds.yaml" -v res_out="$kb_envoy_tmp/resources.yaml" -v list_out="$kb_envoy_tmp/envoy-crd-names.txt" '
function emit() {
  crd = doc ~ /CustomResourceDefinition/
  yaml_crd = doc ~ /(^|\n)["\047]?kind["\047]?:[[:space:]]*["\047]?CustomResourceDefinition["\047]?([[:space:]]|$)/
  yaml_group = doc ~ /(^|\n)[[:space:]]+["\047]?group["\047]?:[[:space:]]*["\047]?[a-zA-Z0-9.-]+["\047]?([[:space:]]|$)/
  if (crd && (!yaml_crd || !yaml_group)) {
    print "Unsupported CRD manifest structure; no resources applied. Use separate standard YAML documents and retry." > "/dev/stderr"
    exit 1
  }
  gateway_group = doc ~ /(^|\n)[[:space:]]+["\047]?group["\047]?:[[:space:]]*["\047]?gateway[.]networking[.]k8s[.]io["\047]?([[:space:]]|$)/
  yaml_vap = doc ~ /(^|\n)["\047]?kind["\047]?:[[:space:]]*["\047]?ValidatingAdmissionPolicy(Binding)?["\047]?([[:space:]]|$)/
  gateway_vap = doc ~ /(^|\n)[[:space:]]+["\047]?name["\047]?:[[:space:]]*["\047]?[a-zA-Z0-9.-]*gateway[.]networking[.]k8s[.]io["\047]?([[:space:]]|$)/
  if (doc ~ /[^[:space:]]/ && !(yaml_crd && gateway_group) && !(yaml_vap && gateway_vap)) {
    print "---\n" doc
    if (yaml_crd) {
      print "---\n" doc >> crd_out
      if (match(doc, /(^|\n)[[:space:]]+name:[[:space:]]*[a-zA-Z0-9.-]+/)) {
        line = substr(doc, RSTART, RLENGTH)
        sub(/.*name:[[:space:]]*/, "", line)
        print line >> list_out
      }
    } else {
      print "---\n" doc >> res_out
    }
  }
  doc=""
}
/^---[[:space:]]*$/ { emit(); next }
{ doc=doc $0 "\n" }
END { emit() }
' "$kb_envoy_tmp/install.yaml" > "$kb_envoy_tmp/controller.yaml"

all_crds=$(kubectl get crds -o name) || { echo 'Cannot inspect existing CRDs; refusing Envoy Gateway installation.' >&2; exit 1; }
case "$all_crds" in
  *'.gateway.networking.k8s.io'*)
` + gatewayAPICompatCheckShell() + `
    case "$all_crds" in
      *'/gatewayclasses.gateway.networking.k8s.io'*)
        eg_ctrl=$(kubectl get gatewayclass eg --ignore-not-found -o 'jsonpath={.spec.controllerName}') || { echo 'Cannot inspect existing GatewayClass eg; refusing Envoy Gateway installation.' >&2; exit 1; }
        if [ -n "$eg_ctrl" ] && [ "$eg_ctrl" != "gateway.envoyproxy.io/gatewayclass-controller" ]; then
          echo "Existing GatewayClass eg uses controller $eg_ctrl (expected gateway.envoyproxy.io/gatewayclass-controller); refusing Envoy Gateway installation before any write." >&2
          exit 1
        fi
        ;;
    esac
    ;;
esac

existing_eg=$(kubectl get deployment envoy-gateway -n envoy-gateway-system --ignore-not-found -o name 2>/dev/null) || { echo 'Cannot inspect existing Envoy Gateway deployment; refusing changes.' >&2; exit 1; }
if [ -n "$existing_eg" ]; then
  eg_img=$(kubectl get deployment envoy-gateway -n envoy-gateway-system -o 'jsonpath={.spec.template.spec.containers[0].image}') || { echo 'Cannot inspect existing Envoy Gateway image; refusing changes.' >&2; exit 1; }
  eg_avail=$(kubectl get deployment envoy-gateway -n envoy-gateway-system -o 'jsonpath={.status.conditions[?(@.type=="Available")].status}') || { echo 'Cannot inspect existing Envoy Gateway readiness; refusing changes.' >&2; exit 1; }
  case "$eg_img" in
    *envoyproxy/gateway:v1.10.1*) ;;
    *)
      echo "Existing Envoy Gateway deployment image (${eg_img:-unknown}) does not match expected envoyproxy/gateway:v1.10.1; refusing to overwrite or adopt. Upgrade or reuse the existing gateway explicitly." >&2
      exit 1
      ;;
  esac
  if [ "$eg_avail" != "True" ]; then
    echo "Existing Envoy Gateway deployment (envoy-gateway-system/envoy-gateway) is not Available (status=${eg_avail:-unknown}); refusing to overwrite or claim ready." >&2
    exit 1
  fi
  echo 'Existing matching and Available Envoy Gateway controller detected (envoy-gateway-system/envoy-gateway); skipping duplicate installation.'
  exit 0
fi

if [ -f "$kb_envoy_tmp/envoy-crd-names.txt" ]; then
  : > "$kb_envoy_tmp/skip-crds.txt"
  while IFS= read -r crd_name; do
    [ -n "$crd_name" ] || continue
    case "$all_crds" in
      *"/$crd_name"*)
        versions=$(kubectl get crd "$crd_name" --ignore-not-found -o 'jsonpath={range .spec.versions[?(@.served==true)]}{.name}{" "}{end}') || { echo "Cannot inspect existing CRD $crd_name; refusing Envoy Gateway installation." >&2; exit 1; }
        if [ -z "$versions" ]; then
          echo "Existing CRD $crd_name has no readable served versions; refusing Envoy Gateway installation. No resources were modified." >&2
          exit 1
        fi
        printf '%s\n' "$crd_name" >> "$kb_envoy_tmp/skip-crds.txt"
        ;;
    esac
  done < "$kb_envoy_tmp/envoy-crd-names.txt"

  if [ -s "$kb_envoy_tmp/skip-crds.txt" ] && [ -f "$kb_envoy_tmp/envoy-crds.yaml" ]; then
    awk -v skip_file="$kb_envoy_tmp/skip-crds.txt" '
    BEGIN { while ((getline l < skip_file) > 0) if (l != "") skip[l] = 1 }
    function emit() {
      if (doc ~ /[^[:space:]]/) {
        name = ""
        if (match(doc, /(^|\n)[[:space:]]+name:[[:space:]]*[a-zA-Z0-9.-]+/)) {
          name = substr(doc, RSTART, RLENGTH)
          sub(/.*name:[[:space:]]*/, "", name)
        }
        if (!(name in skip)) print "---\n" doc
      }
      doc = ""
    }
    /^---[[:space:]]*$/ { emit(); next }
    { doc = doc $0 "\n" }
    END { emit() }
    ' "$kb_envoy_tmp/envoy-crds.yaml" > "$kb_envoy_tmp/missing-envoy-crds.yaml"
    mv "$kb_envoy_tmp/missing-envoy-crds.yaml" "$kb_envoy_tmp/envoy-crds.yaml"
    echo 'Reusing existing compatible Envoy Gateway CRDs; no existing CRDs will be overwritten.'
  fi
fi

if [ -s "$kb_envoy_tmp/envoy-crds.yaml" ]; then
  kubectl create -f "$kb_envoy_tmp/envoy-crds.yaml"
fi
if [ -s "$kb_envoy_tmp/resources.yaml" ]; then
  kubectl apply --server-side -f "$kb_envoy_tmp/resources.yaml"
fi
`
}
