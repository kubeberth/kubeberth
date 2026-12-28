package provider

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
)

type fakeGatewayServer struct {
	mu             sync.Mutex
	server         *httptest.Server
	gateways       map[string]map[string]any // ns/name -> object
	gatewayClasses []string
	httpRoutes     map[string]map[string]any
	gwUpdates      int
	gwCreates      int
	gcLists        int
}

func newFakeGatewayServer(t *testing.T) *fakeGatewayServer {
	t.Helper()
	f := &fakeGatewayServer{
		gateways:   map[string]map[string]any{},
		httpRoutes: map[string]map[string]any{},
	}
	f.server = httptest.NewServer(http.HandlerFunc(f.serve))
	t.Cleanup(f.server.Close)
	return f
}

func (f *fakeGatewayServer) clients(t *testing.T) (*rest.Config, *kubernetes.Clientset) {
	t.Helper()
	cfg := &rest.Config{Host: f.server.URL}
	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		t.Fatalf("new clientset: %v", err)
	}
	return cfg, cs
}

func (f *fakeGatewayServer) serve(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	p := r.URL.Path

	if strings.HasPrefix(p, "/api/v1/namespaces/") {
		if r.Method == http.MethodGet {
			name := strings.TrimPrefix(p, "/api/v1/namespaces/")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"apiVersion": "v1", "kind": "Namespace",
				"metadata": map[string]any{"name": name},
			})
			return
		}
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(map[string]any{"apiVersion": "v1", "kind": "Namespace"})
		return
	}

	if p == "/apis/gateway.networking.k8s.io/v1/gatewayclasses" && r.Method == http.MethodGet {
		f.gcLists++
		items := make([]map[string]any, 0, len(f.gatewayClasses))
		for _, name := range f.gatewayClasses {
			items = append(items, map[string]any{
				"apiVersion": "gateway.networking.k8s.io/v1",
				"kind":       "GatewayClass",
				"metadata":   map[string]any{"name": name},
			})
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"apiVersion": "gateway.networking.k8s.io/v1",
			"kind":       "GatewayClassList",
			"items":      items,
		})
		return
	}

	if strings.HasPrefix(p, "/apis/gateway.networking.k8s.io/v1/namespaces/") {
		restPath := strings.TrimPrefix(p, "/apis/gateway.networking.k8s.io/v1/namespaces/")
		parts := strings.Split(restPath, "/")
		if len(parts) >= 2 {
			ns, res := parts[0], parts[1]
			name := ""
			if len(parts) >= 3 {
				name = parts[2]
			}
			var store map[string]map[string]any
			switch res {
			case "gateways":
				store = f.gateways
			case "httproutes":
				store = f.httpRoutes
			}
			if store != nil {
				key := ns + "/" + name
				switch r.Method {
				case http.MethodGet:
					obj, ok := store[key]
					if !ok {
						w.WriteHeader(http.StatusNotFound)
						_ = json.NewEncoder(w).Encode(map[string]any{
							"kind": "Status", "apiVersion": "v1", "status": "Failure", "reason": "NotFound", "code": 404,
						})
						return
					}
					_ = json.NewEncoder(w).Encode(obj)
					return
				case http.MethodPost:
					body, _ := io.ReadAll(r.Body)
					var obj map[string]any
					_ = json.Unmarshal(body, &obj)
					meta, _ := obj["metadata"].(map[string]any)
					if meta == nil {
						meta = map[string]any{}
						obj["metadata"] = meta
					}
					n, _ := meta["name"].(string)
					store[ns+"/"+n] = obj
					if res == "gateways" {
						f.gwCreates++
					}
					w.WriteHeader(http.StatusCreated)
					_ = json.NewEncoder(w).Encode(obj)
					return
				case http.MethodPut:
					body, _ := io.ReadAll(r.Body)
					var obj map[string]any
					_ = json.Unmarshal(body, &obj)
					store[key] = obj
					if res == "gateways" {
						f.gwUpdates++
					}
					w.WriteHeader(http.StatusOK)
					_ = json.NewEncoder(w).Encode(obj)
					return
				}
			}
		}
	}

	w.WriteHeader(http.StatusNotFound)
}

