package k8s

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/kubeberth/kubeberth/internal/store"
	"k8s.io/client-go/rest"
)

func TestNoIngressPlatformWide(t *testing.T) {
	ctx := context.Background()
	mgr := NewManager() // No cluster registered: any cluster touch would fail with client error, not ErrYAMLForbidden.
	cl := &store.Cluster{ID: "unregistered"}

	// 1. LookupEditableResource rejects all Ingress/IngressClass variants.
	for _, kind := range []string{"Ingress", "ingress", "ingresses", "IngressClass", "ingressclasses", "IngressList"} {
		_, err := LookupEditableResource(kind)
		if !errors.Is(err, ErrYAMLForbidden) || !strings.Contains(err.Error(), "HTTPRoute") {
			t.Fatalf("LookupEditableResource(%q): expected ErrYAMLForbidden guiding to HTTPRoute, got %v", kind, err)
		}
	}

	// 2. Normal types (including NetworkPolicy with ingress rules and HTTPRoute) remain allowed.
	for _, kind := range []string{"NetworkPolicy", "HTTPRoute", "TCPRoute", "Deployment", "Service", "ConfigMap"} {
		if _, err := LookupEditableResource(kind); err != nil {
			t.Fatalf("LookupEditableResource(%q): unexpected error: %v", kind, err)
		}
	}

	// 3. ApplyResourceYAML rejects Ingress and IngressClass BEFORE touching the cluster.
	ingressYAML := `apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: legacy-web
spec:
  rules:
  - host: demo.local
`
	ingressClassYAML := `apiVersion: networking.k8s.io/v1
kind: IngressClass
metadata:
  name: nginx
spec:
  controller: k8s.io/ingress-nginx
`
	for name, doc := range map[string]string{"Ingress": ingressYAML, "IngressClass": ingressClassYAML} {
		if _, err := mgr.ApplyResourceYAML(ctx, cl, "demo", doc, "", true); !errors.Is(err, ErrYAMLForbidden) {
			t.Fatalf("ApplyResourceYAML(%s): expected ErrYAMLForbidden before cluster touch, got %v", name, err)
		}
	}

	// 4. DeleteResourceObject rejects Ingress and IngressClass BEFORE touching the cluster.
	for _, kind := range []string{"Ingress", "IngressClass"} {
		if _, err := mgr.DeleteResourceObject(ctx, cl, "demo", kind, "legacy-web", ""); !errors.Is(err, ErrYAMLForbidden) {
			t.Fatalf("DeleteResourceObject(%s): expected ErrYAMLForbidden before cluster touch, got %v", kind, err)
		}
	}

	// 5. NetworkPolicy containing ingress: rules block and HTTPRoute pass ParseAndValidateYAML.
	netpolYAML := `apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-web
spec:
  podSelector: {}
  policyTypes:
  - Ingress
  ingress:
  - from:
    - podSelector: {}
`
	if parsed, err := ParseAndValidateYAML("demo", netpolYAML); err != nil || parsed.Spec.Kind != "NetworkPolicy" {
		t.Fatalf("ParseAndValidateYAML(NetworkPolicy): unexpected err=%v parsed=%+v", err, parsed)
	}
	httpRouteYAML := `apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: web-rt
spec:
  hostnames:
  - web.dev.local
`
	if parsed, err := ParseAndValidateYAML("demo", httpRouteYAML); err != nil || parsed.Spec.Kind != "HTTPRoute" {
		t.Fatalf("ParseAndValidateYAML(HTTPRoute): unexpected err=%v parsed=%+v", err, parsed)
	}

	// 6. SnapshotObjects rejects legacy snapshots containing Ingress/IngressClass.
	if _, err := SnapshotObjects("demo", ingressYAML); !errors.Is(err, ErrYAMLForbidden) {
		t.Fatalf("SnapshotObjects(Ingress): expected ErrYAMLForbidden, got %v", err)
	}
	if _, err := SnapshotObjects("demo", ingressClassYAML); !errors.Is(err, ErrYAMLForbidden) {
		t.Fatalf("SnapshotObjects(IngressClass): expected ErrYAMLForbidden, got %v", err)
	}

	// 7. DeployReleaseToSpace rejects multi-doc release containing Ingress BEFORE touching the cluster.
	mixedRelease := `apiVersion: v1
kind: ConfigMap
metadata:
  name: app-cfg
data:
  k: v
---
` + ingressYAML
	if _, _, err := mgr.DeployReleaseToSpace(ctx, cl, "demo", mixedRelease); !errors.Is(err, ErrYAMLForbidden) {
		t.Fatalf("DeployReleaseToSpace(mixed with Ingress): expected ErrYAMLForbidden before cluster touch, got %v", err)
	}

	// 8. GetResourceYAML preserves read-only inspection of existing legacy Ingresses.
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || !strings.HasSuffix(r.URL.Path, "/ingresses/legacy-web") {
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"apiVersion": "networking.k8s.io/v1",
			"kind":       "Ingress",
			"metadata":   map[string]any{"name": "legacy-web", "namespace": "demo", "resourceVersion": "42"},
			"spec":       map[string]any{},
		})
	}))
	defer fake.Close()

	readMgr := NewManager()
	if err := readMgr.RegisterRestConfig("c-ro", &rest.Config{Host: fake.URL}); err != nil {
		t.Fatal(err)
	}
	detail, err := readMgr.GetResourceYAML(ctx, &store.Cluster{ID: "c-ro"}, "demo", "Ingress", "legacy-web")
	if err != nil {
		t.Fatalf("GetResourceYAML(Ingress read-only): %v", err)
	}
	if !detail.ReadOnly || detail.Kind != "Ingress" || detail.Name != "legacy-web" {
		t.Fatalf("expected ReadOnly=true legacy Ingress detail, got %+v", detail)
	}
}
