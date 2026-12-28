package k8s

import (
	"context"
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

func newFakeDiscovery(resources []*metav1.APIResourceList) *fakediscovery.FakeDiscovery {
	fake := &k8stesting.Fake{Resources: resources}
	return &fakediscovery.FakeDiscovery{Fake: fake}
}

func TestDetectGatewaysWithClients(t *testing.T) {
	scheme := runtime.NewScheme()
	listKinds := map[schema.GroupVersionResource]string{
		{Group: "gateway.networking.k8s.io", Version: "v1", Resource: "gatewayclasses"}: "GatewayClassList",
		{Group: "gateway.networking.k8s.io", Version: "v1", Resource: "gateways"}:       "GatewayList",
	}

	gatewayAPIResources := []*metav1.APIResourceList{
		{
			GroupVersion: "gateway.networking.k8s.io/v1",
			APIResources: []metav1.APIResource{
				{Name: "httproutes", Kind: "HTTPRoute"},
				{Name: "gateways", Kind: "Gateway"},
				{Name: "gatewayclasses", Kind: "GatewayClass"},
			},
		},
		{
			GroupVersion: "gateway.networking.k8s.io/v1alpha2",
			APIResources: []metav1.APIResource{
				{Name: "tcproutes", Kind: "TCPRoute"},
			},
		},
		{
			GroupVersion: "gateway.envoyproxy.io/v1alpha1",
			APIResources: []metav1.APIResource{
				{Name: "envoyproxies", Kind: "EnvoyProxy"},
			},
		},
	}

	t.Run("no gateway allows clean init", func(t *testing.T) {
		disc := newFakeDiscovery(nil)
		dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(scheme, listKinds)
		adapters, classes, gws, err := detectGatewaysWithClients(context.Background(), disc, dyn, "")
		if err != nil {
			t.Fatalf("unexpected error with no gateway: %v", err)
		}
		if len(classes) != 0 || len(gws) != 0 {
			t.Fatalf("expected no classes/gateways, got classes=%v gws=%v", classes, gws)
		}
		for _, a := range adapters {
			if a.Detected || a.APIDetected || a.ControllerReady || a.EntrypointReady {
				t.Fatalf("expected adapter %s to be undetected, got %+v", a.ID, a)
			}
		}
	})

	t.Run("api only distinguished from usable entrypoint", func(t *testing.T) {
		disc := newFakeDiscovery(gatewayAPIResources)
		dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(scheme, listKinds)
		adapters, _, _, err := detectGatewaysWithClients(context.Background(), disc, dyn, "envoy-gateway")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		byID := map[string]GatewayAdapterStatus{}
		for _, a := range adapters {
			byID[a.ID] = a
		}
		eg := byID["envoy-gateway"]
		if !eg.APIDetected || eg.ControllerReady || eg.EntrypointReady {
			t.Fatalf("expected API-only state for envoy-gateway, got %+v", eg)
		}
		if !eg.HTTPRouteReady || !eg.TCPRouteReady {
			t.Fatalf("expected route CRDs detected, got %+v", eg)
		}
	})

	t.Run("gateway api bundle version detection", func(t *testing.T) {
		crdListKinds := map[schema.GroupVersionResource]string{
			gvrCustomResourceDefinitions: "CustomResourceDefinitionList",
		}
		makeCRD := func(name, group, bundleVer string) *unstructured.Unstructured {
			meta := map[string]any{"name": name}
			if bundleVer != "" {
				meta["annotations"] = map[string]any{"gateway.networking.k8s.io/bundle-version": bundleVer}
			}
			return &unstructured.Unstructured{Object: map[string]any{
				"apiVersion": "apiextensions.k8s.io/v1",
				"kind":       "CustomResourceDefinition",
				"metadata":   meta,
				"spec":       map[string]any{"group": group},
			}}
		}

		// Uniform v1.7.0 (unrelated CRD ignored)
		dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(scheme, crdListKinds,
			makeCRD("gateways.gateway.networking.k8s.io", "gateway.networking.k8s.io", "v1.7.0"),
			makeCRD("httproutes.gateway.networking.k8s.io", "gateway.networking.k8s.io", "v1.7.0"),
			makeCRD("other.example.com", "example.com", "v9.9.9"),
		)
		if got := detectGatewayAPIVersionWithDynamic(context.Background(), dyn); got != "v1.7.0" {
			t.Fatalf("expected v1.7.0, got %q", got)
		}

		// Mixed versions -> empty (unconfirmed)
		dynMixed := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(scheme, crdListKinds,
			makeCRD("gateways.gateway.networking.k8s.io", "gateway.networking.k8s.io", "v1.6.1"),
			makeCRD("httproutes.gateway.networking.k8s.io", "gateway.networking.k8s.io", "v1.7.0"),
		)
		if got := detectGatewayAPIVersionWithDynamic(context.Background(), dynMixed); got != "" {
			t.Fatalf("expected empty for mixed versions, got %q", got)
		}

		// Missing annotation on one CRD -> empty (never guess)
		dynMissing := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(scheme, crdListKinds,
			makeCRD("gateways.gateway.networking.k8s.io", "gateway.networking.k8s.io", "v1.7.0"),
			makeCRD("httproutes.gateway.networking.k8s.io", "gateway.networking.k8s.io", ""),
		)
		if got := detectGatewayAPIVersionWithDynamic(context.Background(), dynMissing); got != "" {
			t.Fatalf("expected empty for missing bundle-version, got %q", got)
		}

		// No Gateway API CRDs -> empty
		dynNone := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(scheme, crdListKinds,
			makeCRD("other.example.com", "example.com", "v1.0.0"),
		)
		if got := detectGatewayAPIVersionWithDynamic(context.Background(), dynNone); got != "" {
			t.Fatalf("expected empty when no gateway CRDs exist, got %q", got)
		}
	})

	t.Run("controller accepted without programmed gateway", func(t *testing.T) {
		gc := &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "gateway.networking.k8s.io/v1",
			"kind":       "GatewayClass",
			"metadata":   map[string]any{"name": "eg"},
			"spec":       map[string]any{"controllerName": "gateway.envoyproxy.io/gatewayclass-controller"},
			"status": map[string]any{
				"conditions": []any{
					map[string]any{"type": "Accepted", "status": "True"},
				},
			},
		}}
		disc := newFakeDiscovery(gatewayAPIResources)
		dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(scheme, listKinds, gc)
		adapters, _, _, err := detectGatewaysWithClients(context.Background(), disc, dyn, "envoy-gateway")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		for _, a := range adapters {
			if a.ID == "envoy-gateway" {
				if !a.APIDetected || !a.ControllerReady || a.EntrypointReady {
					t.Fatalf("expected controller-ready without entrypoint, got %+v", a)
				}
				return
			}
		}
		t.Fatal("envoy-gateway adapter missing")
	})

	t.Run("usable gateway entrypoint ready", func(t *testing.T) {
		gc := &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "gateway.networking.k8s.io/v1",
			"kind":       "GatewayClass",
			"metadata":   map[string]any{"name": "eg", "generation": int64(2)},
			"spec":       map[string]any{"controllerName": "gateway.envoyproxy.io/gatewayclass-controller"},
			"status": map[string]any{
				"conditions": []any{
					map[string]any{"type": "Accepted", "status": "True", "observedGeneration": int64(2)},
				},
			},
		}}
		gw := &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "gateway.networking.k8s.io/v1",
			"kind":       "Gateway",
			"metadata":   map[string]any{"name": "public", "namespace": "kubeberth-system", "generation": int64(2)},
			"spec": map[string]any{
				"gatewayClassName": "eg",
				"listeners": []any{
					map[string]any{"name": "http", "protocol": "HTTP", "port": int64(80)},
				},
			},
			"status": map[string]any{
				"conditions": []any{
					map[string]any{"type": "Accepted", "status": "True", "observedGeneration": int64(2)},
					map[string]any{"type": "Programmed", "status": "True", "observedGeneration": int64(2)},
				},
				"listeners": []any{
					map[string]any{
						"name": "http",
						"conditions": []any{
							map[string]any{"type": "Accepted", "status": "True", "observedGeneration": int64(2)},
							map[string]any{"type": "Programmed", "status": "True", "observedGeneration": int64(2)},
						},
					},
				},
				"addresses": []any{
					map[string]any{"type": "IPAddress", "value": "192.0.2.10"},
				},
			},
		}}
		disc := newFakeDiscovery(gatewayAPIResources)
		dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(scheme, listKinds, gc)
		if _, err := dyn.Resource(schema.GroupVersionResource{Group: "gateway.networking.k8s.io", Version: "v1", Resource: "gateways"}).Namespace("kubeberth-system").Create(context.Background(), gw, metav1.CreateOptions{}); err != nil {
			t.Fatalf("seed gateway: %v", err)
		}
		adapters, _, gws, err := detectGatewaysWithClients(context.Background(), disc, dyn, "envoy-gateway")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if len(gws) != 1 || gws[0] != "kubeberth-system/public" {
			t.Fatalf("unexpected gateways list: %v (actions: %+v)", gws, dyn.Actions())
		}
		for _, a := range adapters {
			if a.ID == "envoy-gateway" {
				if !a.APIDetected || !a.ControllerReady || !a.EntrypointReady {
					t.Fatalf("expected full ready state for envoy-gateway, got %+v", a)
				}
				if len(a.ReadyGateways) != 1 || a.ReadyGateways[0] != "kubeberth-system/public" {
					t.Fatalf("unexpected ready gateways: %+v", a.ReadyGateways)
				}
				return
			}
		}
		t.Fatal("envoy-gateway adapter missing")
	})

	t.Run("addresses present but programmed false is not ready", func(t *testing.T) {
		gc := &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "gateway.networking.k8s.io/v1",
			"kind":       "GatewayClass",
			"metadata":   map[string]any{"name": "eg", "generation": int64(1)},
			"spec":       map[string]any{"controllerName": "gateway.envoyproxy.io/gatewayclass-controller"},
			"status": map[string]any{
				"conditions": []any{
					map[string]any{"type": "Accepted", "status": "True", "observedGeneration": int64(1)},
				},
			},
		}}
		gw := &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "gateway.networking.k8s.io/v1",
			"kind":       "Gateway",
			"metadata":   map[string]any{"name": "broken", "namespace": "kubeberth-system", "generation": int64(1)},
			"spec": map[string]any{
				"gatewayClassName": "eg",
				"listeners":        []any{map[string]any{"name": "http", "protocol": "HTTP", "port": int64(80)}},
			},
			"status": map[string]any{
				"addresses": []any{map[string]any{"type": "IPAddress", "value": "192.0.2.10"}},
				"conditions": []any{
					map[string]any{"type": "Accepted", "status": "True", "observedGeneration": int64(1)},
					map[string]any{"type": "Programmed", "status": "False", "observedGeneration": int64(1)},
				},
			},
		}}
		disc := newFakeDiscovery(gatewayAPIResources)
		dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(scheme, listKinds, gc)
		_, _ = dyn.Resource(schema.GroupVersionResource{Group: "gateway.networking.k8s.io", Version: "v1", Resource: "gateways"}).Namespace("kubeberth-system").Create(context.Background(), gw, metav1.CreateOptions{})
		adapters, _, _, err := detectGatewaysWithClients(context.Background(), disc, dyn, "envoy-gateway")
		if err != nil {
			t.Fatal(err)
		}
		for _, a := range adapters {
			if a.ID == "envoy-gateway" && a.EntrypointReady {
				t.Fatalf("gateway with Programmed=False must not be reported ready: %+v", a)
			}
		}
	})

	t.Run("stale observedGeneration and unaccepted class rejected", func(t *testing.T) {
		gcAccepted := &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "gateway.networking.k8s.io/v1",
			"kind":       "GatewayClass",
			"metadata":   map[string]any{"name": "eg-accepted", "generation": int64(1)},
			"spec":       map[string]any{"controllerName": "gateway.envoyproxy.io/gatewayclass-controller"},
			"status": map[string]any{
				"conditions": []any{map[string]any{"type": "Accepted", "status": "True", "observedGeneration": int64(1)}},
			},
		}}
		gcPending := &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "gateway.networking.k8s.io/v1",
			"kind":       "GatewayClass",
			"metadata":   map[string]any{"name": "eg-pending", "generation": int64(2)},
			"spec":       map[string]any{"controllerName": "gateway.envoyproxy.io/gatewayclass-controller"},
			"status": map[string]any{
				"conditions": []any{map[string]any{"type": "Accepted", "status": "True", "observedGeneration": int64(1)}},
			},
		}}
		gw := &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "gateway.networking.k8s.io/v1",
			"kind":       "Gateway",
			"metadata":   map[string]any{"name": "wrong-class", "namespace": "kubeberth-system", "generation": int64(1)},
			"spec": map[string]any{
				"gatewayClassName": "eg-pending",
				"listeners":        []any{map[string]any{"name": "http", "protocol": "HTTP", "port": int64(80)}},
			},
			"status": map[string]any{
				"conditions": []any{
					map[string]any{"type": "Accepted", "status": "True", "observedGeneration": int64(1)},
					map[string]any{"type": "Programmed", "status": "True", "observedGeneration": int64(1)},
				},
				"listeners": []any{
					map[string]any{
						"name": "http",
						"conditions": []any{
							map[string]any{"type": "Accepted", "status": "True", "observedGeneration": int64(1)},
							map[string]any{"type": "Programmed", "status": "True", "observedGeneration": int64(1)},
						},
					},
				},
			},
		}}
		disc := newFakeDiscovery(gatewayAPIResources)
		dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(scheme, listKinds, gcAccepted, gcPending)
		_, _ = dyn.Resource(schema.GroupVersionResource{Group: "gateway.networking.k8s.io", Version: "v1", Resource: "gateways"}).Namespace("kubeberth-system").Create(context.Background(), gw, metav1.CreateOptions{})
		adapters, _, _, err := detectGatewaysWithClients(context.Background(), disc, dyn, "envoy-gateway")
		if err != nil {
			t.Fatal(err)
		}
		for _, a := range adapters {
			if a.ID == "envoy-gateway" {
				if !a.ControllerReady || a.EntrypointReady {
					t.Fatalf("expected eg-accepted controller ready but wrong-class gateway NOT ready, got %+v", a)
				}
			}
		}
	})

	t.Run("apisix stays generic and not traefik", func(t *testing.T) {
		gc := &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "gateway.networking.k8s.io/v1",
			"kind":       "GatewayClass",
			"metadata":   map[string]any{"name": "traefik-apisix", "generation": int64(1)},
			"spec":       map[string]any{"controllerName": "apisix.apache.org/apisix-ingress-controller"},
			"status": map[string]any{
				"conditions": []any{map[string]any{"type": "Accepted", "status": "True", "observedGeneration": int64(1)}},
			},
		}}
		disc := newFakeDiscovery(gatewayAPIResources[:2])
		dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(scheme, listKinds, gc)
		adapters, _, _, err := detectGatewaysWithClients(context.Background(), disc, dyn, "")
		if err != nil {
			t.Fatal(err)
		}
		byID := map[string]GatewayAdapterStatus{}
		for _, a := range adapters {
			byID[a.ID] = a
		}
		if byID["traefik"].Detected || len(byID["traefik"].GatewayClasses) != 0 {
			t.Fatalf("APISIX must not be classified as Traefik: %+v", byID["traefik"])
		}
		if !byID["traefik"].HTTPRouteReady {
			t.Fatalf("httpRouteReady must reflect API existence even when adapter is undetected: %+v", byID["traefik"])
		}
		if !byID["gateway-api"].ControllerReady || len(byID["gateway-api"].AcceptedClasses) != 1 {
			t.Fatalf("expected APISIX class on generic gateway-api adapter, got %+v", byID["gateway-api"])
		}
	})
}

