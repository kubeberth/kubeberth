package plugincenter

import (
	"strings"
	"testing"
)

func TestRegistryClientPort(t *testing.T) {
	const manifest = "kind: Deployment\nspec:\n  port: 5000\n---\nkind: Service\nmetadata:\n  name: kubeberth-registry\nspec:\n  ports:\n  - name: http\n    port: 5000\n    targetPort: 5000"
	out, port, err := ConfigureRegistryPort(manifest, " 5500 ")
	if err != nil || port != "5500" || !strings.Contains(out, "port: 5500") || !strings.Contains(out, "targetPort: 5000") || strings.Count(out, "port: 5000") != 1 {
		t.Fatalf("unexpected service override %v %q", err, out)
	}
	for _, v := range []string{"0", "65536", "abc", "5500\nother: true"} {
		if _, _, err := ConfigureRegistryPort(manifest, v); err == nil {
			t.Fatalf("accepted invalid port")
		}
	}
	if _, port, err := ConfigureRegistryPort(manifest, ""); err != nil || port != "5000" {
		t.Fatalf("default port changed")
	}
	if _, _, err := ConfigureRegistryPort("kind: Deployment", "5500"); err == nil {
		t.Fatal("cannot register absent Service")
	}
}
