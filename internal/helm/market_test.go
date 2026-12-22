package helm

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func init() {
	if RunMarketWorker() {
		os.Exit(0)
	}
}

func TestMarketWorker(t *testing.T) {
	files := marketFixture()
	data := marketTGZ(t, files...)
	s, err := InspectMarketChartIsolated(t.Context(), data, "isolated", "alpha")
	if err != nil || s.Name != "lantern" || s.Resources[0] != "ConfigMap/isolated" || len(s.Extension) == 0 {
		t.Fatalf("unexpected preview %v %v", s, err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := InspectMarketChartIsolated(ctx, data, "", ""); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected cancellation, got %v", err)
	}
	files[1].body = "{{ fail .Values.heading }}"
	if _, err := InspectMarketChartIsolated(t.Context(), marketTGZ(t, files...), "", ""); err == nil || strings.Contains(err.Error(), "not-for-disclosure") {
		t.Fatalf("expected sanitized failure, got %v", err)
	}
}

type marketFile struct {
	path, body string
}

func marketTGZ(t *testing.T, files ...marketFile) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for _, f := range files {
		h := &tar.Header{Name: f.path, Size: int64(len(f.body)), Mode: 0644}
		if f.body == "symlink" {
			h.Typeflag = tar.TypeSymlink
			h.Size = 0
			h.Linkname = "target"
		}
		if err := tw.WriteHeader(h); err != nil {
			t.Fatal(err)
		}
		if h.Size > 0 {
			if _, err := tw.Write([]byte(f.body)); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

const marketMetadata = "apiVersion: v2\nname: lantern\nversion: 0.2.0\ndescription: Third-party app\n"
const marketWorkload = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .Release.Name }}
  namespace: {{ .Release.Namespace }}
spec:
  selector:
    matchLabels: {app: lantern}
  template:
    metadata:
      labels: {app: lantern}
    spec:
      containers:
      - name: page
        image: {{ .Values.image | quote }}
        ports:
        - {name: http, containerPort: 8080}
---
apiVersion: v1
kind: Service
metadata:
  name: {{ .Release.Name }}
spec:
  selector: {app: lantern}
  ports:
  - {port: 8080, targetPort: http}
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ .Release.Name }}
data:
  index: {{ tpl (.Files.Get "index.html") . | quote }}
`
const marketExtensionYAML = `apiVersion: market.kubeberth.io/v1alpha1
kind: Extension
spec:
  scope: space
  displayName: Lantern
  pages:
    - slot: space-tab
      title: Home
      service: "{{release}}"
      port: 8080
      path: /
  images:
    - valuesKey: image
      usage: workload
  readiness:
    deployment: "{{release}}"
    httpPath: /ready
