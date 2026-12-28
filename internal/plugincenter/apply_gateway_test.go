package plugincenter

import (
	"context"
	"fmt"
	"strings"
	"testing"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	fakediscovery "k8s.io/client-go/discovery/fake"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	k8stesting "k8s.io/client-go/testing"
)

func testGatewayDiscovery() *fakediscovery.FakeDiscovery {
	return &fakediscovery.FakeDiscovery{
		Fake: &k8stesting.Fake{
			Resources: []*metav1.APIResourceList{
				{
					GroupVersion: "apiextensions.k8s.io/v1",
					APIResources: []metav1.APIResource{
						{Name: "customresourcedefinitions", Kind: "CustomResourceDefinition", Namespaced: false},
					},
				},
				{
					GroupVersion: "v1",
					APIResources: []metav1.APIResource{
						{Name: "namespaces", Kind: "Namespace", Namespaced: false},
					},
				},
				{
					GroupVersion: "apps/v1",
					APIResources: []metav1.APIResource{
						{Name: "deployments", Kind: "Deployment", Namespaced: true},
					},
				},
				{
					GroupVersion: "gateway.networking.k8s.io/v1",
					APIResources: []metav1.APIResource{
						{Name: "gatewayclasses", Kind: "GatewayClass", Namespaced: false},
					},
				},
			},
		},
	}
}

func makeFakeCRD(name, group, bver, channel, owner string, servedVersions ...string) *unstructured.Unstructured {
	versions := make([]any, 0, len(servedVersions))
	for _, v := range servedVersions {
		versions = append(versions, map[string]any{"name": v, "served": true, "storage": v == servedVersions[0]})
	}
	ann := map[string]any{}
	if bver != "" {
		ann["gateway.networking.k8s.io/bundle-version"] = bver
	}
	if channel != "" {
		ann["gateway.networking.k8s.io/channel"] = channel
	}
	if owner != "" {
		ann["meta.helm.sh/release-name"] = owner
	}
	return &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "apiextensions.k8s.io/v1",
		"kind":       "CustomResourceDefinition",
		"metadata": map[string]any{
			"name":        name,
			"annotations": ann,
		},
		"spec": map[string]any{
			"group":    group,
			"versions": versions,
		},
	}}
}

func testListKinds() map[schema.GroupVersionResource]string {
	return map[schema.GroupVersionResource]string{
		crdGVR:                                         "CustomResourceDefinitionList",
		deploymentGVR:                                  "DeploymentList",
		gatewayClassGVR:                                "GatewayClassList",
		admissionPolicyGVR("ValidatingAdmissionPolicy"):        "ValidatingAdmissionPolicyList",
		admissionPolicyGVR("ValidatingAdmissionPolicyBinding"): "ValidatingAdmissionPolicyBindingList",
		{Group: "", Version: "v1", Resource: "namespaces"}:     "NamespaceList",
	}
}

func countWriteActions(actions []k8stesting.Action) int {
	n := 0
	for _, a := range actions {
		switch a.GetVerb() {
		case "create", "update", "patch", "delete", "delete-collection":
			n++
		}
	}
	return n
}

const sampleEnvoyBundleYAML = `apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: gateways.gateway.networking.k8s.io
  annotations:
    gateway.networking.k8s.io/bundle-version: v1.2.1
    gateway.networking.k8s.io/channel: experimental
spec:
  group: gateway.networking.k8s.io
  versions:
    - name: v1
      served: true
      storage: true
---
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: envoyproxies.gateway.envoyproxy.io
spec:
  group: gateway.envoyproxy.io
  versions:
    - name: v1alpha1
      served: true
      storage: true
---
apiVersion: v1
kind: Namespace
metadata:
  name: envoy-gateway-system
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: envoy-gateway
  namespace: envoy-gateway-system
---
apiVersion: gateway.networking.k8s.io/v1
kind: GatewayClass
metadata:
  name: eg
spec:
  controllerName: gateway.envoyproxy.io/gatewayclass-controller
`

