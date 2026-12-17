package k8s

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"io"
	"strings"
	"testing"

	"github.com/kubeberth/kubeberth/internal/store"
)

func TestApplyReleaseOverlayAndHelmExport(t *testing.T) {
	sampleYAML := `apiVersion: apps/v1
kind: Deployment
metadata:
  name: order-web
  namespace: dev-order
spec:
  replicas: 1
  selector:
    matchLabels:
      app: order-web
  template:
    metadata:
      labels:
        app: order-web
    spec:
      containers:
        - name: web
          image: nginx:1.29-alpine
          env:
            - name: OPENAI_KEY
              valueFrom:
                secretKeyRef:
                  name: dev-llm-keys
                  key: api_key
          envFrom:
            - secretRef:
                name: dev-llm-keys
      volumes:
        - name: certs
          secret:
            secretName: dev-llm-keys
---
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: kb-rt-order
  namespace: dev-order
spec:
  hostnames:
    - order-dev.14.103.236.225.nip.io
  rules:
    - backendRefs:
        - name: order-web
          port: 80`

	overlay := store.EnvOverlay{
		Replicas:       3,
		CPULimit:       "500m",
		MemoryLimit:    "512Mi",
		GatewayHost:    "order-prod.example.com",
		RegistryPrefix: "registry.internal.io/prod",
		VaultSecretMap: map[string]string{
			"dev-llm-keys": "prod-llm-keys",
		},
	}

	rendered, err := ApplyReleaseOverlay(sampleYAML, overlay, "prod-order")
	if err != nil {
		t.Fatalf("ApplyReleaseOverlay failed: %v", err)
	}
	if strings.Contains(rendered, "dev-llm-keys") {
		t.Fatalf("expected dev-llm-keys to be completely remapped to prod-llm-keys, got:\n%s", rendered)
	}
	if !strings.Contains(rendered, "prod-llm-keys") {
		t.Fatalf("expected prod-llm-keys in rendered YAML")
	}
	if !strings.Contains(rendered, "replicas: 3") {
		t.Fatalf("expected replicas: 3 in rendered YAML:\n%s", rendered)
	}
	if !strings.Contains(rendered, "registry.internal.io/prod/nginx:1.29-alpine") {
		t.Fatalf("expected rewritten image registry prefix:\n%s", rendered)
	}
	if !strings.Contains(rendered, "order-prod.example.com") {
		t.Fatalf("expected GatewayHost override in HTTPRoute:\n%s", rendered)
	}
	if !strings.Contains(rendered, "namespace: prod-order") {
		t.Fatalf("expected target namespace prod-order:\n%s", rendered)
	}

	tgz, err := ExportReleaseAsHelmChart("Order App", "v1.2.3", "Production chart", rendered, []string{"registry.internal.io/prod/nginx:1.29-alpine"})
	if err != nil {
		t.Fatalf("ExportReleaseAsHelmChart failed: %v", err)
	}

	gzr, err := gzip.NewReader(bytes.NewReader(tgz))
	if err != nil {
		t.Fatalf("invalid gzip archive: %v", err)
	}
	defer gzr.Close()
	tr := tar.NewReader(gzr)
	files := map[string]string{}
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatalf("tar read error: %v", err)
		}
		b, _ := io.ReadAll(tr)
		files[hdr.Name] = string(b)
	}

	if _, ok := files["order-app/Chart.yaml"]; !ok {
		t.Fatalf("missing Chart.yaml, got files: %v", files)
	}
	if _, ok := files["order-app/values.yaml"]; !ok {
		t.Fatalf("missing values.yaml")
	}
	if _, ok := files["order-app/templates/NOTES.txt"]; !ok {
		t.Fatalf("missing templates/NOTES.txt")
	}
	foundDeploy := false
	for name, content := range files {
		if strings.Contains(name, "deployment-order-web.yaml") {
			foundDeploy = true
			if strings.Contains(content, "namespace: prod-order") {
				t.Fatalf("Helm template must strip hardcoded namespace so helm install -n works cleanly:\n%s", content)
			}
		}
	}
	if !foundDeploy {
		t.Fatalf("missing deployment template file in Helm archive")
	}
}
