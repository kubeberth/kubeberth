package k8s

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"io"
	"strings"
	"testing"

	"github.com/kubeberth/kubeberth/internal/store"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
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
    - order-dev.203.0.113.10.nip.io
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

func TestReleaseDigestPinningPVCAndRouteFiltering(t *testing.T) {
	// 1. Digest pinning
	ps := &corev1.PodSpec{
		Containers: []corev1.Container{
			{Name: "web", Image: "nginx:1.27-alpine"},
		},
	}
	pinPodSpecImageDigests(ps, map[string]string{
		"nginx:1.27-alpine": "nginx@sha256:abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890",
	})
	if !strings.Contains(ps.Containers[0].Image, "@sha256:abcdef1234567890") {
		t.Fatalf("expected pinned sha256 image, got %s", ps.Containers[0].Image)
	}

	// 2. Temporary Yellow preview route filtering
	yellowRt := &unstructured.Unstructured{
		Object: map[string]any{
			"metadata": map[string]any{
				"name":   "kb-rt-preview",
				"labels": map[string]any{"kubeberth.io/risk-tier": "yellow"},
			},
		},
	}
	greenRt := &unstructured.Unstructured{
		Object: map[string]any{
			"metadata": map[string]any{
				"name":   "kb-rt-prod",
				"labels": map[string]any{"kubeberth.io/risk-tier": "green"},
			},
		},
	}
	if !isTemporaryPreviewRoute(yellowRt) {
		t.Fatalf("expected yellow-tier route to be filtered as temporary")
	}
	if isTemporaryPreviewRoute(greenRt) {
		t.Fatalf("expected green-tier route to be preserved in release")
	}

	// 3. Clean PVC for release strips volumeName and bind annotations
	pvc := &corev1.PersistentVolumeClaim{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "crm-data",
			Namespace: "crm-dev",
			Annotations: map[string]string{
				"pv.kubernetes.io/bind-completed": "yes",
				"custom/keep":                     "true",
			},
		},
		Spec: corev1.PersistentVolumeClaimSpec{VolumeName: "pvc-12345"},
	}
	cleaned := cleanPVCForRelease(pvc)
	if cleaned.Spec.VolumeName != "" {
		t.Fatalf("expected stripped volumeName, got %q", cleaned.Spec.VolumeName)
	}
	if _, leaked := cleaned.Annotations["pv.kubernetes.io/bind-completed"]; leaked {
		t.Fatalf("expected bind annotation stripped, got %v", cleaned.Annotations)
	}

	// 4. ResolveClusterPublicHost extracts IP from nip.io and falls back to publicURL
	cNip := &store.Cluster{PoolConfig: store.ClusterPoolConfig{BaseDomain: "203.0.113.10.nip.io"}}
	if got := ResolveClusterPublicHost(cNip, ""); got != "203.0.113.10" {
		t.Fatalf("expected 203.0.113.10 from nip.io, got %q", got)
	}
	cEmpty := &store.Cluster{APIServerURL: "https://127.0.0.1:6443"}
	if got := ResolveClusterPublicHost(cEmpty, "http://203.0.113.20:8080"); got != "203.0.113.20" {
		t.Fatalf("expected 203.0.113.20 from fallbackPublicURL, got %q", got)
	}
}

func TestDiffReleaseYAMLRetainsExistingPVC(t *testing.T) {
	liveYAML := `apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: order-data
  namespace: kb-order-prod
spec:
  accessModes: ["ReadWriteOnce"]
  storageClassName: local-path
  resources:
    requests:
      storage: 20Gi
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: order-web
  namespace: kb-order-prod
spec:
  replicas: 1`

	renderedYAML := `apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: order-data
  namespace: kb-order-prod
spec:
  accessModes: ["ReadWriteOnce"]
  resources:
    requests:
      storage: 10Gi
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: order-new-pvc
  namespace: kb-order-prod
spec:
  accessModes: ["ReadWriteOnce"]
  resources:
    requests:
      storage: 5Gi
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: order-web
  namespace: kb-order-prod
spec:
  replicas: 2`

	diffs := diffReleaseYAML("kb-order-prod", liveYAML, renderedYAML)
	byKey := map[string]ReleaseDiffItem{}
	for _, d := range diffs {
		byKey[d.Resource] = d
	}
	if byKey["PersistentVolumeClaim/order-data"].Action != "retain" {
		t.Fatalf("expected existing PVC to be marked retain, got %+v", byKey["PersistentVolumeClaim/order-data"])
	}
	if byKey["PersistentVolumeClaim/order-new-pvc"].Action != "create" {
		t.Fatalf("expected missing PVC to be marked create, got %+v", byKey["PersistentVolumeClaim/order-new-pvc"])
	}
	if byKey["Deployment/order-web"].Action != "update" {
		t.Fatalf("expected modified Deployment to be marked update, got %+v", byKey["Deployment/order-web"])
	}
}
