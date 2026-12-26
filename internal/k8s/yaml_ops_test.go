package k8s

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/kubeberth/kubeberth/internal/store"
	"k8s.io/client-go/rest"
)

func TestParseAndValidateYAML(t *testing.T) {
	if _, err := ParseAndValidateYAML("ns-a", "apiVersion: v1\nkind: Secret\nmetadata:\n  name: s1\n"); !errors.Is(err, ErrYAMLForbidden) {
		t.Fatalf("expected ErrYAMLForbidden for Secret, got %v", err)
	}
	if _, err := ParseAndValidateYAML("ns-a", "apiVersion: rbac.authorization.k8s.io/v1\nkind: Role\nmetadata:\n  name: r1\n"); !errors.Is(err, ErrYAMLForbidden) {
		t.Fatalf("expected ErrYAMLForbidden for Role, got %v", err)
	}
	if _, err := ParseAndValidateYAML("ns-a", "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: kube-root-ca.crt\n"); !errors.Is(err, ErrYAMLForbidden) {
		t.Fatalf("expected ErrYAMLForbidden for kube-root-ca.crt, got %v", err)
	}
	if _, err := ParseAndValidateYAML("ns-a", "apiVersion: v1\nkind: Pod\nmetadata:\n  name: p1\n"); !errors.Is(err, ErrYAMLInvalid) {
		t.Fatalf("expected ErrYAMLInvalid for immutable Pod edit, got %v", err)
	}
	if _, err := ParseAndValidateYAML("ns-a", "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: cm1\n  namespace: ns-b\n"); !errors.Is(err, ErrYAMLInvalid) {
		t.Fatalf("expected namespace mismatch error, got %v", err)
	}
	if _, err := ParseAndValidateYAML("ns-a", "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: cm1\n---\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: cm2\n"); !errors.Is(err, ErrYAMLInvalid) {
		t.Fatalf("expected multi-doc rejection, got %v", err)
	}

	parsed, err := ParseAndValidateYAML("ns-a", `
apiVersion: v1
kind: ConfigMap
metadata:
  name: app-cfg
  uid: should-strip
  resourceVersion: "99"
  annotations:
    kubectl.kubernetes.io/last-applied-configuration: "{}"
    keep: "yes"
data:
  MODE: prod
status:
  ignored: true
`)
	if err != nil {
		t.Fatalf("unexpected valid YAML error: %v", err)
	}
	if parsed.Namespace != "ns-a" || parsed.Name != "app-cfg" || parsed.Spec.Kind != "ConfigMap" {
		t.Fatalf("unexpected parsed metadata: %+v", parsed)
	}
	if strings.Contains(parsed.CleanYAML, "should-strip") || strings.Contains(parsed.CleanYAML, "last-applied-configuration") || strings.Contains(parsed.CleanYAML, "ignored") {
		t.Fatalf("expected server noise to be stripped from CleanYAML:\n%s", parsed.CleanYAML)
	}
	if !strings.Contains(parsed.CleanYAML, "keep: \"yes\"") && !strings.Contains(parsed.CleanYAML, "keep: yes") {
		t.Fatalf("expected user annotation to survive:\n%s", parsed.CleanYAML)
	}

	// Ops resource kinds: HPA, PDB, ServiceAccount accepted; ReadOnly ResourceQuota/LimitRange rejected for direct edit.
	hpaParsed, err := ParseAndValidateYAML("ns-a", `
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: api-gateway-hpa
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: api-gateway
  minReplicas: 2
  maxReplicas: 6
`)
	if err != nil || hpaParsed.Spec.Kind != "HorizontalPodAutoscaler" || hpaParsed.Name != "api-gateway-hpa" {
		t.Fatalf("expected valid HPA YAML, got parsed=%+v err=%v", hpaParsed, err)
	}
	pdbParsed, err := ParseAndValidateYAML("ns-a", `
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: api-gateway-pdb
spec:
  minAvailable: 1
`)
	if err != nil || pdbParsed.Spec.Kind != "PodDisruptionBudget" {
		t.Fatalf("expected valid PDB YAML, got parsed=%+v err=%v", pdbParsed, err)
	}
	saParsed, err := ParseAndValidateYAML("ns-a", `
apiVersion: v1
kind: ServiceAccount
metadata:
  name: order-runner
`)
	if err != nil || saParsed.Spec.Kind != "ServiceAccount" {
		t.Fatalf("expected valid ServiceAccount YAML, got parsed=%+v err=%v", saParsed, err)
	}
	if _, err := ParseAndValidateYAML("ns-a", "apiVersion: v1\nkind: ResourceQuota\nmetadata:\n  name: kubeberth-quota\n"); !errors.Is(err, ErrYAMLInvalid) {
		t.Fatalf("expected ErrYAMLInvalid for read-only ResourceQuota, got %v", err)
	}
	if _, err := ParseAndValidateYAML("ns-a", "apiVersion: v1\nkind: LimitRange\nmetadata:\n  name: kubeberth-limits\n"); !errors.Is(err, ErrYAMLInvalid) {
		t.Fatalf("expected ErrYAMLInvalid for read-only LimitRange, got %v", err)
	}
}