func makeGW(ns, name, class string, port int64, managed bool) map[string]any {
	labels := map[string]any{}
	if managed {
		labels["kubeberth.io/managed-by"] = "kubeberth"
	}
	return map[string]any{
		"apiVersion": "gateway.networking.k8s.io/v1",
		"kind":       "Gateway",
		"metadata": map[string]any{
			"name":      name,
			"namespace": ns,
			"labels":    labels,
		},
		"spec": map[string]any{
			"gatewayClassName": class,
			"listeners": []any{
				map[string]any{
					"name":     "http",
					"protocol": "HTTP",
					"port":     port,
				},
			},
		},
	}
}

func gwHTTPPort(t *testing.T, obj map[string]any) int32 {
	t.Helper()
	spec, _ := obj["spec"].(map[string]any)
	listeners, _ := spec["listeners"].([]any)
	port, ok := findHTTPListenerPort(listeners)
	if !ok {
		t.Fatalf("missing http listener in %+v", obj)
	}
	return port
}

func TestBuiltinTraefikAccessURLAndListenerPreservation(t *testing.T) {
	ctx := context.Background()
	reg := NewRegistry()

	// 1. Existing managed kubeberth-traefik Gateway listening on 8000, legacy caller omits GatewayClassName and passes HTTPPort=80.
	t.Run("legacy caller reuses existing kubeberth-traefik without downgrade", func(t *testing.T) {
		fake := newFakeGatewayServer(t)
		fake.gateways["kubeberth-system/kubeberth-gateway"] = makeGW("kubeberth-system", "kubeberth-gateway", BuiltinTraefikGatewayClass, 8000, true)
		fake.gatewayClasses = []string{"eg", BuiltinTraefikGatewayClass}
		cfg, cs := fake.clients(t)

		res, err := reg.GetRouteProvider("traefik").ProvisionRoute(ctx, cfg, cs, RouteSpec{
			Protocol:         "http",
			Namespace:        "dev-app",
			Name:             "rt-web",
			Host:             "app.dev.local",
			HTTPPort:         80, // legacy default
			ServiceName:      "web",
			ServicePort:      80,
			GatewayName:      "kubeberth-gateway",
			GatewayNamespace: "kubeberth-system",
		})
		if err != nil {
			t.Fatalf("ProvisionRoute: %v", err)
		}
		if res.AccessURL != "http://app.dev.local" {
			t.Fatalf("AccessURL = %q, want http://app.dev.local", res.AccessURL)
		}
		if got := gwHTTPPort(t, fake.gateways["kubeberth-system/kubeberth-gateway"]); got != 8000 {
			t.Fatalf("internal listener port = %d, want 8000", got)
		}
		if fake.gwUpdates != 0 || fake.gcLists != 0 {
			t.Fatalf("expected 0 Gateway updates and 0 GatewayClass lists, got updates=%d gcLists=%d", fake.gwUpdates, fake.gcLists)
		}
	})

	// 2. Explicit kubeberth-traefik with HTTPPort=8000 -> AccessURL is port 80, listener stays 8000.
	t.Run("explicit kubeberth-traefik 8000 maps to 80", func(t *testing.T) {
		fake := newFakeGatewayServer(t)
		cfg, cs := fake.clients(t)

		res, err := reg.GetRouteProvider("traefik").ProvisionRoute(ctx, cfg, cs, RouteSpec{
			Protocol:         "http",
			Namespace:        "dev-app",
			Name:             "rt-web",
			Host:             "app.dev.local",
			HTTPPort:         8000,
			ServiceName:      "web",
			ServicePort:      80,
			GatewayClassName: BuiltinTraefikGatewayClass,
			GatewayName:      "kb-traefik-gw",
			GatewayNamespace: "kubeberth-traefik",
		})
		if err != nil {
			t.Fatalf("ProvisionRoute: %v", err)
		}
		if res.AccessURL != "http://app.dev.local" {
			t.Fatalf("AccessURL = %q, want http://app.dev.local", res.AccessURL)
		}
		if got := gwHTTPPort(t, fake.gateways["kubeberth-traefik/kb-traefik-gw"]); got != 8000 {
			t.Fatalf("internal listener port = %d, want 8000", got)
		}
	})

	// 2b. Creating a new built-in kubeberth-traefik Gateway with legacy default HTTPPort=80 -> listener 8000, AccessURL port 80.
	t.Run("create kubeberth-traefik with legacy default 80 uses listener 8000", func(t *testing.T) {
		fake := newFakeGatewayServer(t)
		cfg, cs := fake.clients(t)

		res, err := reg.GetRouteProvider("traefik").ProvisionRoute(ctx, cfg, cs, RouteSpec{
			Protocol:         "http",
			Namespace:        "dev-app",
			Name:             "rt-web",
			Host:             "app.dev.local",
			HTTPPort:         80,
			ServiceName:      "web",
			ServicePort:      80,
			GatewayClassName: BuiltinTraefikGatewayClass,
			GatewayName:      "kb-traefik-default",
			GatewayNamespace: "kubeberth-traefik",
		})
		if err != nil {
			t.Fatalf("ProvisionRoute: %v", err)
		}
		if res.AccessURL != "http://app.dev.local" {
			t.Fatalf("AccessURL = %q, want http://app.dev.local", res.AccessURL)
		}
		if got := gwHTTPPort(t, fake.gateways["kubeberth-traefik/kb-traefik-default"]); got != 8000 {
			t.Fatalf("internal listener port = %d, want 8000", got)
		}
	})

	// 2c. EnsureGateway creating a new built-in kubeberth-traefik Gateway with legacy default 80 uses listener 8000.
	t.Run("EnsureGateway create kubeberth-traefik with legacy default 80 uses listener 8000", func(t *testing.T) {
		fake := newFakeGatewayServer(t)
		cfg, cs := fake.clients(t)

		if err := EnsureGateway(ctx, cfg, cs, "kubeberth-traefik", "kb-traefik-new", BuiltinTraefikGatewayClass, 0, 80); err != nil {
			t.Fatalf("EnsureGateway: %v", err)
		}
		if got := gwHTTPPort(t, fake.gateways["kubeberth-traefik/kb-traefik-new"]); got != 8000 {
			t.Fatalf("internal listener port = %d, want 8000", got)
		}
	})

	// 3. Built-in kubeberth-traefik with custom external port 8081 preserves 8081.
	t.Run("kubeberth-traefik custom external port kept", func(t *testing.T) {
		fake := newFakeGatewayServer(t)
		fake.gateways["kubeberth-system/kubeberth-gateway"] = makeGW("kubeberth-system", "kubeberth-gateway", BuiltinTraefikGatewayClass, 8000, true)
		cfg, cs := fake.clients(t)

		res, err := reg.GetRouteProvider("traefik").ProvisionRoute(ctx, cfg, cs, RouteSpec{
			Protocol:         "http",
			Namespace:        "dev-app",
			Name:             "rt-web",
			Host:             "app.dev.local",
			HTTPPort:         8081,
			ServiceName:      "web",
			ServicePort:      80,
			GatewayClassName: BuiltinTraefikGatewayClass,
		})
		if err != nil {
			t.Fatalf("ProvisionRoute: %v", err)
		}
		if res.AccessURL != "http://app.dev.local:8081" {
			t.Fatalf("AccessURL = %q, want http://app.dev.local:8081", res.AccessURL)
		}
	})

	// 4. External Traefik (class "traefik") and Envoy ("eg") listening on 8000 keep :8000.
	for _, tc := range []struct {
		name     string
		provider string
		class    string
		port     int32
		wantURL  string
	}{
		{"external traefik 8000", "traefik", "traefik", 8000, "http://app.dev.local:8000"},
		{"envoy 8000", "envoy-gateway", "eg", 8000, "http://app.dev.local:8000"},
		{"envoy 8081", "envoy-gateway", "eg", 8081, "http://app.dev.local:8081"},
		{"envoy 80", "envoy-gateway", "eg", 80, "http://app.dev.local"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := newFakeGatewayServer(t)
			fake.gateways["ext-ns/ext-gw"] = makeGW("ext-ns", "ext-gw", tc.class, int64(tc.port), false)
			cfg, cs := fake.clients(t)

			res, err := reg.GetRouteProvider(tc.provider).ProvisionRoute(ctx, cfg, cs, RouteSpec{
				Protocol:         "http",
				Namespace:        "dev-app",
				Name:             "rt-web",
				Host:             "app.dev.local",
				HTTPPort:         tc.port,
				ServiceName:      "web",
				ServicePort:      80,
				GatewayName:      "ext-gw",
				GatewayNamespace: "ext-ns",
			})
			if err != nil {
				t.Fatalf("ProvisionRoute: %v", err)
			}
			if res.AccessURL != tc.wantURL {
				t.Fatalf("AccessURL = %q, want %q", res.AccessURL, tc.wantURL)
			}
			if fake.gwUpdates != 0 {
				t.Fatalf("expected external Gateway untouched, got %d updates", fake.gwUpdates)
			}
		})
	}
}

