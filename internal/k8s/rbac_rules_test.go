package k8s

import (
	"slices"
	"testing"

	"github.com/kubeberth/kubeberth/internal/store"
)

func TestRBACRulesNeverGrantIngressWrites(t *testing.T) {
	forbiddenVerbs := []string{"create", "update", "patch", "delete", "deletecollection", "*"}

	for _, preset := range []string{"readonly", "deploy", "edit"} {
		perms := store.PermissionsFromPreset(preset)
		rules := rbacRulesForPermissions(perms)

		var sawIngressRead, sawNetPol, sawHPA bool
		for _, rule := range rules {
			hasNetworking := slices.Contains(rule.APIGroups, "networking.k8s.io") || slices.Contains(rule.APIGroups, "*")
			hasExtensions := slices.Contains(rule.APIGroups, "extensions")
			hasAutoscaling := slices.Contains(rule.APIGroups, "autoscaling")
			hasIngresses := slices.Contains(rule.Resources, "ingresses") ||
				slices.Contains(rule.Resources, "ingresses/status") ||
				slices.Contains(rule.Resources, "ingressclasses") ||
				slices.Contains(rule.Resources, "*")

			if hasIngresses && (hasNetworking || hasExtensions || hasAutoscaling) {
				if hasAutoscaling && slices.Contains(rule.Resources, "ingresses") {
					t.Fatalf("preset %s: unexpected cross-product rule granting autoscaling/ingresses: %+v", preset, rule)
				}
				for _, fv := range forbiddenVerbs {
					if slices.Contains(rule.Verbs, fv) {
						t.Fatalf("preset %s: RBAC rule grants forbidden verb %q on ingress resource: %+v", preset, fv, rule)
					}
				}
				if hasNetworking && slices.Contains(rule.Resources, "ingresses") &&
					slices.Contains(rule.Verbs, "get") &&
					slices.Contains(rule.Verbs, "list") &&
					slices.Contains(rule.Verbs, "watch") {
					sawIngressRead = true
				}
			}
			if hasNetworking && slices.Contains(rule.Resources, "networkpolicies") {
				sawNetPol = true
				if perms.AllowWrite && !slices.Contains(rule.Verbs, "create") {
					t.Fatalf("preset %s: expected networkpolicies write verb, got %+v", preset, rule)
				}
			}
			if hasAutoscaling && slices.Contains(rule.Resources, "horizontalpodautoscalers") {
				sawHPA = true
				if perms.AllowWrite && !slices.Contains(rule.Verbs, "create") {
					t.Fatalf("preset %s: expected horizontalpodautoscalers write verb, got %+v", preset, rule)
				}
			}
		}

		if !sawIngressRead {
			t.Fatalf("preset %s: expected read-only get/list/watch on networking.k8s.io/ingresses", preset)
		}
		if !sawNetPol || !sawHPA {
			t.Fatalf("preset %s: missing expected networkpolicies=%v or horizontalpodautoscalers=%v rule", preset, sawNetPol, sawHPA)
		}
	}
}