func TestApplyManifestsReusesGatewayAPIv161Experimental(t *testing.T) {
	objs := []runtime.Object{
		makeFakeCRD("gatewayclasses.gateway.networking.k8s.io", gatewayAPIGroup, "v1.6.1", "experimental", "gateway-api", "v1"),
		makeFakeCRD("gateways.gateway.networking.k8s.io", gatewayAPIGroup, "v1.6.1", "experimental", "gateway-api", "v1"),
		makeFakeCRD("httproutes.gateway.networking.k8s.io", gatewayAPIGroup, "v1.6.1", "experimental", "gateway-api", "v1"),
		makeFakeCRD("referencegrants.gateway.networking.k8s.io", gatewayAPIGroup, "v1.6.1", "experimental", "gateway-api", "v1beta1"),
		makeFakeCRD("tcproutes.gateway.networking.k8s.io", gatewayAPIGroup, "v1.6.1", "experimental", "gateway-api", "v1alpha2"),
	}
	dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), testListKinds(), objs...)
	applied, err := applyYAMLManifestsWithClients(context.Background(), testGatewayDiscovery(), dyn, sampleEnvoyBundleYAML, "envoy-gateway-system")
	if err != nil {
		t.Fatalf("expected v1.6.1 experimental reuse to succeed, got: %v", err)
	}
	if !containsString(applied, "reused:GatewayAPI-CRDs-and-policies") {
		t.Fatalf("expected reused:GatewayAPI-CRDs-and-policies note, got %v", applied)
	}
	for _, a := range dyn.Actions() {
		if a.GetResource() == crdGVR && a.GetVerb() != "list" && a.GetVerb() != "get" {
			if ca, ok := a.(k8stesting.CreateAction); ok {
				if u, ok := ca.GetObject().(*unstructured.Unstructured); ok && u.GetName() == "envoyproxies.gateway.envoyproxy.io" {
					continue
				}
			}
			t.Fatalf("unexpected mutation on CRD: %s %s", a.GetVerb(), a.GetResource().Resource)
		}
		if pa, ok := a.(k8stesting.PatchActionImpl); ok {
			if pa.PatchOptions.Force != nil && *pa.PatchOptions.Force {
				t.Fatalf("unsafe Force=true patch on %s", pa.GetName())
			}
		}
	}
}

