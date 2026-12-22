package server

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
	"github.com/kubeberth/kubeberth/internal/testutil"
	"k8s.io/client-go/rest"
)

func marketExtensionSample(t *testing.T, version string) []byte {
	t.Helper()
	var out bytes.Buffer
	z := gzip.NewWriter(&out)
	tw := tar.NewWriter(z)
	files := map[string]string{
		"Chart.yaml":  "apiVersion: v2\nname: db-studio\nversion: " + version + "\ndescription: Standalone DB Studio Plugin\n",
		"values.yaml": "image: example.org/db-studio:v1\n",
		"templates/app.yaml": `apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .Release.Name }}
  namespace: {{ .Release.Namespace }}
spec:
  selector:
    matchLabels: {app: db-studio}
  template:
    metadata:
      labels: {app: db-studio}
    spec:
      containers:
      - name: web
        image: {{ .Values.image | quote }}
        ports:
        - {name: http, containerPort: 8080}
---
apiVersion: v1
kind: Service
metadata:
  name: {{ .Release.Name }}
spec:
  selector: {app: db-studio}
  ports:
  - {port: 8080, targetPort: http}
`,
		"kubeberth.yaml": `apiVersion: market.kubeberth.io/v1alpha1
kind: Extension
spec:
  scope: global
  displayName: DB Studio
  pages:
    - slot: space-tab
      title: DB Console
      service: "{{release}}"
      port: 8080
      path: /console
    - slot: sidebar
      title: DB Studio
      service: "{{release}}"
      port: 8080
      path: /
  images:
    - valuesKey: image
      usage: workload
  readiness:
    deployment: "{{release}}"
    httpPath: /healthz
  aiTools:
    openapiPath: /openapi.json
    description: Database inspection API
`,
	}
	for name, body := range files {
		if err := tw.WriteHeader(&tar.Header{Name: "db-studio/" + name, Size: int64(len(body)), Mode: 0644}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func TestMarketSourcesSoloPublishAndUIProxy(t *testing.T) {
	chartBytes := marketExtensionSample(t, "0.1.0")
	sum := sha256.Sum256(chartBytes)
	digest := hex.EncodeToString(sum[:])

	// Mock decentralized third-party Helm repo (e.g. author's GitHub Pages)
	repoSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/index.yaml":
			fmt.Fprintf(w, `apiVersion: v1
entries:
  db-studio:
    - name: db-studio
      version: 0.1.0
      description: Standalone DB Studio Plugin
      urls:
        - db-studio-0.1.0.tgz
      digest: %s
`, digest)
		case "/db-studio-0.1.0.tgz":
			w.Header().Set("Content-Type", "application/gzip")
			_, _ = w.Write(chartBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer repoSrv.Close()

	// Mock K8s API server handling Service HTTP proxy requests
	var lastProxiedPath string
	var lastProxiedHeaders http.Header
	k8sSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lastProxiedPath = r.URL.Path
		lastProxiedHeaders = r.Header.Clone()
		w.Header().Set("Set-Cookie", "evil=1; Path=/")
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte("<h1>DB Studio Plugin UI</h1>"))
	}))
	defer k8sSrv.Close()

	testutil.Stores(t, func(t *testing.T, w, r store.Repository) {
		ctx := t.Context()
		must := func(err error) {
			t.Helper()
			if err != nil {
				t.Fatal(err)
			}
		}
		must(w.CreateTeam(ctx, &store.Team{ID: "t1", Name: "Team One"}))
		must(w.CreateTeam(ctx, &store.Team{ID: "t2", Name: "Team Two"}))
		must(w.CreateCluster(ctx, &store.Cluster{ID: "c1", Name: "dev-cluster", Env: "dev"}))
		must(w.CreateSpace(ctx, &store.Space{ID: "s1", Name: "alpha", TeamID: "t1", ClusterID: "c1", Namespace: "alpha-ns"}))

		k8sMgr := k8s.NewManager()
		must(k8sMgr.RegisterRestConfig("c1", &rest.Config{Host: k8sSrv.URL}))

		admin := &ext.Identity{UserID: "admin", Username: "admin", Role: "admin"}
		otherLead := &ext.Identity{UserID: "bob", Username: "bob", Role: "lead", TeamID: "t2"}
		auth := &marketAuth{actor: admin}
		srv := New(Config{}, w, k8sMgr, ext.NewRegistry(auth))
		h := srv.Handler()

		do := func(method, urlPath, body string, want int) *httptest.ResponseRecorder {
			t.Helper()
			req := httptest.NewRequest(method, urlPath, strings.NewReader(body))
			if body != "" {
				req.Header.Set("Content-Type", "application/json")
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != want {
				t.Fatalf("%s %s: HTTP %d want %d (%s)", method, urlPath, rec.Code, want, rec.Body.String())
			}
			return rec
		}

		// 1. Enable solo-developer self-publish mode.
		do("PUT", "/api/v1/market/settings", `{"allowSelfPublish":true}`, 200)

		// 2. Add a decentralized third-party Helm repo source.
		rec := do("POST", "/api/v1/market/sources", fmt.Sprintf(`{"name":"Alice Repo","url":%q,"trust":"community"}`, repoSrv.URL), 201)
		var addedSource struct {
			ID string `json:"id"`
		}
		must(json.Unmarshal(rec.Body.Bytes(), &addedSource))

		// 3. Query catalog filtered to the new source.
		catRec := do("GET", "/api/v1/market/sources/catalog?sourceId="+addedSource.ID, "", 200)
		if !strings.Contains(catRec.Body.String(), `"name":"db-studio"`) {
			t.Fatalf("expected db-studio in remote catalog, got %s", catRec.Body.String())
		}

		// 4. Import directly with autoPublish=true (solo dev 1-click publish!) and verify Resources populated.
		impRec := do("POST", "/api/v1/market/sources/"+addedSource.ID+"/import",
			`{"name":"db-studio","version":"0.1.0","teamId":"t1","visibility":"team","autoPublish":true}`, 201)
		var imported marketItem
		must(json.Unmarshal(impRec.Body.Bytes(), &imported))
		if imported.Status != "published" {
			t.Fatalf("expected auto-published status, got %s", imported.Status)
		}
		if len(imported.Resources) != 2 {
			t.Fatalf("expected 2 rendered resources (Deployment + Service), got %v", imported.Resources)
		}

		// 5. Persist an installed extension record and verify Store CRUD + SQLite survival.
		now := time.Now().UTC()
		inst := &store.MarketInstall{
			ID:               "inst-db-studio",
			VersionID:        imported.ID,
			ChartName:        "db-studio",
			ChartVersion:     "0.1.0",
			DisplayName:      "DB Studio",
			SHA256:           imported.SHA256,
			ClusterID:        "c1",
			SpaceID:          "s1",
			TeamID:           "t1",
			Namespace:        "alpha-ns",
			ReleaseName:      "my-db",
			Status:           "installed",
			Extension:        imported.Extension,
			ExtensionEnabled: false,
			Pages: []store.MarketPageBinding{
				{Slot: "space-tab", Title: "DB Console", Service: "my-db", Port: 8080, Path: "/console"},
				{Slot: "sidebar", Title: "DB Studio", Service: "my-db", Port: 8080, Path: "/"},
			},
			InstalledBy: "admin",
			CreatedAt:   now,
			UpdatedAt:   now,
		}
		must(w.CreateMarketInstall(ctx, inst))
		loaded, err := r.GetMarketInstall(ctx, inst.ID)
		must(err)
		if loaded.ReleaseName != "my-db" || len(loaded.Pages) != 2 {
			t.Fatalf("unexpected persisted install: %+v", loaded)
		}

		// 6. While extensionEnabled == false, UI proxy MUST return 403.
		do("GET", "/api/v1/market/installs/"+inst.ID+"/ui/0/", "", 403)

		// 7. Enable extension UI and verify reverse proxy routes cleanly to K8s Service proxy.
		do("PUT", "/api/v1/market/installs/"+inst.ID, `{"extensionEnabled":true}`, 200)

		// Issue single-instance UI token and test opaque-origin sandboxed access!
		tokRec := do("POST", "/api/v1/market/installs/"+inst.ID+"/ui-token", `{"pageIdx":0}`, 200)
		var tokResp struct {
			Token string `json:"token"`
			URL   string `json:"url"`
		}
		must(json.Unmarshal(tokRec.Body.Bytes(), &tokResp))

		// Test proxy with Cookie/Authorization present: they MUST be stripped upstream,
		// Set-Cookie from upstream MUST be stripped, and context headers MUST be injected!
		req := httptest.NewRequest("GET", "/api/v1/market/installs/"+inst.ID+"/ui/0/tables?kb_ui_token="+tokResp.Token+"&limit=10", nil)
		req.Header.Set("Cookie", "kb_session=super-secret-session")
		req.Header.Set("Authorization", "Bearer super-secret-token")
		req.Header.Set("Origin", "null")
		recUI := httptest.NewRecorder()
		h.ServeHTTP(recUI, req)
		if recUI.Code != 200 || !strings.Contains(recUI.Body.String(), "DB Studio Plugin UI") {
			t.Fatalf("unexpected UI proxy response: %d %s", recUI.Code, recUI.Body.String())
		}
		wantK8sPath := "/api/v1/namespaces/alpha-ns/services/http:my-db:8080/proxy/console/tables"
		if lastProxiedPath != wantK8sPath {
			t.Fatalf("upstream K8s proxy path = %q, want %q", lastProxiedPath, wantK8sPath)
		}
		if lastProxiedHeaders.Get("Cookie") != "" || lastProxiedHeaders.Get("Authorization") != "" {
			t.Fatalf("credentials leaked to plugin pod: cookie=%q auth=%q", lastProxiedHeaders.Get("Cookie"), lastProxiedHeaders.Get("Authorization"))
		}
		if lastProxiedHeaders.Get("X-KubeBerth-User") != "admin" || lastProxiedHeaders.Get("X-KubeBerth-Space-ID") != "s1" || lastProxiedHeaders.Get("X-KubeBerth-Namespace") != "alpha-ns" {
			t.Fatalf("missing trusted context headers: %+v", lastProxiedHeaders)
		}
		if recUI.Header().Get("Set-Cookie") != "" {
			t.Fatalf("plugin Set-Cookie was not stripped: %q", recUI.Header().Get("Set-Cookie"))
		}
		if recUI.Header().Get("Access-Control-Allow-Origin") != "null" {
			t.Fatalf("expected opaque-origin CORS header for sandboxed iframe")
		}

		// 8. Token scoped to page 0 MUST NOT authenticate page 1 when session auth is absent.
		auth.actor = nil
		srvNoAuth := New(Config{}, w, k8sMgr, ext.NewRegistry(nil))
		reqWrongPage := httptest.NewRequest("GET", "/api/v1/market/installs/"+inst.ID+"/ui/1/?kb_ui_token="+tokResp.Token, nil)
		recWrong := httptest.NewRecorder()
		srvNoAuth.Handler().ServeHTTP(recWrong, reqWrongPage)
		if recWrong.Code != 401 {
			t.Fatalf("expected 401 for token reused on wrong pageIdx, got %d", recWrong.Code)
		}

		// 9. Cross-team user MUST NOT see or access another team's installed extension.
		auth.actor = otherLead
		if strings.Contains(do("GET", "/api/v1/market/installs", "", 200).Body.String(), inst.ID) {
			t.Fatal("other team saw private space install")
		}
		do("GET", "/api/v1/market/installs/"+inst.ID+"/ui/0/", "", 404)

		// 10. Verify 1-step direct install-upload rejects invalid archive safely before touching cluster.
		do("POST", "/api/v1/market/sources/"+addedSource.ID+"/install", `{"name":"db-studio","version":"0.1.0","spaceId":"missing","releaseName":"one-click"}`, 404)
		do("POST", "/api/v1/market/sources/"+addedSource.ID+"/install", `{"name":"db-studio","version":"0.1.0","spaceId":"s1","releaseName":"INVALID!"}`, 400)

		// 11. Delete install record cleanly.
		auth.actor = admin
		do("DELETE", "/api/v1/market/installs/"+inst.ID+"?recordOnly=true", "", 200)
		do("GET", "/api/v1/market/installs/"+inst.ID+"/ui/0/", "", 404)
	})
}
