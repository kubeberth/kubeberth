package server

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/helm"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/plugincenter"
	"github.com/kubeberth/kubeberth/internal/store"
	"github.com/kubeberth/kubeberth/internal/testutil"
)

// Serve isolated previews in the test executable, just as the CLI does.
func init() {
	if helm.RunMarketWorker() {
		os.Exit(0)
	}
}

type marketAuth struct {
	ext.AuthProvider
	actor *ext.Identity
}

func (a *marketAuth) AuthenticateRequest(context.Context, *http.Request) (*ext.Identity, error) {
	return a.actor, nil
}

func marketSample(t *testing.T, version string) []byte {
	t.Helper()
	var out bytes.Buffer
	z := gzip.NewWriter(&out)
	tw := tar.NewWriter(z)
	files := map[string]string{
		"Chart.yaml":         "apiVersion: v2\nname: workshop\nversion: " + version + "\n",
		"templates/pod.yaml": "apiVersion: v1\nkind: Pod\nmetadata: {name: '{{ .Release.Name }}', namespace: '{{ .Release.Namespace }}'}\nspec:\n  containers:\n    - name: demo\n      image: example.org/workshop:v1\n",
	}
	for name, body := range files {
		if err := tw.WriteHeader(&tar.Header{Name: "workshop/" + name, Size: int64(len(body)), Mode: 0644}); err != nil {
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

func TestMarketLifecycle(t *testing.T) {
	testutil.Stores(t, func(t *testing.T, w, r store.Repository) {
		ctx := t.Context()
		must := func(err error) {
			t.Helper()
			if err != nil {
				t.Fatal(err)
			}
		}
		for _, team := range []string{"a", "b"} {
			must(w.CreateTeam(ctx, &store.Team{ID: team, Name: team}))
		}
		must(w.CreateCluster(ctx, &store.Cluster{ID: "dev", Name: "dev", Env: "dev"}))
		for _, sp := range []*store.Space{
			{ID: "one", TeamID: "a", Namespace: "orders", ClusterID: "dev"},
			{ID: "two", TeamID: "b", Namespace: "inventory", ClusterID: "dev"},
			{ID: "prod", TeamID: "a", Namespace: "production", ClusterID: "dev", Environment: "prod"},
			{ID: "locked", TeamID: "a", Namespace: "locked", ClusterID: "dev", Frozen: true},
			{ID: "asleep", TeamID: "a", Namespace: "asleep", ClusterID: "dev", Sleeping: true},
		} {
			sp.Name = sp.ID
			must(w.CreateSpace(ctx, sp))
		}
		admin := &ext.Identity{UserID: "admin", Username: "admin", Role: "admin"}
		lead := &ext.Identity{UserID: "author", Username: "author", Role: "lead", TeamID: "a"}
		other := &ext.Identity{UserID: "other", Username: "other", Role: "lead", TeamID: "b"}
		auth := &marketAuth{actor: lead}
		h := New(Config{}, w, k8s.NewManager(), ext.NewRegistry(auth)).Handler()
		call := func(method, path, content string, body []byte, want int) []byte {
			t.Helper()
			req := httptest.NewRequest(method, "/api/v1/"+path, bytes.NewReader(body))
			req.Header.Set("Content-Type", content)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != want {
				t.Fatalf("%s %s as %s: HTTP %d want %d (%s)", method, path, auth.actor.Username, rec.Code, want, rec.Body.String())
			}
			return rec.Body.Bytes()
		}
		post := func(path, body string, status int) []byte {
			t.Helper()
			return call("POST", "market/"+path, "application/json", []byte(body), status)
		}
		get := func(path string, status int) []byte { t.Helper(); return call("GET", path, "", nil, status) }
		upload := func(archive []byte, team, visibility string, status int) marketItem {
			t.Helper()
			var body bytes.Buffer
			form := multipart.NewWriter(&body)
			must(form.WriteField("teamId", team))
			must(form.WriteField("visibility", visibility))
			part, err := form.CreateFormFile("chart", "demo.tgz")
			must(err)
			_, err = part.Write(archive)
			must(err)
			must(form.Close())
			result := call("POST", "market/versions", form.FormDataContentType(), body.Bytes(), status)
			var item marketItem
			if status == 201 {
				must(json.Unmarshal(result, &item))
			}
			return item
		}
		archive := marketSample(t, "1.0.0")
		auth.actor = &ext.Identity{Role: "dev", TeamID: "a", Username: "dev", UserID: "dev"}
		get("market/versions", 403)
		upload(archive, "a", "team", 403)
		auth.actor = lead
		upload(archive, "b", "team", 403)
		upload(archive, "a", "public", 400)
		upload([]byte("not a chart"), "a", "team", 422)
		post("capture", `{"spaceId":"two","name":"orders","version":"1.0.0","visibility":"team"}`, 403)
		post("capture", `{"spaceId":"prod","name":"orders","version":"1.0.0","visibility":"team"}`, 409)
		draft := upload(archive, "a", "team", 201)
		if draft.Status != "draft" || draft.Revision != 1 || draft.SHA256 != marketDigest(archive) || len(draft.Images) != 1 {
			t.Fatal("invalid draft summary")
		}
		upload(archive, "a", "enterprise", 409)
		stored, err := r.GetMarketVersion(ctx, draft.ID, true)
		must(err)
		if !bytes.Equal(stored.ArchiveBytes, archive) {
			t.Fatal("stored package mismatch")
		}
		get("charts/"+draft.ID+"/download", 404)
		path := "versions/" + draft.ID
		review := func(action string, revision, status int, note string) {
			t.Helper()
			post(path+"/transition", fmt.Sprintf(`{"action":%q,"revision":%d,"note":%q}`, action, revision, note), status)
		}
		preview := func(space string, status int) string {
			t.Helper()
			return string(post(path+"/preview", fmt.Sprintf(`{"spaceId":%q,"releaseName":"demo"}`, space), status))
		}
		preview("one", 403)
		review("submit", 1, 200, "")
		review("publish", 2, 403, "")
		auth.actor = other
		if strings.Contains(string(get("market/versions", 200)), draft.ID) {
			t.Fatal("pending draft visible across teams")
		}
		get("market/"+path+"/download", 404)
		review("publish", 2, 404, "")
		auth.actor = admin
		review("reject", 2, 400, "")
		review("reject", 2, 200, "Check upstream")
		auth.actor = lead
		review("submit", 3, 200, "")
		auth.actor = admin
		review("publish", 2, 409, "")
		review("publish", 4, 200, "")
		if !bytes.Equal(get("market/"+path+"/download", 200), archive) {
			t.Fatal("review changed package")
		}
		preview("two", 403)
		auth.actor = other
		get("market/"+path+"/download", 404)
		auth.actor = lead
		for _, id := range []string{"prod", "locked", "asleep"} {
			preview(id, 409)
		}
		plan := preview("one", 200)
		if !strings.Contains(plan, "Pod/demo") || !strings.Contains(plan, `"namespace":"orders"`) || !strings.Contains(plan, draft.SHA256) {
			t.Fatal("unexpected preview", plan)
		}
		auth.actor = admin
		review("withdraw", 5, 200, "")
		preview("one", 403)
		auth.actor = other
		get("market/"+path+"/download", 404)

		auth.actor = admin
		ent := upload(marketSample(t, "1.0.1"), "a", "enterprise", 201)
		path = "versions/" + ent.ID
		review("submit", 1, 200, "")
		review("publish", 2, 403, "")
		auth.actor = &ext.Identity{Role: "ops", Username: "ops", UserID: "ops"}
		review("publish", 2, 200, "")
		auth.actor = other
		preview("one", 403)
		preview("two", 200)
		if !strings.Contains(string(get("market/versions", 200)), ent.ID) {
			t.Fatal("enterprise version missing")
		}
		var auditFound bool
		events, err := r.ListAuditEvents(ctx, store.AuditFilter{TeamID: "a", Limit: 100})
		must(err)
		for _, e := range events {
			if e.Name == ent.ID && e.Verb == "market_publish" && e.Username == "ops" {
				auditFound = true
			}
		}
		if !auditFound {
			t.Fatal("missing publication audit")
		}
		auth.actor = admin
		review("withdraw", 3, 200, "")
		auth.actor = other
		get("market/"+path+"/download", 404)
	})
}

func TestLegacyPluginTargetCheckedBeforeApply(t *testing.T) {
	ctx := t.Context()
	repo := store.NewMemoryStore()
	s := &Server{store: repo}
	pkg := &plugincenter.ParsedPackage{Entry: plugincenter.PluginCatalogEntry{ID: "test-component", Name: "test-component", InstallMode: "k8s-manifest"}}
	if err := repo.CreatePlugin(ctx, &store.Plugin{ID: "first", Name: "test-component", Config: map[string]string{"installMode": "k8s-manifest", "clusterId": "first"}}); err != nil {
		t.Fatal(err)
	}
	for _, trial := range []struct{ scope, cluster, reason string }{
		{"cluster", "", "explicitly selected"},
		{"platform", "first", "explicitly selected"},
		{"cluster", "other", "another or unknown target"},
	} {
		_, err := s.installParsedPlugin(ctx, pkg, trial.scope, trial.cluster, nil, false)
		if err == nil || !strings.Contains(err.Error(), trial.reason) {
			t.Fatalf("expected %s, got %v", trial.reason, err)
		}
	}
	pkg.Entry.InstallMode = "builtin-capability"
	if _, err := s.installParsedPlugin(ctx, pkg, "cluster", "first", nil, false); err == nil {
		t.Fatal("platform package accepted as cluster component")
	}
	if _, err := s.installParsedPlugin(ctx, pkg, "platform", "", nil, false); err == nil {
		t.Fatal("platform overwrote cluster component")
	}
	pkg.Entry.ID, pkg.Entry.Name = "tool", "tool"
	if _, err := s.installParsedPlugin(ctx, pkg, "platform", "first", nil, false); err != nil {
		t.Fatal(err)
	}
	items, _ := repo.ListPlugins(ctx, "")
	if len(items) != 2 {
		t.Fatal("unexpected legacy registrations")
	}
	for _, item := range items {
		if item.Name == "tool" && item.Config["clusterId"] != "" {
			t.Fatal("unexpected cluster assigned")
		}
	}
}
