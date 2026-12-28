package helm

import (
	"strings"
	"testing"
)

func TestHelmRejectsIngressAndAllowsNetworkPolicyAndHTTPRoute(t *testing.T) {
	// 1. Rendered manifest scanner catches Ingress and IngressClass, ignores NetworkPolicy and HTTPRoute.
	ingManifest := `apiVersion: v1
kind: ConfigMap
metadata:
  name: cfg
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: web
`
	if got := findProhibitedIngressKindInManifest(ingManifest); got != "Ingress" {
		t.Fatalf("expected Ingress detected, got %q", got)
	}
	icManifest := `apiVersion: networking.k8s.io/v1
kind: IngressClass
metadata:
  name: nginx
`
	if got := findProhibitedIngressKindInManifest(icManifest); got != "IngressClass" {
		t.Fatalf("expected IngressClass detected, got %q", got)
	}
	allowedManifest := `apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-web
spec:
  policyTypes:
  - Ingress
  ingress:
  - from: []
---
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: web-rt
`
	if got := findProhibitedIngressKindInManifest(allowedManifest); got != "" {
		t.Fatalf("expected NetworkPolicy and HTTPRoute allowed, got %q", got)
	}

	// 2. Market chart inspector rejects Ingress/IngressClass with clear Gateway API guidance.
	for _, doc := range []string{ingManifest, icManifest} {
		sum := &marketSummary{namespace: "demo", images: map[string]bool{}, resources: map[string]bool{}}
		err := sum.inspectFile(doc)
		if err == nil || !strings.Contains(err.Error(), "HTTPRoute") {
			t.Fatalf("market inspectFile: expected Ingress rejection guiding to HTTPRoute, got %v", err)
		}
	}
	sum := &marketSummary{namespace: "demo", images: map[string]bool{}, resources: map[string]bool{}}
	if err := sum.inspectFile(allowedManifest); err != nil {
		t.Fatalf("market inspectFile(NetworkPolicy+HTTPRoute): unexpected error: %v", err)
	}
}
