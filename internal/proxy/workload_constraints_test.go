package proxy

import (
	"encoding/json"
	"github.com/kubeberth/kubeberth/internal/store"
	"strings"
	"testing"
)

func TestWorkloadConstraintsNativeManifests(t *testing.T) {
	g := store.SpaceGuardrails{RestrictSecrets: true, AllowedSecrets: []string{"app-config"}, RestrictServiceAccounts: true, AllowedServiceAccounts: []string{"default"}, DisableServiceAccountAutomount: true}
	for _, resource := range []string{"pods", "replicationcontrollers", "deployments", "statefulsets", "daemonsets", "replicasets", "jobs", "cronjobs"} {
		t.Run(resource, func(t *testing.T) {
			spec := map[string]any{"automountServiceAccountToken": false, "containers": []any{map[string]any{"name": "app", "image": "example/app", "envFrom": []any{map[string]any{"secretRef": map[string]any{"name": "app-config"}}}}}}
			obj := map[string]any{"spec": spec}
			group := ""
			if resource != "pods" {
				obj = map[string]any{"spec": map[string]any{"template": map[string]any{"spec": spec}}}
			}
			switch resource {
			case "deployments", "statefulsets", "daemonsets", "replicasets":
				group = "apps"
			case "jobs", "cronjobs":
				group = "batch"
			}
			if resource == "cronjobs" {
				obj = map[string]any{"spec": map[string]any{"jobTemplate": obj}}
			}
			body, _ := json.Marshal(obj)
			p := ParsedK8sRequest{Resource: resource, APIGroup: group, Verb: "create"}
			if msg := checkWorkloadConstraints(g, p, body, "application/json"); msg != "" {
				t.Fatal(msg)
			}
			spec["serviceAccountName"] = "other-account"
			body, _ = json.Marshal(obj)
			if msg := checkWorkloadConstraints(g, p, body, "application/json"); !strings.Contains(msg, "ServiceAccount") {
				t.Fatal("expected account rejection")
			}
			delete(spec, "serviceAccountName")
			spec["automountServiceAccountToken"] = true
			body, _ = json.Marshal(obj)
			if msg := checkWorkloadConstraints(g, p, body, "application/json"); !strings.Contains(msg, "automount") {
				t.Fatal("expected automount rejection")
			}
		})
	}
}

func TestWorkloadConstraintsReferencesAndFallback(t *testing.T) {
	base := `{"spec":{"automountServiceAccountToken":false,"containers":[{"name":"app","image":"example/app"}],%s}}`
	g := store.SpaceGuardrails{RestrictSecrets: true, AllowedSecrets: []string{"app-config"}}
	for _, field := range []string{`"imagePullSecrets":[{"name":"app-config"}]`, `"volumes":[{"secret":{"secretName":"app-config"}}]`, `"volumes":[{"projected":{"sources":[{"secret":{"name":"app-config"}}]}}]`, `"initContainers":[{"env":[{"valueFrom":{"secretKeyRef":{"name":"app-config","key":"setting"}}}]}]`} {
		body := []byte(strings.Replace(base, "%s", field, 1))
		p := ParsedK8sRequest{Resource: "pods", Verb: "create"}
		if msg := checkWorkloadConstraints(g, p, body, "application/json"); msg != "" {
			t.Fatal(msg)
		}
		body = []byte(strings.ReplaceAll(string(body), "app-config", "other-config"))
		if msg := checkWorkloadConstraints(g, p, body, "application/json"); !strings.Contains(msg, "Secret reference") {
			t.Fatal("expected Secret rejection")
		}
	}
	body := []byte(`{"spec":{"containers":[{"name":"app","image":"example/app"}]}}`)
	for _, tc := range []struct {
		p     ParsedK8sRequest
		ct    string
		allow bool
	}{
		{ParsedK8sRequest{Resource: "pods", Verb: "patch"}, "application/merge-patch+json", false},
		{ParsedK8sRequest{Resource: "pods", Verb: "patch"}, "application/json-patch+json", false},
		{ParsedK8sRequest{Resource: "pods", Verb: "patch"}, "application/apply-patch+yaml", false},
		{ParsedK8sRequest{Resource: "widgets", APIGroup: "example.org", Verb: "create"}, "application/json", false},
		{ParsedK8sRequest{Resource: "deployments", APIGroup: "apps", Subresource: "scale", Verb: "patch"}, "application/merge-patch+json", true},
		{ParsedK8sRequest{Resource: "pods", Verb: "update"}, "application/vnd.kubernetes.protobuf", false},
	} {
		msg := checkWorkloadConstraints(g, tc.p, body, tc.ct)
		if (msg == "") != tc.allow {
			t.Fatalf("%+v: %s", tc, msg)
		}
	}
	if msg := checkWorkloadConstraints(store.SpaceGuardrails{}, ParsedK8sRequest{Resource: "widgets"}, nil, ""); msg != "" {
		t.Fatal("legacy Space should be unaffected")
	}
	if msg := checkWorkloadConstraints(g, ParsedK8sRequest{Resource: "pods", Verb: "patch"}, []byte(`{"spec":{"containers":[]}}`), "application/apply-patch+yaml"); msg == "" {
		t.Fatal("incomplete apply must be rejected")
	}
}
