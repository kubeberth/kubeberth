package proxy

import (
	"fmt"
	"github.com/kubeberth/kubeberth/internal/store"
)

// Constraints apply to writes through the controlled Kubernetes proxy. They are
// not a cluster-wide admission controller; external controllers remain trusted.
func checkWorkloadConstraints(g store.SpaceGuardrails, p ParsedK8sRequest, body []byte, ct string) string {
	strict := g.RestrictSecrets || g.RestrictServiceAccounts || g.DisableServiceAccountAutomount
	if !strict {
		return ""
	}
	fallback := "KubeBerth workload guardrail: cannot reliably inspect this write. Use a complete native workload manifest with kubectl create or kubectl replace; patches (including server-side apply, which may retain unchecked fields) and custom controllers require administrator review."
	if p.Resource == "serviceaccounts" {
		return "KubeBerth workload guardrail: ServiceAccount mutation requires administrator review while workload reference rules are enabled."
	}
	var path []string
	expectedGroup := ""
	switch p.Resource {
	case "pods":
		path = []string{"spec"}
	case "replicationcontrollers":
		path = []string{"spec", "template", "spec"}
	case "deployments", "statefulsets", "daemonsets", "replicasets":
		expectedGroup = "apps"
		path = []string{"spec", "template", "spec"}
	case "jobs":
		expectedGroup = "batch"
		path = []string{"spec", "template", "spec"}
	case "cronjobs":
		expectedGroup = "batch"
		path = []string{"spec", "jobTemplate", "spec", "template", "spec"}
	default:
		// Only known native resources without a Pod template can bypass inspection.
		switch p.APIGroup + "/" + p.Resource {
		case "/services", "/configmaps", "/secrets", "/persistentvolumeclaims", "/events", "events.k8s.io/events", "networking.k8s.io/ingresses", "networking.k8s.io/networkpolicies", "autoscaling/horizontalpodautoscalers", "policy/poddisruptionbudgets":
			return ""
		}
		return fallback
	}
	if p.APIGroup != expectedGroup {
		return fallback
	}
	if p.Subresource == "scale" && expectedGroup == "apps" {
		return ""
	}
	if p.Subresource != "" {
		return fallback
	}
	if p.Verb == "patch" {
		return fallback
	}
	if !isStructuredContent(ct) {
		return fallback
	}
	obj, ok := decodeStructuredObject(body, ct)
	if !ok {
		return fallback
	}
	spec := obj
	for _, key := range path {
		spec, ok = spec[key].(map[string]any)
		if !ok {
			return fallback
		}
	}
	containers, ok := spec["containers"].([]any)
	if !ok || len(containers) == 0 {
		return fallback
	}
	allowed := func(name string, names []string) bool {
		for _, n := range names {
			if n == name {
				return true
			}
		}
		return false
	}
	account, _ := spec["serviceAccountName"].(string)
	legacyAccount, _ := spec["serviceAccount"].(string)
	if account == "" {
		account = legacyAccount
	}
	if account == "" {
		account = "default"
	}
	if g.RestrictServiceAccounts && (!allowed(account, g.AllowedServiceAccounts) || (legacyAccount != "" && !allowed(legacyAccount, g.AllowedServiceAccounts))) {
		return "KubeBerth workload guardrail: ServiceAccount is outside this Space's allowed names (omitted names use default). Ask an administrator to update the Space rules."
	}
	if g.DisableServiceAccountAutomount {
		v, ok := spec["automountServiceAccountToken"].(bool)
		if !ok || v {
			return "KubeBerth workload guardrail: set spec.automountServiceAccountToken: false in the Pod template. Explicit projected serviceAccountToken volumes are also disabled."
		}
	}
	var walk func(any) string
	walk = func(v any) string {
		switch x := v.(type) {
		case map[string]any:
			for k, val := range x {
				if g.DisableServiceAccountAutomount && k == "serviceAccountToken" && val != nil {
					return "KubeBerth workload guardrail: projected ServiceAccount tokens are disabled in this Space."
				}
				if g.RestrictSecrets {
					if k == "volumes" {
						volumes, ok := val.([]any)
						if !ok {
							return fallback
						}
						for _, volume := range volumes {
							fields, ok := volume.(map[string]any)
							if !ok {
								return fallback
							}
							for source := range fields {
								switch source {
								case "name", "secret", "configMap", "projected", "emptyDir", "downwardAPI", "persistentVolumeClaim", "ephemeral":
								default:
									return "KubeBerth workload guardrail: this volume source cannot be reliably checked for Secret references; use a native Secret volume or ask an administrator."
								}
							}
						}
					}
					key := ""
					switch k {
					case "secretKeyRef", "secretRef", "imagePullSecrets":
						key = "name"
					case "secret":
						key = "secretName"
					}
					if key != "" {
						refs := []any{val}
						if a, ok := val.([]any); ok {
							refs = a
						}
						for _, ref := range refs {
							if m, ok := ref.(map[string]any); ok {
								name, _ := m[key].(string)
								if k == "secret" && name == "" {
									name, _ = m["name"].(string)
								}
								if name == "" || !allowed(name, g.AllowedSecrets) {
									return "KubeBerth workload guardrail: Secret reference is outside this Space's allowed names. Ask an administrator to update the Space rules."
								}
							} else {
								return fallback
							}
						}
					}
					// CSI/in-tree plugin credentials cannot all be interpreted as native Secret references.
					if k == "csi" || k == "flexVolume" {
						return fmt.Sprintf("KubeBerth workload guardrail: %s credentials require administrator review; use a native Secret reference in a complete manifest.", k)
					}
				}
				if msg := walk(val); msg != "" {
					return msg
				}
			}
		case []any:
			for _, val := range x {
				if msg := walk(val); msg != "" {
					return msg
				}
			}
		}
		return ""
	}
	return walk(spec)
}