`

func marketFixture() []marketFile {
	return []marketFile{
		{"lantern/Chart.yaml", marketMetadata},
		{"lantern/templates/page.yaml", marketWorkload},
		{"lantern/values.yaml", "image: docker.io/example/lantern:1.0\nheading: not-for-disclosure\n"},
		{"lantern/index.html", "{{ .Values.heading | html }}"},
		{"lantern/values.schema.json", `{"$schema":"http://json-schema.org/draft-07/schema#","type":"object","properties":{"image":{"$ref":"#/definitions/image"}},"definitions":{"image":{"type":"string"}}}`},
		{"lantern/kubeberth.yaml", marketExtensionYAML},
	}
}

func TestInspectMarketChartVersions(t *testing.T) {
	for _, extension := range []bool{false, true} {
		files := marketFixture()
		wantVersion := "0.2.0"
		if !extension {
			files = files[:len(files)-1]
			wantVersion = "0.1.0"
			files[0].body = strings.Replace(files[0].body, "0.2.0", wantVersion, 1)
		}
		got, err := InspectMarketChart(marketTGZ(t, files...), "preview-two", "alpha")
		if err != nil {
			t.Fatal(err)
		}
		if got.Name != "lantern" || got.Version != wantVersion || got.Description != "Third-party app" || !reflect.DeepEqual(got.Resources, []string{"ConfigMap/preview-two", "Deployment/preview-two", "Service/preview-two"}) || !reflect.DeepEqual(got.Images, []string{"docker.io/example/lantern:1.0"}) {
			t.Fatalf("wrong summary: %#v", got)
		}
		if extension != (got.Extension != nil) || extension && (!json.Valid(got.Extension) || !bytes.Contains(got.Extension, []byte("{{release}}"))) {
			t.Fatal("expected normalized extension only on second version")
		}
		j, _ := json.Marshal(got)
		if bytes.Contains(j, []byte("not-for-disclosure")) || bytes.Contains(j, []byte("index.html")) {
			t.Fatal("private chart data exposed")
		}
	}
}

func TestMarketChartValidation(t *testing.T) {
	for _, tc := range []struct {
		label    string
		file     int
		old, new string
	}{
		{"unsupported api", 0, "v2", "v9"},
		{"missing apiVersion", 0, "apiVersion: v2", ""},
		{"duplicate metadata key", 0, "name: lantern", "name: lantern\nname: other"},
		{"duplicate deployment", 1, "kind: ConfigMap", "kind: Deployment"},
		{"wrong protocol", 1, "targetPort: http", "targetPort: http, protocol: UDP"},
		{"invalid workload image", 2, "docker.io/example/lantern:1.0", "not an image"},
		{"bad name", 0, "lantern", "Not.Allowed"},
		{"short version", 0, "0.2.0", "0.2"},
		{"missing dependency", 0, "version: 0.2.0", "version: 0.2.0\ndependencies: [{name: missing, version: 1.0.0}]"},
		{"unknown key", 5, "scope: space", "scope: space\n  privileged: true"},
		{"unknown extension", 5, "v1alpha1", "v2"},
		{"unsupported scope", 5, "scope: space", "scope: cluster"},
		{"multiple extensions", 5, "httpPath: /ready", "httpPath: /ready\n---\nkind: Second"},
		{"different slot", 5, "space-tab", "cluster-tab"},
		{"different port", 5, "8080", "8081"},
		{"wrong service", 5, `service: "{{release}}"`, "service: missing"},
		{"wrong deployment", 5, `deployment: "{{release}}"`, "deployment: missing"},
		{"absolute URL", 5, "path: /", "path: https://example.invalid/"},
		{"unsafe path", 5, "httpPath: /ready", "httpPath: /../health"},
		{"bad image reference", 5, "valuesKey: image", "valuesKey: heading"},
		{"non-workload", 5, "usage: workload", "usage: build"},
		{"selector mismatch", 1, "selector: {app: lantern}", "selector: {app: other}"},
		{"invalid named port", 1, "targetPort: http", "targetPort: missing"},
		{"cross namespace", 1, "{{ .Release.Namespace }}", "other"},
		{"cluster kind", 1, "kind: ConfigMap", "kind: ClusterRole"},
		{"malformed resource", 1, "kind: ConfigMap", "kind: ["},
		{"failed template", 1, "kind: ConfigMap", "{{ fail .Values.heading }}"},
		{"external schema", 4, "#/definitions/image", "https://example.invalid/schema.json"},
		{"file schema", 4, "#/definitions/image", "file:///invalid/schema.json"},
		{"schema mismatch", 4, `"type":"string"`, `"type":"integer"`},
	} {
		t.Run(tc.label, func(t *testing.T) {
			files := marketFixture()
			files[tc.file].body = strings.Replace(files[tc.file].body, tc.old, tc.new, 1)
			got, err := InspectMarketChart(marketTGZ(t, files...), "", "")
			if err == nil || got != nil || strings.Contains(err.Error(), "not-for-disclosure") {
				t.Fatalf("expected safe rejection, got %v %v", got, err)
			}
		})
	}
}

func TestMarketArchiveBoundaries(t *testing.T) {
	files := marketFixture()
	good := marketTGZ(t, files...)
	badCRC := bytes.Clone(good)
	badCRC[len(badCRC)-8] ^= 1
	for _, data := range [][]byte{nil, []byte("not gzip"), good[:len(good)-2], badCRC, append(bytes.Clone(good), good...), make([]byte, MaxMarketChartBytes+1)} {
		if _, err := InspectMarketChart(data, "", ""); err == nil {
			t.Fatal("invalid archive accepted")
		}
	}
	for _, extra := range []marketFile{
		{"lantern/Chart.yaml", marketMetadata}, {"lantern/../x", ""}, {"lantern/templates//app", ""},
		{"/lantern/bad", ""}, {"lantern/C:/bad", ""}, {`lantern/dir\bad`, ""},
		{"other/root", ""}, {"lantern/link", "symlink"}, {"lantern/plugin.yaml", "kind: PluginPackage"},
		{"lantern/charts/sub.tgz", string(marketTGZ(t, marketFile{"sub/Chart.yaml", marketMetadata}, marketFile{"sub/../x", ""}))},
		{"lantern/crds/item.yaml", "apiVersion: apiextensions.k8s.io/v1\nkind: CustomResourceDefinition\nmetadata: {name: items.example.com}"},
		{"lantern/large", strings.Repeat("a", maxMarketMember+1)},
	} {
		if _, err := InspectMarketChart(marketTGZ(t, append(files, extra)...), "", ""); err == nil {
			t.Fatalf("accepted invalid member %q", extra.path)
		}
	}
	for i := 0; i < maxMarketMembers; i++ {
		files = append(files, marketFile{fmt.Sprintf("lantern/extra-%d", i), ""})
	}
	if _, err := InspectMarketChart(marketTGZ(t, files...), "", ""); err == nil {
		t.Fatal("member limit ignored")
	}
	budget := marketBudget{bytes: 1024, members: maxMarketMembers}
	if _, err := budget.unpack(good, 0); err == nil {
		t.Fatal("uncompressed size limit ignored")
	}
}

func TestMarketBundledDependencyAndHookSummary(t *testing.T) {
	files := marketFixture()
	files[0].body += "dependencies: [{name: helper, version: 1.0.0}]\n"
	nested := marketTGZ(t, marketFile{"helper/Chart.yaml", "apiVersion: v2\nname: helper\nversion: 1.0.0\n"},
		marketFile{"helper/templates/preflight.yaml", `apiVersion: v1
