package plugincenter

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"strings"
	"testing"
)

func TestParseTGZAndChinaMirrorRewrite(t *testing.T) {
	var buf bytes.Buffer
	gzw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gzw)

	add := func(name, body string) {
		b := []byte(body)
		_ = tw.WriteHeader(&tar.Header{Name: name, Mode: 0644, Size: int64(len(b))})
		_, _ = tw.Write(b)
	}
	add("local-registry/plugin.yaml", `apiVersion: kubeberth.io/v1alpha1
kind: PluginPackage
metadata:
  id: local-registry
  name: local-registry
  displayName: In-Cluster OCI Registry (Zot)
  version: 0.1.0
spec:
  type: registry-provider
  displayTier: infrastructure
  installMode: k8s-manifest
  targetNamespace: kubeberth-system
  images:
    - name: zot
      upstream: ghcr.io/project-zot/zot-linux-amd64:v2.1.2
      fallbackMirror: m.daocloud.io/ghcr.io/project-zot/zot-linux-amd64:v2.1.2
  manifests:
    - path: manifests/install.yaml
`)
	add("local-registry/manifests/install.yaml", `apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: kubeberth-registry-data
spec:
  resources:
    requests:
      storage: 20Gi
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: kubeberth-registry
spec:
  template:
    spec:
      containers:
        - name: zot
          image: ghcr.io/project-zot/zot-linux-amd64:v2.1.2
`)
	_ = tw.Close()
	_ = gzw.Close()

	pkg, err := ParseTGZ(buf.Bytes())
	if err != nil {
		t.Fatalf("ParseTGZ failed: %v", err)
	}
	if pkg.Entry.ID != "local-registry" || pkg.Entry.InstallMode != "k8s-manifest" {
		t.Fatalf("unexpected entry: %+v", pkg.Entry)
	}
	raw := pkg.ManifestFiles["manifests/install.yaml"]
	rewritten := RewriteManifestImages(raw, pkg.Entry.Images, true)
	rewritten = ApplyConfigOverrides(rewritten, map[string]string{"storageSize": "10Gi"})
	if !strings.Contains(rewritten, "m.daocloud.io/ghcr.io/project-zot/zot-linux-amd64:v2.1.2") {
		t.Fatalf("expected China mirror image rewrite, got:\n%s", rewritten)
	}
	if !strings.Contains(rewritten, "storage: 10Gi") {
		t.Fatalf("expected storageSize override to 10Gi, got:\n%s", rewritten)
	}
}
