package plugincenter

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	utilyaml "k8s.io/apimachinery/pkg/util/yaml"
)

const expectedTraefikPackageSHA256 = "984775da962aa0a93728992f9f5efda4af0ddde9cba902b3f425120a446383db"

func decodeYAMLObjects(t *testing.T, raw string) []*unstructured.Unstructured {
	t.Helper()
	dec := utilyaml.NewYAMLOrJSONDecoder(strings.NewReader(raw), 4096)
	var out []*unstructured.Unstructured
	for {
		var m map[string]any
		err := dec.Decode(&m)
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatalf("decode manifest yaml: %v", err)
		}
		if len(m) == 0 {
			continue
		}
		out = append(out, &unstructured.Unstructured{Object: m})
	}
	return out
}

func TestBuiltinTraefikPackage(t *testing.T) {
	// Verify on-disk package matches reproducible digest.
	rawDisk, err := os.ReadFile(filepath.Join("builtin", "traefik-0.1.0.tgz"))
	if err != nil {
		t.Fatalf("read builtin traefik tarball: %v", err)
	}
	sum := sha256.Sum256(rawDisk)
	diskSHA := hex.EncodeToString(sum[:])
	if diskSHA != expectedTraefikPackageSHA256 {
		t.Fatalf("traefik-0.1.0.tgz SHA-256 = %s, want %s", diskSHA, expectedTraefikPackageSHA256)
	}

	// Verify archive includes Apache-2.0 LICENSE and README.
	gz, err := gzip.NewReader(bytes.NewReader(rawDisk))
	if err != nil {
		t.Fatalf("open gzip: %v", err)
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	members := map[string]string{}
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatalf("read tar: %v", err)
		}
		data, err := io.ReadAll(tr)
		if err != nil {
			t.Fatalf("read tar entry %s: %v", hdr.Name, err)
		}
		members[hdr.Name] = string(data)
	}
	if !strings.Contains(members["traefik/LICENSE"], "Apache License") {
		t.Fatalf("missing Apache-2.0 LICENSE in traefik package")
	}
	if !strings.Contains(members["traefik/README.md"], "kubeberth-traefik") || !strings.Contains(members["traefik/README.md"], "8000") {
		t.Fatalf("README missing namespace or port mapping documentation")
	}

	// Verify LoadBuiltinPackage metadata.
	pkg, ok, err := LoadBuiltinPackage("traefik")
	if err != nil || !ok {
		t.Fatalf("LoadBuiltinPackage(traefik): ok=%v err=%v", ok, err)
	}
	e := pkg.Entry
	if e.ID != "traefik" || e.Name != "traefik" || e.Version != "0.1.0" ||
		e.Category != "gateway" || e.License != "Apache-2.0" ||
		e.Type != "route-provider" || e.DisplayTier != "infrastructure" ||
		e.GatewayKind != "traefik" || e.InstallMode != "k8s-manifest" ||
		e.TargetNamespace != "kubeberth-traefik" || !e.Builtin || e.Source != "builtin" {
		t.Fatalf("unexpected traefik plugin entry metadata: %+v", e)
	}
	if e.SHA256 != expectedTraefikPackageSHA256 {
		t.Fatalf("embedded SHA-256 = %s, want %s", e.SHA256, expectedTraefikPackageSHA256)
	}
	if len(e.ConfigSchema) != 0 {
		t.Fatalf("traefik configSchema must be empty so fixed GatewayClass kubeberth-traefik cannot be misleadingly overridden: %+v", e.ConfigSchema)
	}
	for _, kw := range []string{"LoadBalancer", "80/443", "8000/8443", "Gateway"} {
		if !strings.Contains(e.Description, kw) || !strings.Contains(e.DescriptionZh, kw) {
			t.Fatalf("expected %q in both descriptions: en=%q zh=%q", kw, e.Description, e.DescriptionZh)
		}
	}
	if len(e.Images) != 1 || e.Images[0].Upstream != "docker.io/traefik:v3.8.3" {
		t.Fatalf("unexpected images metadata: %+v", e.Images)
	}
	if e.Images[0].GHCRMirror != "" || e.Images[0].ChinaMirror != "" || e.Images[0].FallbackMirror != "" {
		t.Fatalf("traefik package must not ship unverified mirrors: %+v", e.Images[0])
	}
	if len(e.Manifests) != 2 {
		t.Fatalf("expected 2 manifests (namespace + install), got %+v", e.Manifests)
	}
	for _, m := range e.Manifests {
		if m.URL != "" || strings.TrimSpace(pkg.ManifestFiles[m.Path]) == "" {
			t.Fatalf("manifest %+v must be embedded locally", m)
		}
	}

	// Parse all rendered resources.
	var objs []*unstructured.Unstructured
	for _, m := range e.Manifests {
		objs = append(objs, decodeYAMLObjects(t, pkg.ManifestFiles[m.Path])...)
	}

	forbiddenKinds := map[string]bool{
		"CustomResourceDefinition":       true,
		"Gateway":                        true,
		"Ingress":                        true,
		"IngressClass":                   true,
		"ValidatingAdmissionPolicy":      true,
		"ValidatingAdmissionPolicyBinding": true,
		"ValidatingWebhookConfiguration": true,
		"MutatingWebhookConfiguration":   true,
		"IngressRoute":                   true,
		"IngressRouteTCP":                true,
		"IngressRouteUDP":                true,
	}

	counts := map[string]int{}
	var (
		gotNS, gotGC, gotDeploy, gotSvc, gotCR *unstructured.Unstructured
	)
	for _, obj := range objs {
		kind := obj.GetKind()
		if forbiddenKinds[kind] {
			t.Fatalf("forbidden resource found in traefik package: %s/%s (%s)", kind, obj.GetName(), obj.GetAPIVersion())
		}
		counts[kind]++
		switch kind {
		case "Namespace":
			gotNS = obj
		case "GatewayClass":
			gotGC = obj
		case "Deployment":
			gotDeploy = obj
		case "Service":
			gotSvc = obj
		case "ClusterRole":
			gotCR = obj
		}
	}

	for _, need := range []string{"Namespace", "ServiceAccount", "ClusterRole", "ClusterRoleBinding", "Role", "RoleBinding", "Service", "Deployment", "GatewayClass"} {
		if counts[need] != 1 {
			t.Fatalf("expected exactly 1 %s, got %d (all counts=%v)", need, counts[need], counts)
		}
	}
	if len(objs) != 9 {
		t.Fatalf("expected 9 total minimal resources, got %d (%v)", len(objs), counts)
	}

	// Namespace & GatewayClass isolation.
	if gotNS.GetName() != "kubeberth-traefik" {
		t.Fatalf("unexpected Namespace name: %s", gotNS.GetName())
	}
	if gotGC.GetName() != "kubeberth-traefik" {
		t.Fatalf("unexpected GatewayClass name: %s", gotGC.GetName())
	}
	ctrl, _, _ := unstructured.NestedString(gotGC.Object, "spec", "controllerName")
	if ctrl != "traefik.io/gateway-controller" {
		t.Fatalf("unexpected GatewayClass controllerName: %q", ctrl)
	}

	// ClusterRole must not touch CRDs, Ingress, IngressClass, admission policies, or traefik.io CRs.
	rules, _, _ := unstructured.NestedSlice(gotCR.Object, "rules")
	for _, rawRule := range rules {
		rule, ok := rawRule.(map[string]any)
		if !ok {
			continue
		}
		for _, g := range rule["apiGroups"].([]any) {
			gs := g.(string)
			if gs == "traefik.io" || gs == "hub.traefik.io" || gs == "networking.k8s.io" || gs == "apiextensions.k8s.io" || gs == "admissionregistration.k8s.io" {
				t.Fatalf("ClusterRole must not access apiGroup %q: %+v", gs, rule)
			}
		}
		for _, res := range rule["resources"].([]any) {
			rs := res.(string)
			if rs == "ingresses" || rs == "ingressclasses" || rs == "customresourcedefinitions" || rs == "validatingadmissionpolicies" {
				t.Fatalf("ClusterRole must not access resource %q: %+v", rs, rule)
			}
		}
	}

	// Deployment image, args, security, and no hostPort/hostNetwork.
	if gotDeploy.GetName() != "kubeberth-traefik" || gotDeploy.GetNamespace() != "kubeberth-traefik" {
		t.Fatalf("unexpected Deployment %s/%s", gotDeploy.GetNamespace(), gotDeploy.GetName())
	}
	if hostNet, _, _ := unstructured.NestedBool(gotDeploy.Object, "spec", "template", "spec", "hostNetwork"); hostNet {
		t.Fatal("hostNetwork must be false")
	}
	containers, _, _ := unstructured.NestedSlice(gotDeploy.Object, "spec", "template", "spec", "containers")
	if len(containers) != 1 {
		t.Fatalf("expected 1 container, got %d", len(containers))
	}
	c := containers[0].(map[string]any)
	if c["image"] != "docker.io/traefik:v3.8.3" {
		t.Fatalf("unexpected container image: %v", c["image"])
	}
	argSet := map[string]bool{}
	for _, rawArg := range c["args"].([]any) {
		arg := rawArg.(string)
		argSet[arg] = true
		low := strings.ToLower(arg)
		for _, bad := range []string{
			"--providers.kubernetesingress",
			"--providers.kubernetescrd",
			"--providers.file",
		} {
			if strings.HasPrefix(low, bad) {
				t.Fatalf("disabled provider flag found in args: %s", arg)
			}
		}
	}
	for _, mustArg := range []string{
		"--providers.kubernetesgateway",
		"--providers.kubernetesgateway.gatewayClass=kubeberth-traefik",
		"--api.dashboard=false",
		"--api.debug=false",
		"--api.insecure=false",
		"--global.checkNewVersion=false",
	} {
		if !argSet[mustArg] {
			t.Fatalf("missing required arg %q", mustArg)
		}
	}
	for _, rawPort := range c["ports"].([]any) {
		pm := rawPort.(map[string]any)
		if hp, exists := pm["hostPort"]; exists && hp != nil && hp != int64(0) {
			t.Fatalf("container port must not claim hostPort: %+v", pm)
		}
	}

	// Service exposes only web (80 -> web/8000) and websecure (443 -> websecure/8443).
	if gotSvc.GetName() != "kubeberth-traefik" || gotSvc.GetNamespace() != "kubeberth-traefik" {
		t.Fatalf("unexpected Service %s/%s", gotSvc.GetNamespace(), gotSvc.GetName())
	}
	svcPorts, _, _ := unstructured.NestedSlice(gotSvc.Object, "spec", "ports")
	if len(svcPorts) != 2 {
		t.Fatalf("expected 2 Service ports (80, 443), got %d: %+v", len(svcPorts), svcPorts)
	}
	gotSvcPort := map[string]int64{}
	for _, rawP := range svcPorts {
		pm := rawP.(map[string]any)
		switch v := pm["port"].(type) {
		case int64:
			gotSvcPort[pm["name"].(string)] = v
		case float64:
			gotSvcPort[pm["name"].(string)] = int64(v)
		default:
			t.Fatalf("unexpected port type %T for %v", pm["port"], pm)
		}
	}
	if gotSvcPort["web"] != 80 || gotSvcPort["websecure"] != 443 {
		t.Fatalf("unexpected Service ports: %+v", gotSvcPort)
	}
}
