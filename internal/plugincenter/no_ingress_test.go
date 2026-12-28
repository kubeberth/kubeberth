package plugincenter

import (
	"context"
	"strings"
	"testing"
)

func TestApplyYAMLManifestsRejectsIngressBeforeClusterAccess(t *testing.T) {
	for _, tc := range []struct {
		name string
		yaml string
	}{
		{
			name: "Ingress",
			yaml: "apiVersion: networking.k8s.io/v1\nkind: Ingress\nmetadata:\n  name: web\n",
		},
		{
			name: "IngressClass",
			yaml: "apiVersion: networking.k8s.io/v1\nkind: IngressClass\nmetadata:\n  name: nginx\n",
		},
	} {
		// nil discovery & dynamic clients prove rejection happens before ANY cluster call.
		_, err := applyYAMLManifestsWithClients(context.Background(), nil, nil, tc.yaml, "demo")
		if err == nil || !strings.Contains(err.Error(), "HTTPRoute") {
			t.Fatalf("%s: expected rejection guiding to HTTPRoute before cluster access, got %v", tc.name, err)
		}
	}
}