func TestGetApplyDeleteResourceYAML(t *testing.T) {
	var rv atomic.Int32
	rv.Store(10)
	var lastPutBody []byte
	var deleted atomic.Bool

	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/api/v1/namespaces/demo/services/web" && r.Method == http.MethodGet:
			if deleted.Load() {
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"NotFound","code":404}`))
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"apiVersion": "v1",
				"kind":       "Service",
				"metadata": map[string]any{
					"name":            "web",
					"namespace":       "demo",
					"uid":             "svc-uid",
					"resourceVersion": "10",
					"managedFields":   []any{map[string]any{"manager": "kubectl"}},
				},
				"spec": map[string]any{
					"type":       "ClusterIP",
					"clusterIP":  "10.96.0.42",
					"clusterIPs": []string{"10.96.0.42"},
					"ports":      []any{map[string]any{"port": 80}},
				},
				"status": map[string]any{"loadBalancer": map[string]any{}},
			})
		case r.URL.Path == "/api/v1/namespaces/demo/services/web" && r.Method == http.MethodPut:
			lastPutBody, _ = io.ReadAll(r.Body)
			rv.Add(1)
			var obj map[string]any
			_ = json.Unmarshal(lastPutBody, &obj)
			obj["metadata"].(map[string]any)["resourceVersion"] = "11"
			_ = json.NewEncoder(w).Encode(obj)
		case r.URL.Path == "/api/v1/namespaces/demo/services/web" && r.Method == http.MethodDelete:
			deleted.Store(true)
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "Success"})
		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"NotFound","code":404}`))
		}
	}))
	defer fake.Close()

	mgr := NewManager()
	if err := mgr.RegisterRestConfig("c1", &rest.Config{Host: fake.URL}); err != nil {
		t.Fatal(err)
	}
	cl := &store.Cluster{ID: "c1"}

	detail, err := mgr.GetResourceYAML(context.Background(), cl, "demo", "Service", "web")
	if err != nil {
		t.Fatalf("GetResourceYAML failed: %v", err)
	}
	if detail.ResourceVersion != "10" || strings.Contains(detail.YAML, "managedFields") || strings.Contains(detail.YAML, "svc-uid") {
		t.Fatalf("unexpected detail: %+v", detail)
	}

	// Conflict check with stale RV
	_, err = mgr.ApplyResourceYAML(context.Background(), cl, "demo", "apiVersion: v1\nkind: Service\nmetadata:\n  name: web\nspec:\n  type: ClusterIP\n  ports:\n    - port: 8080\n", "9", false)
	if !errors.Is(err, ErrYAMLConflict) {
		t.Fatalf("expected ErrYAMLConflict on stale RV, got %v", err)
	}

	// Valid update omitting clusterIP should automatically preserve 10.96.0.42
	res, err := mgr.ApplyResourceYAML(context.Background(), cl, "demo", "apiVersion: v1\nkind: Service\nmetadata:\n  name: web\nspec:\n  type: ClusterIP\n  ports:\n    - port: 8080\n", "10", false)
	if err != nil {
		t.Fatalf("ApplyResourceYAML failed: %v", err)
	}
	if res.Action != "update" || res.ResourceVersion != "11" {
		t.Fatalf("unexpected apply result: %+v", res)
	}
	if !strings.Contains(string(lastPutBody), `"clusterIP":"10.96.0.42"`) {
		t.Fatalf("expected immutable clusterIP preserved in PUT body: %s", string(lastPutBody))
	}

	// Delete check
	if _, err := mgr.DeleteResourceObject(context.Background(), cl, "demo", "Service", "web", "99"); !errors.Is(err, ErrYAMLConflict) {
		t.Fatalf("expected ErrYAMLConflict on delete RV mismatch, got %v", err)
	}
	if _, err := mgr.DeleteResourceObject(context.Background(), cl, "demo", "Service", "web", "10"); err != nil {
		t.Fatalf("DeleteResourceObject failed: %v", err)
	}
	if !deleted.Load() {
		t.Fatal("expected DELETE call")
	}
}
