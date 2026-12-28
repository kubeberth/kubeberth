package server

import (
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
)

func TestMarketSourcesUnpublishedFreshInstall(t *testing.T) {
	testutil.Stores(t, func(t *testing.T, w, _ store.Repository) {
		admin := &ext.Identity{UserID: "admin", Username: "admin", Role: "admin"}
		dev := &ext.Identity{UserID: "dev", Username: "dev", Role: "lead", TeamID: "t1"}
		auth := &marketAuth{actor: admin}
		srv := New(Config{}, w, k8s.NewManager(), ext.NewRegistry(auth))
		h := srv.Handler()

		if err := w.CreateTeam(t.Context(), &store.Team{ID: "t1", Name: "Team One"}); err != nil {
			t.Fatal(err)
		}
		if err := w.CreateCluster(t.Context(), &store.Cluster{ID: "c1", Name: "dev", Env: "dev"}); err != nil {
			t.Fatal(err)
		}
		if err := w.CreateSpace(t.Context(), &store.Space{ID: "s1", Name: "alpha", TeamID: "t1", ClusterID: "c1", Namespace: "alpha-ns"}); err != nil {
			t.Fatal(err)
		}

		do := func(method, path, body string, want int) *httptest.ResponseRecorder {
			t.Helper()
			req := httptest.NewRequest(method, path, strings.NewReader(body))
			if body != "" {
				req.Header.Set("Content-Type", "application/json")
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != want {
				t.Fatalf("%s %s: HTTP %d want %d (%s)", method, path, rec.Code, want, rec.Body.String())
			}
			return rec
		}

		// Fresh install lists both unpublished built-in sources as disabled and unavailable.
		rec := do("GET", "/api/v1/market/sources", "", 200)
		var listResp struct {
			Items []marketSourceView `json:"items"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &listResp); err != nil {
			t.Fatal(err)
		}
		if len(listResp.Items) != 2 {
			t.Fatalf("expected 2 default sources, got %d", len(listResp.Items))
		}
		for _, src := range listResp.Items {
			if !src.Builtin || src.Enabled || src.Available || src.Status != marketSourceStatusUnpublished || src.LegacyEnabled {
				t.Fatalf("unexpected fresh built-in source view: %+v", src)
			}
		}

		// Catalog performs no remote fetch and reports no errors.
		catRec := do("GET", "/api/v1/market/sources/catalog", "", 200)
		var catResp struct {
			Items  []remoteCatalogItem `json:"items"`
			Errors map[string]string   `json:"errors"`
		}
		if err := json.Unmarshal(catRec.Body.Bytes(), &catResp); err != nil {
			t.Fatal(err)
		}
		if len(catResp.Items) != 0 || len(catResp.Errors) != 0 {
			t.Fatalf("expected empty catalog and no errors, got items=%d errors=%v", len(catResp.Items), catResp.Errors)
		}

		// Admin cannot enable, import from, or install from unpublished built-in sources.
		for _, id := range []string{"official-global", "official-cn"} {
			do("PUT", "/api/v1/market/sources/"+id, `{"enabled":true}`, 409)
			do("POST", "/api/v1/market/sources/"+id+"/import", `{"name":"demo","version":"1.0.0","teamId":"t1","visibility":"team"}`, 409)
			do("POST", "/api/v1/market/sources/"+id+"/install", `{"name":"demo","version":"1.0.0","spaceId":"s1","releaseName":"demo-rel"}`, 409)
			do("DELETE", "/api/v1/market/sources/"+id, "", 400)
		}

		// Case/fragment variants of unpublished URLs are still rejected when creating enabled sources.
		do("POST", "/api/v1/market/sources",
			`{"name":"Dup Global","url":"HTTPS://KUBEBERTH.GITHUB.IO/plugins/charts/index.yaml#top","enabled":true}`, 409)

		// Non-admin still cannot update sources.
		auth.actor = dev
		do("PUT", "/api/v1/market/sources/official-global", `{"enabled":false}`, 403)
	})
}

func TestMarketSourcesLegacyEnabledAndUserSourcePreserved(t *testing.T) {
	chartBytes := marketExtensionSample(t, "0.2.0")
	sum := sha256.Sum256(chartBytes)
	digest := hex.EncodeToString(sum[:])

	var privateRepoHits int
	privateSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		privateRepoHits++
		if r.Header.Get("Authorization") != "Bearer secret-tok" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if r.URL.Path == "/index.yaml" {
			fmt.Fprintf(w, `apiVersion: v1
entries:
  internal-tool:
    - name: internal-tool
      version: 0.2.0
      description: Private Team Chart
      urls:
        - internal-tool-0.2.0.tgz
      digest: %s
`, digest)
			return
		}
		http.NotFound(w, r)
	}))
	defer privateSrv.Close()

	testutil.Stores(t, func(t *testing.T, w, r store.Repository) {
		privateRepoHits = 0
		ctx := t.Context()
		now := time.Now().UTC().Truncate(time.Second)

		// Seed legacy settings where both built-in sources were historically enabled
		// (official-cn even omits builtin=true), alongside a private user source.
		legacy := []MarketSource{
			{
				ID:        "official-global",
				Name:      "KubeBerth Global",
				URL:       "https://kubeberth.github.io/plugins/charts/index.yaml",
				Region:    "global",
				Trust:     "official",
				Enabled:   true,
				Builtin:   true,
				CreatedAt: now,
			},
			{
				ID:        "official-cn",
				Name:      "KubeBerth CN",
				URL:       "https://cnb.cool/kubeberth/plugins/-/git/raw/main/charts/index.yaml",
				Region:    "cn",
				Trust:     "official",
				Enabled:   true,
				Builtin:   false,
				CreatedAt: now,
			},
			{
				ID:          "src-private1",
				Name:        "Corp Private Repo",
				URL:         privateSrv.URL + "/index.yaml",
				Region:      "custom",
				Trust:       "private",
				Enabled:     true,
				AuthToken:   "secret-tok",
				Description: "Keep this user record intact",
				CreatedAt:   now,
			},
		}
		rawLegacy, err := json.Marshal(legacy)
		if err != nil {
			t.Fatal(err)
		}
		if err := w.SaveSetting(ctx, settingMarketSources, string(rawLegacy)); err != nil {
			t.Fatal(err)
		}
		if err := w.CreateTeam(ctx, &store.Team{ID: "t1", Name: "Team One"}); err != nil {
			t.Fatal(err)
		}
		if err := w.CreateCluster(ctx, &store.Cluster{ID: "c1", Name: "dev", Env: "dev"}); err != nil {
			t.Fatal(err)
		}
		if err := w.CreateSpace(ctx, &store.Space{ID: "s1", Name: "alpha", TeamID: "t1", ClusterID: "c1", Namespace: "alpha-ns"}); err != nil {
			t.Fatal(err)
		}

		admin := &ext.Identity{UserID: "admin", Username: "admin", Role: "admin"}
		srv := New(Config{}, w, k8s.NewManager(), ext.NewRegistry(&marketAuth{actor: admin}))
		h := srv.Handler()

		do := func(method, path, body string, want int) *httptest.ResponseRecorder {
			t.Helper()
			req := httptest.NewRequest(method, path, strings.NewReader(body))
			if body != "" {
				req.Header.Set("Content-Type", "application/json")
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != want {
				t.Fatalf("%s %s: HTTP %d want %d (%s)", method, path, rec.Code, want, rec.Body.String())
			}
			return rec
		}

		// GET /sources does not delete user data, hides unpublished built-ins from active state,
		// flags legacyEnabled=true, and keeps the private source enabled without leaking AuthToken.
		listRec := do("GET", "/api/v1/market/sources", "", 200)
		if strings.Contains(listRec.Body.String(), "secret-tok") {
			t.Fatal("authToken leaked in listMarketSources response")
		}
		var listResp struct {
			Items []marketSourceView `json:"items"`
		}
		if err := json.Unmarshal(listRec.Body.Bytes(), &listResp); err != nil {
			t.Fatal(err)
		}
		if len(listResp.Items) != 3 {
			t.Fatalf("expected all 3 sources preserved, got %d", len(listResp.Items))
		}
		byID := map[string]marketSourceView{}
		for _, it := range listResp.Items {
			byID[it.ID] = it
		}
		for _, id := range []string{"official-global", "official-cn"} {
			v := byID[id]
			if v.Enabled || v.Available || !v.LegacyEnabled || v.Status != marketSourceStatusUnpublished {
				t.Fatalf("unexpected legacy built-in view for %s: %+v", id, v)
			}
		}
		priv := byID["src-private1"]
		if !priv.Enabled || !priv.Available || !priv.HasToken || priv.LegacyEnabled {
			t.Fatalf("unexpected private source view: %+v", priv)
		}

		// GET /sources must not mutate stored raw setting.
		storedAfterGet, err := r.GetSetting(ctx, settingMarketSources)
		if err != nil {
			t.Fatal(err)
		}
		if storedAfterGet != string(rawLegacy) {
			t.Fatal("GET /market/sources unexpectedly mutated stored setting")
		}

		// Catalog skips both unpublished built-ins (no errors) while still serving the private repo.
		catRec := do("GET", "/api/v1/market/sources/catalog", "", 200)
		var catResp struct {
			Items  []remoteCatalogItem `json:"items"`
			Errors map[string]string   `json:"errors"`
		}
		if err := json.Unmarshal(catRec.Body.Bytes(), &catResp); err != nil {
			t.Fatal(err)
		}
		if len(catResp.Errors) != 0 {
			t.Fatalf("expected zero errors from skipped built-in sources, got %v", catResp.Errors)
		}
		if len(catResp.Items) != 1 || catResp.Items[0].Name != "internal-tool" || catResp.Items[0].SourceID != "src-private1" {
			t.Fatalf("expected only private repo chart, got %+v", catResp.Items)
		}
		if privateRepoHits != 1 {
			t.Fatalf("expected exactly 1 hit to private repo, got %d", privateRepoHits)
		}

		// Explicitly filtering catalog by an unpublished built-in source returns empty with no error.
		filteredRec := do("GET", "/api/v1/market/sources/catalog?sourceId=official-global", "", 200)
		var filteredResp struct {
			Items  []remoteCatalogItem `json:"items"`
			Errors map[string]string   `json:"errors"`
		}
		if err := json.Unmarshal(filteredRec.Body.Bytes(), &filteredResp); err != nil {
			t.Fatal(err)
		}
		if len(filteredResp.Items) != 0 || len(filteredResp.Errors) != 0 {
			t.Fatalf("expected empty filtered catalog, got %+v", filteredResp)
		}

		// Legacy enabled built-in sources can be explicitly disabled (clearing legacyEnabled)
		// without deleting user records.
		disRec := do("PUT", "/api/v1/market/sources/official-global", `{"enabled":false}`, 200)
		var disView marketSourceView
		if err := json.Unmarshal(disRec.Body.Bytes(), &disView); err != nil {
			t.Fatal(err)
		}
		if disView.Enabled || disView.LegacyEnabled || disView.Available || disView.Status != marketSourceStatusUnpublished {
			t.Fatalf("unexpected disabled built-in view: %+v", disView)
		}

		// Re-enabling official-global while URL is still unpublished is rejected.
		do("PUT", "/api/v1/market/sources/official-global", `{"enabled":true}`, 409)

		// Redirecting a built-in source to a real custom mirror Helm repo works normally.
		mirrorRec := do("PUT", "/api/v1/market/sources/official-global",
			fmt.Sprintf(`{"url":%q,"authToken":"secret-tok","enabled":true}`, privateSrv.URL+"/index.yaml"), 200)
		var mirrorView marketSourceView
		if err := json.Unmarshal(mirrorRec.Body.Bytes(), &mirrorView); err != nil {
			t.Fatal(err)
		}
		if !mirrorView.Enabled || !mirrorView.Available || mirrorView.Status != "" {
			t.Fatalf("expected redirected built-in source to be enabled and available: %+v", mirrorView)
		}

		// Deleting the private user source still works and does not affect remaining records.
		do("DELETE", "/api/v1/market/sources/src-private1", "", 200)
	})
}

func TestMarketSourcesCustomSourceBypassAndLegacyURL(t *testing.T) {
	chartBytes := marketExtensionSample(t, "0.3.0")
	sum := sha256.Sum256(chartBytes)
	digest := hex.EncodeToString(sum[:])

	privateSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/index.yaml" {
			fmt.Fprintf(w, `apiVersion: v1
entries:
  priv-app:
    - name: priv-app
      version: 0.3.0
      urls:
        - priv-app-0.3.0.tgz
      digest: %s
`, digest)
			return
		}
		http.NotFound(w, r)
	}))
	defer privateSrv.Close()

	testutil.Stores(t, func(t *testing.T, w, _ store.Repository) {
		ctx := t.Context()
		now := time.Now().UTC().Truncate(time.Second)

		if err := w.CreateTeam(ctx, &store.Team{ID: "t1", Name: "Team One"}); err != nil {
			t.Fatal(err)
		}
		if err := w.CreateCluster(ctx, &store.Cluster{ID: "c1", Name: "dev", Env: "dev"}); err != nil {
			t.Fatal(err)
		}
		if err := w.CreateSpace(ctx, &store.Space{ID: "s1", Name: "alpha", TeamID: "t1", ClusterID: "c1", Namespace: "alpha-ns"}); err != nil {
			t.Fatal(err)
		}

		// Legacy non-builtin custom record saved directly with an unpublished official URL variant
		// (default :443 port, uppercase host, no /index.yaml suffix, fragment).
		seeded := []MarketSource{
			{
				ID:        "src-legacy-custom",
				Name:      "Legacy Custom Official Copy",
				URL:       "HTTPS://KUBEBERTH.GITHUB.IO:443/plugins/charts#legacy",
				Region:    "custom",
				Trust:     "community",
				Enabled:   true,
				Builtin:   false,
				CreatedAt: now,
			},
			{
				ID:        "src-valid-private",
				Name:      "Valid Private Repo",
				URL:       privateSrv.URL + "/index.yaml",
				Region:    "custom",
				Trust:     "private",
				Enabled:   true,
				Builtin:   false,
				CreatedAt: now,
			},
		}
		raw, err := json.Marshal(seeded)
		if err != nil {
			t.Fatal(err)
		}
		if err := w.SaveSetting(ctx, settingMarketSources, string(raw)); err != nil {
			t.Fatal(err)
		}

		admin := &ext.Identity{UserID: "admin", Username: "admin", Role: "admin"}
		srv := New(Config{}, w, k8s.NewManager(), ext.NewRegistry(&marketAuth{actor: admin}))
		h := srv.Handler()

		do := func(method, path, body string, want int) *httptest.ResponseRecorder {
			t.Helper()
			req := httptest.NewRequest(method, path, strings.NewReader(body))
			if body != "" {
				req.Header.Set("Content-Type", "application/json")
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != want {
				t.Fatalf("%s %s: HTTP %d want %d (%s)", method, path, rec.Code, want, rec.Body.String())
			}
			return rec
		}

		// 1. Legacy custom record pointing at unpublished official URL is paused and flagged.
		listRec := do("GET", "/api/v1/market/sources", "", 200)
		var listResp struct {
			Items []marketSourceView `json:"items"`
		}
		if err := json.Unmarshal(listRec.Body.Bytes(), &listResp); err != nil {
			t.Fatal(err)
		}
		byID := map[string]marketSourceView{}
		for _, it := range listResp.Items {
			byID[it.ID] = it
		}
		leg := byID["src-legacy-custom"]
		if leg.Enabled || leg.Available || !leg.LegacyEnabled || leg.Status != marketSourceStatusUnpublished {
			t.Fatalf("expected legacy custom unpublished source to be paused: %+v", leg)
		}
		if !byID["src-valid-private"].Enabled || !byID["src-valid-private"].Available {
			t.Fatalf("expected normal private source to remain enabled: %+v", byID["src-valid-private"])
		}

		// 2. Catalog skips legacy custom unpublished source while still returning valid private source.
		catRec := do("GET", "/api/v1/market/sources/catalog", "", 200)
		var catResp struct {
			Items  []remoteCatalogItem `json:"items"`
			Errors map[string]string   `json:"errors"`
		}
		if err := json.Unmarshal(catRec.Body.Bytes(), &catResp); err != nil {
			t.Fatal(err)
		}
		if len(catResp.Errors) != 0 || len(catResp.Items) != 1 || catResp.Items[0].SourceID != "src-valid-private" {
			t.Fatalf("unexpected catalog result: items=%+v errors=%v", catResp.Items, catResp.Errors)
		}

		// 3. Re-enabling, importing, and installing from the legacy custom unpublished source all return 409.
		do("PUT", "/api/v1/market/sources/src-legacy-custom", `{"enabled":true}`, 409)
		do("POST", "/api/v1/market/sources/src-legacy-custom/import", `{"name":"x","version":"1.0.0","teamId":"t1","visibility":"team"}`, 409)
		do("POST", "/api/v1/market/sources/src-legacy-custom/install", `{"name":"x","version":"1.0.0","spaceId":"s1","releaseName":"rel"}`, 409)

		// 4. Bypass attempt: create disabled custom source pointing to unpublished CNB URL variant,
		// then try PUT {"enabled":true} with no URL field.
		createRec := do("POST", "/api/v1/market/sources",
			`{"name":"Bypass Attempt","url":"https://cnb.cool:443/kubeberth/plugins/-/git/raw/main/charts","enabled":false}`, 201)
		var created marketSourceView
		if err := json.Unmarshal(createRec.Body.Bytes(), &created); err != nil {
			t.Fatal(err)
		}
		if created.Enabled || created.Available || created.Status != marketSourceStatusUnpublished {
			t.Fatalf("expected created disabled source to be marked unpublished: %+v", created)
		}
		// Duplicate URL with canonicalized form is rejected with 409.
		do("POST", "/api/v1/market/sources",
			`{"name":"Dup Variant","url":"https://cnb.cool/kubeberth/plugins/-/git/raw/main/charts/index.yaml","enabled":false}`, 409)
		// Enable-only update MUST be blocked with 409.
		do("PUT", "/api/v1/market/sources/"+created.ID, `{"enabled":true}`, 409)
		do("POST", "/api/v1/market/sources/"+created.ID+"/import", `{"name":"x","version":"1.0.0","teamId":"t1","visibility":"team"}`, 409)
		do("POST", "/api/v1/market/sources/"+created.ID+"/install", `{"name":"x","version":"1.0.0","spaceId":"s1","releaseName":"rel"}`, 409)

		// 5. Legacy custom record can be disabled and deleted cleanly.
		do("PUT", "/api/v1/market/sources/src-legacy-custom", `{"enabled":false}`, 200)
		do("DELETE", "/api/v1/market/sources/src-legacy-custom", "", 200)
		do("DELETE", "/api/v1/market/sources/"+created.ID, "", 200)
	})
}

func TestMarketSourcesCorruptedJSONFallback(t *testing.T) {
	testutil.Stores(t, func(t *testing.T, w, _ store.Repository) {
		if err := w.SaveSetting(t.Context(), settingMarketSources, "{invalid-json"); err != nil {
			t.Fatal(err)
		}
		admin := &ext.Identity{UserID: "admin", Username: "admin", Role: "admin"}
		srv := New(Config{}, w, k8s.NewManager(), ext.NewRegistry(&marketAuth{actor: admin}))
		h := srv.Handler()

		req := httptest.NewRequest("GET", "/api/v1/market/sources", nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != 200 {
			t.Fatalf("HTTP %d: %s", rec.Code, rec.Body.String())
		}
		var listResp struct {
			Items []marketSourceView `json:"items"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &listResp); err != nil {
			t.Fatal(err)
		}
		if len(listResp.Items) != 2 {
			t.Fatalf("expected fallback to 2 default sources, got %d", len(listResp.Items))
		}
		for _, src := range listResp.Items {
			if src.Enabled || src.Available || src.Status != marketSourceStatusUnpublished {
				t.Fatalf("unexpected fallback built-in source: %+v", src)
			}
		}
	})
}