func TestGatewaySelectionAndMismatchSafety(t *testing.T) {
	ctx := context.Background()
	reg := NewRegistry()

	// 1. Multiple GatewayClasses with no explicit or default class -> refuse instead of picking first.
	t.Run("multiple classes without explicit class refused", func(t *testing.T) {
		fake := newFakeGatewayServer(t)
		fake.gatewayClasses = []string{"eg", BuiltinTraefikGatewayClass}
		cfg, cs := fake.clients(t)

		_, err := reg.GetRouteProvider("gateway-api").ProvisionRoute(ctx, cfg, cs, RouteSpec{
			Protocol:    "http",
			Namespace:   "dev-app",
			Name:        "rt-web",
			Host:        "app.dev.local",
			ServiceName: "web",
			ServicePort: 80,
		})
		if err == nil || !strings.Contains(err.Error(), "multiple GatewayClasses") {
			t.Fatalf("expected multiple GatewayClasses error, got %v", err)
		}
		if fake.gwCreates != 0 {
			t.Fatalf("must not create Gateway when class is ambiguous, got %d", fake.gwCreates)
		}
	})

	// 2. Single GatewayClass with no explicit class -> reuses that single class.
	t.Run("single class reused cleanly", func(t *testing.T) {
		fake := newFakeGatewayServer(t)
		fake.gatewayClasses = []string{BuiltinTraefikGatewayClass}
		cfg, cs := fake.clients(t)

		res, err := reg.GetRouteProvider("gateway-api").ProvisionRoute(ctx, cfg, cs, RouteSpec{
			Protocol:    "http",
			Namespace:   "dev-app",
			Name:        "rt-web",
			Host:        "app.dev.local",
			ServiceName: "web",
			ServicePort: 80,
		})
		if err != nil {
			t.Fatalf("ProvisionRoute: %v", err)
		}
		if res.AccessURL != "http://app.dev.local" {
			t.Fatalf("AccessURL = %q, want http://app.dev.local", res.AccessURL)
		}
		if got := gwHTTPPort(t, fake.gateways["kubeberth-system/kubeberth-gateway"]); got != 8000 {
			t.Fatalf("internal listener port = %d, want 8000", got)
		}
	})

	// 3. Explicit class mismatch against existing Gateway -> refuse without modifying Gateway or creating route.
	t.Run("explicit class mismatch refuses to modify existing gateway", func(t *testing.T) {
		fake := newFakeGatewayServer(t)
		fake.gateways["ext-ns/ext-gw"] = makeGW("ext-ns", "ext-gw", "eg", 80, false)
		cfg, cs := fake.clients(t)

		_, err := reg.GetRouteProvider("traefik").ProvisionRoute(ctx, cfg, cs, RouteSpec{
			Protocol:         "http",
			Namespace:        "dev-app",
			Name:             "rt-web",
			Host:             "app.dev.local",
			ServiceName:      "web",
			ServicePort:      80,
			GatewayClassName: BuiltinTraefikGatewayClass,
			GatewayName:      "ext-gw",
			GatewayNamespace: "ext-ns",
		})
		if err == nil || !strings.Contains(err.Error(), "does not match") {
			t.Fatalf("expected class mismatch error, got %v", err)
		}
		if fake.gwUpdates != 0 || len(fake.httpRoutes) != 0 {
			t.Fatalf("must not modify Gateway or create HTTPRoute: updates=%d routes=%d", fake.gwUpdates, len(fake.httpRoutes))
		}
	})

	// 4. Default provider class mismatch against existing external Gateway -> reuse without mutating.
	t.Run("default provider class does not mutate existing external gateway", func(t *testing.T) {
		fake := newFakeGatewayServer(t)
		fake.gateways["ext-ns/ext-gw"] = makeGW("ext-ns", "ext-gw", "eg", 8081, false)
		cfg, cs := fake.clients(t)

		res, err := reg.GetRouteProvider("traefik").ProvisionRoute(ctx, cfg, cs, RouteSpec{
			Protocol:         "http",
			Namespace:        "dev-app",
			Name:             "rt-web",
			Host:             "app.dev.local",
			HTTPPort:         80,
			ServiceName:      "web",
			ServicePort:      80,
			GatewayName:      "ext-gw",
			GatewayNamespace: "ext-ns",
		})
		if err != nil {
			t.Fatalf("ProvisionRoute: %v", err)
		}
		if res.AccessURL != "http://app.dev.local:8081" {
			t.Fatalf("AccessURL = %q, want http://app.dev.local:8081", res.AccessURL)
		}
		if got := gwHTTPPort(t, fake.gateways["ext-ns/ext-gw"]); got != 8081 {
			t.Fatalf("external Gateway port changed to %d, want 8081", got)
		}
		if fake.gwUpdates != 0 {
			t.Fatalf("external Gateway must not be updated, got %d", fake.gwUpdates)
		}
	})

	// 5. EnsureGateway preserves managed kubeberth-traefik listener 8000 when legacy default 80 is passed.
	t.Run("EnsureGateway preserves managed kubeberth-traefik 8000 on legacy 80", func(t *testing.T) {
		fake := newFakeGatewayServer(t)
		fake.gateways["kubeberth-system/kubeberth-gateway"] = makeGW("kubeberth-system", "kubeberth-gateway", BuiltinTraefikGatewayClass, 8000, true)
		cfg, cs := fake.clients(t)

		if err := EnsureGateway(ctx, cfg, cs, "kubeberth-system", "kubeberth-gateway", "", 0, 80); err != nil {
			t.Fatalf("EnsureGateway: %v", err)
		}
		if got := gwHTTPPort(t, fake.gateways["kubeberth-system/kubeberth-gateway"]); got != 8000 {
			t.Fatalf("managed kubeberth-traefik port downgraded to %d, want 8000", got)
		}
		if fake.gwUpdates != 0 {
			t.Fatalf("expected 0 updates when preserving 8000, got %d", fake.gwUpdates)
		}
	})

	// 6. EnsureGateway never mutates an externally managed Gateway.
	t.Run("EnsureGateway does not mutate external gateway", func(t *testing.T) {
		fake := newFakeGatewayServer(t)
		fake.gateways["ext-ns/ext-gw"] = makeGW("ext-ns", "ext-gw", "traefik", 8000, false)
		cfg, cs := fake.clients(t)

		if err := EnsureGateway(ctx, cfg, cs, "ext-ns", "ext-gw", "", 0, 8081); err != nil {
			t.Fatalf("EnsureGateway: %v", err)
		}
		if got := gwHTTPPort(t, fake.gateways["ext-ns/ext-gw"]); got != 8000 {
			t.Fatalf("external Gateway port changed to %d, want 8000", got)
		}
		if fake.gwUpdates != 0 {
			t.Fatalf("expected 0 updates on external Gateway, got %d", fake.gwUpdates)
		}
	})
}