func TestApplyManifestsRejectsConflictsBeforeAnyWrite(t *testing.T) {
	t.Run("v1.6.1 standard with referencegrant v1 reuses for httproute", func(t *testing.T) {
		objs := []runtime.Object{
			makeFakeCRD("gatewayclasses.gateway.networking.k8s.io", gatewayAPIGroup, "v1.6.1", "standard", "gateway-api", "v1"),
			makeFakeCRD("gateways.gateway.networking.k8s.io", gatewayAPIGroup, "v1.6.1", "standard", "gateway-api", "v1"),
			makeFakeCRD("httproutes.gateway.networking.k8s.io", gatewayAPIGroup, "v1.6.1", "standard", "gateway-api", "v1"),
			makeFakeCRD("referencegrants.gateway.networking.k8s.io", gatewayAPIGroup, "v1.6.1", "standard", "gateway-api", "v1"),
		}
		dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), testListKinds(), objs...)
		applied, err := applyYAMLManifestsWithClients(context.Background(), testGatewayDiscovery(), dyn, sampleEnvoyBundleYAML, "envoy-gateway-system")
		if err != nil {
			t.Fatalf("expected v1.6.1 standard (HTTPRoute + ReferenceGrant v1) reuse to succeed, got: %v", err)
		}
		if !containsString(applied, "reused:GatewayAPI-CRDs-and-policies") || !containsString(applied, "note:optional-tcproutes-v1alpha2-absent") {
			t.Fatalf("expected reuse and optional tcproutes note, got %v", applied)
		}
	})

	t.Run("v1.7.0 blocked by compatibility matrix before any write", func(t *testing.T) {
		objs := []runtime.Object{
			makeFakeCRD("gatewayclasses.gateway.networking.k8s.io", gatewayAPIGroup, "v1.7.0", "experimental", "gateway-api", "v1"),
			makeFakeCRD("gateways.gateway.networking.k8s.io", gatewayAPIGroup, "v1.7.0", "experimental", "gateway-api", "v1"),
			makeFakeCRD("httproutes.gateway.networking.k8s.io", gatewayAPIGroup, "v1.7.0", "experimental", "gateway-api", "v1"),
			makeFakeCRD("referencegrants.gateway.networking.k8s.io", gatewayAPIGroup, "v1.7.0", "experimental", "gateway-api", "v1"),
			makeFakeCRD("tcproutes.gateway.networking.k8s.io", gatewayAPIGroup, "v1.7.0", "experimental", "gateway-api", "v1alpha2"),
		}
		dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), testListKinds(), objs...)
		_, err := applyYAMLManifestsWithClients(context.Background(), testGatewayDiscovery(), dyn, sampleEnvoyBundleYAML, "envoy-gateway-system")
		if err == nil {
			t.Fatal("expected v1.7.0 to be blocked by v1.6.1 compatibility ceiling")
		}
		for _, want := range []string{"v1.10.1", "v1.6.1", "v1.7.0", "safe-upgrades"} {
			if !strings.Contains(err.Error(), want) {
				t.Fatalf("error %q missing %q", err.Error(), want)
			}
		}
		if n := countWriteActions(dyn.Actions()); n != 0 {
			t.Fatalf("expected 0 write actions for v1.7.0 conflict, got %d", n)
		}
	})

	t.Run("v1.6.1 standard missing core httproutes", func(t *testing.T) {
		objs := []runtime.Object{
			makeFakeCRD("gatewayclasses.gateway.networking.k8s.io", gatewayAPIGroup, "v1.6.1", "standard", "gateway-api", "v1"),
			makeFakeCRD("gateways.gateway.networking.k8s.io", gatewayAPIGroup, "v1.6.1", "standard", "gateway-api", "v1"),
			makeFakeCRD("referencegrants.gateway.networking.k8s.io", gatewayAPIGroup, "v1.6.1", "standard", "gateway-api", "v1"),
		}
		dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), testListKinds(), objs...)
		_, err := applyYAMLManifestsWithClients(context.Background(), testGatewayDiscovery(), dyn, sampleEnvoyBundleYAML, "envoy-gateway-system")
		if err == nil {
			t.Fatal("expected error for v1.6.1 standard missing core httproutes/v1")
		}
		for _, want := range []string{"v1.6.1", "standard", "helm:gateway-api", "httproutes", "safe-upgrades"} {
			if !strings.Contains(err.Error(), want) {
				t.Fatalf("error %q missing %q", err.Error(), want)
			}
		}
		if n := countWriteActions(dyn.Actions()); n != 0 {
			t.Fatalf("expected 0 write actions before abort, got %d", n)
		}
	})

	t.Run("unknown channel", func(t *testing.T) {
		objs := []runtime.Object{
			makeFakeCRD("gatewayclasses.gateway.networking.k8s.io", gatewayAPIGroup, "v1.6.1", "custom-channel", "ops", "v1"),
			makeFakeCRD("gateways.gateway.networking.k8s.io", gatewayAPIGroup, "v1.6.1", "custom-channel", "ops", "v1"),
			makeFakeCRD("httproutes.gateway.networking.k8s.io", gatewayAPIGroup, "v1.6.1", "custom-channel", "ops", "v1"),
			makeFakeCRD("referencegrants.gateway.networking.k8s.io", gatewayAPIGroup, "v1.6.1", "custom-channel", "ops", "v1beta1"),
			makeFakeCRD("tcproutes.gateway.networking.k8s.io", gatewayAPIGroup, "v1.6.1", "custom-channel", "ops", "v1alpha2"),
		}
		dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), testListKinds(), objs...)
		_, err := applyYAMLManifestsWithClients(context.Background(), testGatewayDiscovery(), dyn, sampleEnvoyBundleYAML, "envoy-gateway-system")
		if err == nil || !strings.Contains(err.Error(), "unrecognized channel") {
			t.Fatalf("expected unrecognized channel error, got %v", err)
		}
		if n := countWriteActions(dyn.Actions()); n != 0 {
			t.Fatalf("expected 0 write actions before abort, got %d", n)
		}
	})

	t.Run("crd list error fails closed", func(t *testing.T) {
		dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), testListKinds())
		dyn.PrependReactor("list", "customresourcedefinitions", func(action k8stesting.Action) (bool, runtime.Object, error) {
			return true, nil, fmt.Errorf("forbidden")
		})
		_, err := applyYAMLManifestsWithClients(context.Background(), testGatewayDiscovery(), dyn, sampleEnvoyBundleYAML, "envoy-gateway-system")
		if err == nil || !strings.Contains(err.Error(), "cannot inspect existing CRDs") {
			t.Fatalf("expected fail-closed CRD inspection error, got %v", err)
		}
		if n := countWriteActions(dyn.Actions()); n != 0 {
			t.Fatalf("expected 0 write actions before abort, got %d", n)
		}
	})

	t.Run("existing envoy controller refuses fake managed success", func(t *testing.T) {
		existingDep := &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "apps/v1",
			"kind":       "Deployment",
			"metadata":   map[string]any{"name": "envoy-gateway", "namespace": "envoy-gateway-system", "labels": map[string]any{"app.kubernetes.io/managed-by": "helm"}},
			"status": map[string]any{
				"readyReplicas": int64(0),
				"conditions":    []any{map[string]any{"type": "Available", "status": "False"}},
			},
		}}
		dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), testListKinds(), existingDep)
		_, err := applyYAMLManifestsWithClients(context.Background(), testGatewayDiscovery(), dyn, sampleEnvoyBundleYAML, "envoy-gateway-system")
		if err == nil {
			t.Fatal("expected error refusing to adopt/fake success for existing Envoy deployment")
		}
		for _, want := range []string{"envoy-gateway-system/envoy-gateway", "helm", "not-available"} {
			if !strings.Contains(err.Error(), want) {
				t.Fatalf("error %q missing %q", err.Error(), want)
			}
		}
		if n := countWriteActions(dyn.Actions()); n != 0 {
			t.Fatalf("expected 0 write actions when Envoy already exists, got %d", n)
		}
	})

	t.Run("existing envoy controller does not hide CRD conflict", func(t *testing.T) {
		existingDep := &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "apps/v1",
			"kind":       "Deployment",
			"metadata":   map[string]any{"name": "envoy-gateway", "namespace": "envoy-gateway-system"},
		}}
		objs := []runtime.Object{
			existingDep,
			makeFakeCRD("gatewayclasses.gateway.networking.k8s.io", gatewayAPIGroup, "v1.6.1", "standard", "gateway-api", "v1"),
			makeFakeCRD("gateways.gateway.networking.k8s.io", gatewayAPIGroup, "v1.6.1", "standard", "gateway-api", "v1"),
			makeFakeCRD("referencegrants.gateway.networking.k8s.io", gatewayAPIGroup, "v1.6.1", "standard", "gateway-api", "v1"),
		}
		dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), testListKinds(), objs...)
		_, err := applyYAMLManifestsWithClients(context.Background(), testGatewayDiscovery(), dyn, sampleEnvoyBundleYAML, "envoy-gateway-system")
		if err == nil || !strings.Contains(err.Error(), "httproutes") || !strings.Contains(err.Error(), "safe-upgrades") {
			t.Fatalf("expected full preflight to surface CRD conflict even with existing Envoy deployment, got: %v", err)
		}
		if n := countWriteActions(dyn.Actions()); n != 0 {
			t.Fatalf("expected 0 write actions, got %d", n)
		}
	})

	t.Run("invalid non-empty yaml rejected", func(t *testing.T) {
		dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), testListKinds())
		_, err := applyYAMLManifestsWithClients(context.Background(), testGatewayDiscovery(), dyn, "apiVersion: v1\nkind: ConfigMap\n  bad: [yaml", "kubeberth-system")
		if err == nil || !strings.Contains(err.Error(), "invalid YAML") {
			t.Fatalf("expected invalid YAML error, got %v", err)
		}
		if n := countWriteActions(dyn.Actions()); n != 0 {
			t.Fatalf("expected 0 write actions, got %d", n)
		}
	})

	t.Run("existing gatewayclass with different controller", func(t *testing.T) {
		existingGC := &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "gateway.networking.k8s.io/v1",
			"kind":       "GatewayClass",
			"metadata":   map[string]any{"name": "eg"},
			"spec":       map[string]any{"controllerName": "example.com/other-controller"},
		}}
		dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), testListKinds(), existingGC)
		_, err := applyYAMLManifestsWithClients(context.Background(), testGatewayDiscovery(), dyn, sampleEnvoyBundleYAML, "envoy-gateway-system")
		if err == nil || !strings.Contains(err.Error(), "other-controller") {
			t.Fatalf("expected GatewayClass controller conflict error, got %v", err)
		}
		if n := countWriteActions(dyn.Actions()); n != 0 {
			t.Fatalf("expected 0 write actions before abort, got %d", n)
		}
	})

	t.Run("ambiguous list wrapper rejected", func(t *testing.T) {
		dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), testListKinds())
		_, err := applyYAMLManifestsWithClients(context.Background(), testGatewayDiscovery(), dyn, `{"apiVersion":"v1","kind":"List","items":[{"kind":"CustomResourceDefinition"}]}`, "envoy-gateway-system")
		if err == nil || !strings.Contains(err.Error(), "unsupported CRD manifest structure") {
			t.Fatalf("expected ambiguous CRD error, got %v", err)
		}
		if n := countWriteActions(dyn.Actions()); n != 0 {
			t.Fatalf("expected 0 write actions, got %d", n)
		}
	})
}