kind: Pod
metadata:
  name: inspect-hook
  annotations: {helm.sh/hook: pre-install}
spec:
  initContainers: [{name: setup, image: example/setup:v1}]
  containers: [{name: test, image: example/test:v1}]
---
apiVersion: v1
kind: Secret
metadata: {name: test-secret}
stringData: {image: not-for-disclosure}
`})
	files = append(files, marketFile{"lantern/charts/helper-1.0.0.tgz", string(nested)})
	s, err := InspectMarketChart(marketTGZ(t, files...), "", "")
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(s.Images, []string{"docker.io/example/lantern:1.0", "example/setup:v1", "example/test:v1"}) || len(s.Resources) != 5 {
		t.Fatalf("wrong dependency summary: %+v", s)
	}
}

func TestHelloExtensionExampleChart(t *testing.T) {
	root := filepath.Join("..", "..", "examples", "plugins", "hello-extension")
	var files []marketFile
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		rel, err := filepath.Rel(root, p)
		if err != nil {
			return err
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		files = append(files, marketFile{path: "hello-extension/" + filepath.ToSlash(rel), body: string(raw)})
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	res, err := InspectMarketChartIsolated(t.Context(), marketTGZ(t, files...), "demo-hello", "dev-ns")
	if err != nil {
		t.Fatalf("hello-extension starter chart failed validation: %v", err)
	}
	if res.Name != "hello-extension" || res.Version != "0.1.0" {
		t.Fatalf("unexpected chart identity: %+v", res)
	}
	pages, displayName, err := ResolveMarketExtensionPages(res.Extension, "demo-hello")
	if err != nil {
		t.Fatal(err)
	}
	if displayName != "Hello Extension" || len(pages) != 2 {
		t.Fatalf("unexpected extension pages: name=%q pages=%+v", displayName, pages)
	}
	if pages[0].Slot != "space-tab" || pages[0].Service != "demo-hello" || pages[1].Slot != "sidebar" || pages[1].Service != "demo-hello" {
		t.Fatalf("unexpected resolved page bindings: %+v", pages)
	}
}
