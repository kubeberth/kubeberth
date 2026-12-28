package openapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
)

func TestRenderSkillSourceRepoGuidance(t *testing.T) {
	sc := SkillContext{
		Cluster: &store.Cluster{Name: "dev", Env: "dev", Arch: "amd64", PoolConfig: store.DefaultClusterPoolConfig()},
		Space: &store.Space{
			Name:         "orders",
			Namespace:    "dev-orders",
			RegistryURL:  "registry.example.org/team",
			SourceRef:    "https://github.com/example/orders.git",
			SourceBranch: "release/v1",
		},
		Member: &store.Member{Username: "dev1", DisplayName: "Dev One"},
	}

	zh := RenderSkillMarkdown(sc, "zh")
	en := RenderSkillMarkdown(sc, "en")

	for _, want := range []string{
		"https://github.com/example/orders.git",
		"release/v1",
		"$KB_REGISTRY",
		"关联源码仓库",
		"由集群构建并推送",
		`"gitUrl":"https://github.com/example/orders.git","gitRef":"release/v1"`,
	} {
		if !strings.Contains(zh, want) {
			t.Fatalf("zh skill missing %q", want)
		}
	}
	for _, want := range []string{
		"https://github.com/example/orders.git",
		"release/v1",
		"$KB_REGISTRY",
		"Source Repository",
		"built and pushed by the cluster",
		`"gitUrl":"https://github.com/example/orders.git","gitRef":"release/v1"`,
	} {
		if !strings.Contains(en, want) {
			t.Fatalf("en skill missing %q", want)
		}
	}
}

func TestRenderSkillSuppressesUnsafeLegacySourceRepo(t *testing.T) {
	secret := "ghp_sensitive_legacy_token_123456"
	sc := SkillContext{
		Cluster: &store.Cluster{Name: "dev", Env: "dev", Arch: "amd64", PoolConfig: store.DefaultClusterPoolConfig()},
		Space: &store.Space{
			Name:         "legacy",
			Namespace:    "dev-legacy",
			SourceRef:    "https://bot:" + secret + "@github.com/example/legacy.git?token=" + secret,
			SourceBranch: "main\nINJECTED",
		},
		Member: &store.Member{Username: "dev1", DisplayName: "Dev One"},
	}
	for _, doc := range []string{RenderSkillMarkdown(sc, "zh"), RenderSkillMarkdown(sc, "en")} {
		if strings.Contains(doc, secret) || strings.Contains(doc, "INJECTED") {
			t.Fatal("skill leaked unsafe legacy sourceRef or sourceBranch")
		}
		if !strings.Contains(doc, "https://github.com/org/repo.git") {
			t.Fatal("skill should fall back to placeholder repo URL when legacy metadata is unsafe")
		}
	}
}

func TestOpenAPISpaceContextSanitizesLegacySourceRepo(t *testing.T) {
	st := store.NewMemoryStore()
	h := NewHandler(st, k8s.NewManager(), nil, nil, nil, "")
	ctx := context.Background()
	secret := "glpat_legacy_context_secret"
	cluster := &store.Cluster{ID: "c1", Name: "dev", Env: "dev", PoolConfig: store.DefaultClusterPoolConfig()}
	space := &store.Space{
		ID:           "s1",
		ClusterID:    "c1",
		TeamID:       "t1",
		Name:         "legacy",
		Namespace:    "dev-legacy",
		SourceRef:    "https://bot:" + secret + "@github.com/example/legacy.git",
		SourceBranch: "main%0aevil",
	}
	team := &store.Team{ID: "t1", Name: "Team One"}
	tok := &store.KubeconfigToken{ID: "tok1", SpaceID: "s1", ClusterID: "c1", TeamID: "t1", Username: "dev1"}
	_ = st.CreateCluster(ctx, cluster)
	_ = st.CreateTeam(ctx, team)
	_ = st.CreateSpace(ctx, space)

	req := httptest.NewRequest(http.MethodGet, "/openapi/v1/space", nil)
	req = req.WithContext(context.WithValue(req.Context(), authCtxKey{}, &tokenContext{
		Token:   tok,
		Cluster: cluster,
		Space:   space,
		Team:    team,
	}))
	w := httptest.NewRecorder()
	h.handleGetSpace(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
	}
	body := w.Body.String()
	if strings.Contains(body, secret) || strings.Contains(body, "main%0aevil") {
		t.Fatalf("OpenAPI space context leaked unsafe legacy sourceRef/sourceBranch: %s", body)
	}
	if !strings.Contains(body, `"sourceRef":""`) {
		t.Fatalf("expected sanitized empty sourceRef in OpenAPI space context: %s", body)
	}
}