func TestBuiltinEnvoyReportsHonestLegacyVersions(t *testing.T) {
	pkg, ok, err := LoadBuiltinPackage("envoy-gateway")
	if err != nil || !ok {
		t.Fatalf("load builtin envoy-gateway: ok=%v err=%v", ok, err)
	}
	if pkg.Entry.Version != BuiltinEnvoyGatewayPackageVersion {
		t.Fatalf("expected honest builtin version %s, got %s", BuiltinEnvoyGatewayPackageVersion, pkg.Entry.Version)
	}
	if !strings.Contains(pkg.Entry.Description, BuiltinEnvoyControllerVersion) || !strings.Contains(pkg.Entry.Description, BuiltinEnvoyGatewayAPIVersion) {
		t.Fatalf("expected honest legacy controller/api versions in description, got: %s", pkg.Entry.Description)
	}
	// Verify real embedded tarball combined manifests (install.yaml + gatewayclass.yaml):
	// 1. Conflicting existing GatewayClass/eg aborts with 0 writes even though install.yaml comes first.
	combined := pkg.ManifestFiles["manifests/install.yaml"] + "\n---\n" + pkg.ManifestFiles["manifests/gatewayclass.yaml"]
	egConflict := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "gateway.networking.k8s.io/v1",
		"kind":       "GatewayClass",
		"metadata":   map[string]any{"name": "eg"},
		"spec":       map[string]any{"controllerName": "example.com/other-controller"},
	}}
	objs := []runtime.Object{
		makeFakeCRD("gatewayclasses.gateway.networking.k8s.io", gatewayAPIGroup, "v1.6.1", "standard", "gateway-api", "v1"),
		makeFakeCRD("gateways.gateway.networking.k8s.io", gatewayAPIGroup, "v1.6.1", "standard", "gateway-api", "v1"),
		makeFakeCRD("httproutes.gateway.networking.k8s.io", gatewayAPIGroup, "v1.6.1", "standard", "gateway-api", "v1"),
		makeFakeCRD("referencegrants.gateway.networking.k8s.io", gatewayAPIGroup, "v1.6.1", "standard", "gateway-api", "v1"),
		egConflict,
	}
	dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), testListKinds(), objs...)
	_, err = applyYAMLManifestsWithClients(context.Background(), testGatewayDiscovery(), dyn, combined, "envoy-gateway-system")
	if err == nil || !strings.Contains(err.Error(), "other-controller") {
		t.Fatalf("expected embedded tgz combined preflight to reject conflicting GatewayClass/eg, got: %v", err)
	}
	if n := countWriteActions(dyn.Actions()); n != 0 {
		t.Fatalf("expected 0 write actions for embedded tgz GatewayClass/eg conflict, got %d", n)
	}

	// 2. Existing v1.7.0 cluster is blocked before any write (official matrix max v1.6.1).
	objsV17 := []runtime.Object{
		makeFakeCRD("gatewayclasses.gateway.networking.k8s.io", gatewayAPIGroup, "v1.7.0", "experimental", "gateway-api", "v1"),
		makeFakeCRD("gateways.gateway.networking.k8s.io", gatewayAPIGroup, "v1.7.0", "experimental", "gateway-api", "v1"),
		makeFakeCRD("httproutes.gateway.networking.k8s.io", gatewayAPIGroup, "v1.7.0", "experimental", "gateway-api", "v1"),
		makeFakeCRD("referencegrants.gateway.networking.k8s.io", gatewayAPIGroup, "v1.7.0", "experimental", "gateway-api", "v1"),
		makeFakeCRD("tcproutes.gateway.networking.k8s.io", gatewayAPIGroup, "v1.7.0", "experimental", "gateway-api", "v1alpha2"),
	}
	dyn2 := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), testListKinds(), objsV17...)
	_, err = applyYAMLManifestsWithClients(context.Background(), testGatewayDiscovery(), dyn2, combined, "envoy-gateway-system")
	if err == nil || !strings.Contains(err.Error(), "v1.6.1") || !strings.Contains(err.Error(), "safe-upgrades") {
		t.Fatalf("expected embedded envoy-gateway-0.1.2.tgz to refuse v1.7.0, got: %v", err)
	}
	if n := countWriteActions(dyn2.Actions()); n != 0 {
		t.Fatalf("expected 0 write actions for embedded tgz v1.7.0 conflict, got %d", n)
	}

	// 3. v1.6.1 standard with ReferenceGrant v1 (no TCPRoute v1alpha2) passes preflight and skips all Gateway API CRDs + safe-upgrades policies.
	docs, err := parseManifestDocs(combined)
	if err != nil {
		t.Fatalf("parseManifestDocs on real embedded tgz failed: %v", err)
	}
	dyn3 := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), testListKinds(), objs[:4]...)
	skip, notes, err := preflightManifestDocs(context.Background(), dyn3, docs, "envoy-gateway-system")
	if err != nil {
		t.Fatalf("expected real embedded tgz preflight to pass on v1.6.1 standard (HTTPRoute + ReferenceGrant v1), got: %v", err)
	}
	if !containsString(notes, "reused:GatewayAPI-CRDs-and-policies") || !containsString(notes, "note:optional-tcproutes-v1alpha2-absent") {
		t.Fatalf("expected reuse and optional tcproutes notes, got %v", notes)
	}
	skippedGW, skippedVAP := 0, 0
	for i, d := range docs {
		if d.GetKind() == "CustomResourceDefinition" && crdGroup(d.Object) == gatewayAPIGroup {
			if !skip[i] {
				t.Fatalf("expected Gateway API CRD %s to be skipped/reused", d.GetName())
			}
			skippedGW++
		}
		if (d.GetKind() == "ValidatingAdmissionPolicy" || d.GetKind() == "ValidatingAdmissionPolicyBinding") && strings.HasSuffix(d.GetName(), "."+gatewayAPIGroup) {
			if !skip[i] {
				t.Fatalf("expected admission policy %s/%s to be skipped/protected", d.GetKind(), d.GetName())
			}
			skippedVAP++
		}
	}
	if skippedGW == 0 || skippedVAP < 2 {
		t.Fatalf("expected embedded tgz to contain Gateway API CRDs and safe-upgrades policies, got gw=%d vap=%d", skippedGW, skippedVAP)
	}
}