type failingDiscovery struct {
	*fakediscovery.FakeDiscovery
	failGV map[string]error
}

func (f *failingDiscovery) ServerResourcesForGroupVersion(groupVersion string) (*metav1.APIResourceList, error) {
	if err, ok := f.failGV[groupVersion]; ok {
		return nil, err
	}
	return f.FakeDiscovery.ServerResourcesForGroupVersion(groupVersion)
}

func TestDetectGatewaysTCPRouteVersions(t *testing.T) {
	scheme := runtime.NewScheme()
	listKinds := map[schema.GroupVersionResource]string{
		{Group: "gateway.networking.k8s.io", Version: "v1", Resource: "gatewayclasses"}: "GatewayClassList",
		{Group: "gateway.networking.k8s.io", Version: "v1", Resource: "gateways"}:       "GatewayList",
	}
	httpOnly := &metav1.APIResourceList{
		GroupVersion: "gateway.networking.k8s.io/v1",
		APIResources: []metav1.APIResource{{Name: "httproutes", Kind: "HTTPRoute"}},
	}
	httpAndTCPV1 := &metav1.APIResourceList{
		GroupVersion: "gateway.networking.k8s.io/v1",
		APIResources: []metav1.APIResource{
			{Name: "httproutes", Kind: "HTTPRoute"},
			{Name: "tcproutes", Kind: "TCPRoute"},
		},
	}
	tcpV1Alpha2 := &metav1.APIResourceList{
		GroupVersion: "gateway.networking.k8s.io/v1alpha2",
		APIResources: []metav1.APIResource{{Name: "tcproutes", Kind: "TCPRoute"}},
	}

	cases := []struct {
		name        string
		resources   []*metav1.APIResourceList
		failGV      map[string]error
		wantHTTP    bool
		wantTCP     bool
		wantTCPVer  string
		wantContain string
		wantAbsent  string
	}{
		{
			name:        "only v1",
			resources:   []*metav1.APIResourceList{httpAndTCPV1},
			wantHTTP:    true,
			wantTCP:     true,
			wantTCPVer:  "v1",
			wantContain: "TCPRoute v1",
			wantAbsent:  "v1alpha2",
		},
		{
			name:        "only v1alpha2",
			resources:   []*metav1.APIResourceList{httpOnly, tcpV1Alpha2},
			wantHTTP:    true,
			wantTCP:     true,
			wantTCPVer:  "v1alpha2",
			wantContain: "TCPRoute v1alpha2",
		},
		{
			name:        "both v1 and v1alpha2 prefers v1",
			resources:   []*metav1.APIResourceList{httpAndTCPV1, tcpV1Alpha2},
			wantHTTP:    true,
			wantTCP:     true,
			wantTCPVer:  "v1",
			wantContain: "TCPRoute v1",
			wantAbsent:  "v1alpha2",
		},
		{
			name:       "neither tcproute version",
			resources:  []*metav1.APIResourceList{httpOnly},
			wantHTTP:   true,
			wantTCP:    false,
			wantTCPVer: "",
			wantAbsent: "TCPRoute",
		},
		{
			name:       "v1 discovery failure falls back to v1alpha2",
			resources:  []*metav1.APIResourceList{tcpV1Alpha2},
			failGV:     map[string]error{"gateway.networking.k8s.io/v1": context.DeadlineExceeded},
			wantHTTP:   false,
			wantTCP:    true,
			wantTCPVer: "v1alpha2",
		},
		{
			name:      "both discovery calls fail",
			resources: nil,
			failGV: map[string]error{
				"gateway.networking.k8s.io/v1":       context.DeadlineExceeded,
				"gateway.networking.k8s.io/v1alpha2": context.DeadlineExceeded,
			},
			wantHTTP:   false,
			wantTCP:    false,
			wantTCPVer: "",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			disc := &failingDiscovery{
				FakeDiscovery: newFakeDiscovery(tc.resources),
				failGV:        tc.failGV,
			}
			dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(scheme, listKinds)
			adapters, _, _, err := detectGatewaysWithClients(context.Background(), disc, dyn, "")
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			for _, a := range adapters {
				if a.HTTPRouteReady != tc.wantHTTP || a.TCPRouteReady != tc.wantTCP || a.TCPRouteVersion != tc.wantTCPVer {
					t.Fatalf("adapter %s got http=%v tcp=%v ver=%q, want http=%v tcp=%v ver=%q",
						a.ID, a.HTTPRouteReady, a.TCPRouteReady, a.TCPRouteVersion, tc.wantHTTP, tc.wantTCP, tc.wantTCPVer)
				}
				// CRD presence alone must never mark a controller ready for TCP traffic.
				if a.ControllerReady || a.EntrypointReady {
					t.Fatalf("adapter %s must not claim controller/entrypoint ready from CRDs alone: %+v", a.ID, a)
				}
				if a.ID == "gateway-api" {
					if tc.wantContain != "" && !strings.Contains(a.DetectedDetail, tc.wantContain) {
						t.Fatalf("expected %q in detail %q", tc.wantContain, a.DetectedDetail)
					}
					if tc.wantAbsent != "" && strings.Contains(a.DetectedDetail, tc.wantAbsent) {
						t.Fatalf("unexpected %q in detail %q", tc.wantAbsent, a.DetectedDetail)
					}
				}
			}
		})
	}
}