func TestTraefikNoCRDPreflightRequiresGatewayAPIv17(t *testing.T) {
	traefikYAML := `apiVersion: gateway.networking.k8s.io/v1
kind: GatewayClass
metadata:
  name: traefik
  labels:
    kubeberth.io/managed-by: kubeberth-plugin
spec:
  controllerName: traefik.io/gateway-controller
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: traefik
  namespace: traefik-system
---
apiVersion: v1
kind: Service
metadata:
  name: traefik
  namespace: traefik-system
`
	disc := testGatewayDiscovery()
	disc.Resources = append(disc.Resources, &metav1.APIResourceList{
		GroupVersion: "v1",
		APIResources: []metav1.APIResource{{Name: "services", Kind: "Service", Namespaced: true}},
	})
	lk := testListKinds()
	lk[serviceGVR] = "ServiceList"

	v17CRDs := func() []runtime.Object {
		return []runtime.Object{
			makeFakeCRD("gatewayclasses.gateway.networking.k8s.io", gatewayAPIGroup, "v1.7.0", "standard", "gateway-api", "v1"),
			makeFakeCRD("gateways.gateway.networking.k8s.io", gatewayAPIGroup, "v1.7.0", "standard", "gateway-api", "v1"),
			makeFakeCRD("httproutes.gateway.networking.k8s.io", gatewayAPIGroup, "v1.7.0", "standard", "gateway-api", "v1"),
			makeFakeCRD("referencegrants.gateway.networking.k8s.io", gatewayAPIGroup, "v1.7.0", "standard", "gateway-api", "v1"),
		}
	}

	t.Run("missing CRDs rejected with zero writes", func(t *testing.T) {
		dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), lk)
		_, err := applyYAMLManifestsWithClients(context.Background(), disc, dyn, traefikYAML, "traefik-system")
		if err == nil || !strings.Contains(err.Error(), "v1.7.0") || !strings.Contains(err.Error(), "does not bundle CRDs") {
			t.Fatalf("expected missing Gateway API v1.7+ error, got: %v", err)
		}
		if n := countWriteActions(dyn.Actions()); n != 0 {
			t.Fatalf("expected 0 writes, got %d", n)
		}
	})

	t.Run("old v1.6.1 CRDs rejected with zero writes", func(t *testing.T) {
		objs := []runtime.Object{
			makeFakeCRD("gatewayclasses.gateway.networking.k8s.io", gatewayAPIGroup, "v1.6.1", "standard", "gateway-api", "v1"),
			makeFakeCRD("gateways.gateway.networking.k8s.io", gatewayAPIGroup, "v1.6.1", "standard", "gateway-api", "v1"),
			makeFakeCRD("httproutes.gateway.networking.k8s.io", gatewayAPIGroup, "v1.6.1", "standard", "gateway-api", "v1"),
			makeFakeCRD("referencegrants.gateway.networking.k8s.io", gatewayAPIGroup, "v1.6.1", "standard", "gateway-api", "v1"),
		}
		dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), lk, objs...)
		_, err := applyYAMLManifestsWithClients(context.Background(), disc, dyn, traefikYAML, "traefik-system")
		if err == nil || !strings.Contains(err.Error(), "v1.7.0") || !strings.Contains(err.Error(), "older") {
			t.Fatalf("expected older Gateway API error, got: %v", err)
		}
		if n := countWriteActions(dyn.Actions()); n != 0 {
			t.Fatalf("expected 0 writes, got %d", n)
		}
	})

	t.Run("v1.7.0 standard passes using targeted CRD gets without full list", func(t *testing.T) {
		dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), lk, v17CRDs()...)
		docs, err := parseManifestDocs(traefikYAML)
		if err != nil {
			t.Fatal(err)
		}
		_, notes, err := preflightManifestDocs(context.Background(), dyn, docs, "traefik-system")
		if err != nil {
			t.Fatalf("expected Traefik preflight to pass on v1.7.0 standard, got: %v", err)
		}
		if !containsString(notes, "reused:GatewayAPI-v1.7+-standard") {
			t.Fatalf("expected v1.7+ reuse note, got %v", notes)
		}
		for _, a := range dyn.Actions() {
			if a.GetResource() == crdGVR && a.GetVerb() == "list" {
				t.Fatal("must not perform full CRD list for Traefik preflight")
			}
		}
	})

	t.Run("existing deployment refused with zero writes", func(t *testing.T) {
		objs := append(v17CRDs(), &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "apps/v1",
			"kind":       "Deployment",
			"metadata":   map[string]any{"name": "traefik", "namespace": "traefik-system"},
		}})
		dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), lk, objs...)
		_, err := applyYAMLManifestsWithClients(context.Background(), disc, dyn, traefikYAML, "traefik-system")
		if err == nil || !strings.Contains(err.Error(), "existing Deployment traefik-system/traefik") {
			t.Fatalf("expected existing Deployment refusal, got: %v", err)
		}
		if n := countWriteActions(dyn.Actions()); n != 0 {
			t.Fatalf("expected 0 writes, got %d", n)
		}
	})

	t.Run("existing service refused with zero writes", func(t *testing.T) {
		objs := append(v17CRDs(), &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "v1",
			"kind":       "Service",
			"metadata":   map[string]any{"name": "traefik", "namespace": "traefik-system"},
		}})
		dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), lk, objs...)
		_, err := applyYAMLManifestsWithClients(context.Background(), disc, dyn, traefikYAML, "traefik-system")
		if err == nil || !strings.Contains(err.Error(), "existing Service traefik-system/traefik") {
			t.Fatalf("expected existing Service refusal, got: %v", err)
		}
		if n := countWriteActions(dyn.Actions()); n != 0 {
			t.Fatalf("expected 0 writes, got %d", n)
		}
	})

	t.Run("existing foreign-owned GatewayClass refused with zero writes", func(t *testing.T) {
		objs := append(v17CRDs(), &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "gateway.networking.k8s.io/v1",
			"kind":       "GatewayClass",
			"metadata":   map[string]any{"name": "traefik", "labels": map[string]any{"app.kubernetes.io/managed-by": "helm"}},
			"spec":       map[string]any{"controllerName": "traefik.io/gateway-controller"},
		}})
		dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), lk, objs...)
		_, err := applyYAMLManifestsWithClients(context.Background(), disc, dyn, traefikYAML, "traefik-system")
		if err == nil || !strings.Contains(err.Error(), "owned by helm") {
			t.Fatalf("expected foreign-owned GatewayClass refusal, got: %v", err)
		}
		if n := countWriteActions(dyn.Actions()); n != 0 {
			t.Fatalf("expected 0 writes, got %d", n)
		}
	})
}
