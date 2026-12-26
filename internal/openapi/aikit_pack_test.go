package openapi

import (
	"archive/zip"
	"bytes"
	"context"
	"io"
	"strings"
	"testing"

	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
)

func TestBuildTeamAIKitPackZipZeroCredentialInvariant(t *testing.T) {
	st := store.NewMemoryStore()
	_ = store.EnsureBuiltinAISkills(context.Background(), st)
	_ = st.CreateTeam(context.Background(), &store.Team{ID: "t1", Name: "电商核心组"})
	_ = st.CreateAIMCPServer(context.Background(), &store.AIMCPServer{
		ID:        "mcp-1",
		Slug:      "grafana-ro",
		Name:      "Grafana 只读监控",
		Scope:     "team",
		TeamID:    "t1",
		Transport: "http",
		URL:       "https://mcp.shop.internal/grafana",
		AuthMode:  "env_bearer",
		EnvKeys:   []store.EnvKeySpec{{Name: "GRAFANA_TOKEN", Description: "Read-only Grafana token", Required: true}},
		Enabled:   true,
	})
	_ = st.SaveTeamAIKitConfig(context.Background(), &store.TeamAIKitConfig{
		TeamID:             "t1",
		SkillIDs:           []string{"builtin-dockerfile-production-ready", "builtin-k8s-workload-standards"},
		MCPIDs:             []string{"mcp-1"},
		IncludeBuiltinMCP:  true,
		CustomInstructions: "所有镜像推送到 shop-harbor 项目。",
	})

	kit := ResolveTeamAIKit(context.Background(), st, "t1", "电商核心组")
	if len(kit.Skills) != 2 || len(kit.MCPs) != 1 || kit.KitHash == "" {
		t.Fatalf("unexpected resolved kit: %+v", kit)
	}

	cred := "kbtok_" + ext.RandomHex(24)
	kc, err := k8s.RenderUserKubeconfig("http://127.0.0.1:18080", "c1", "dev", "kb-shop-dev", "lin.dev", cred)
	if err != nil {
		t.Fatalf("render kubeconfig: %v", err)
	}
	sc := SkillContext{
		Cluster:                &store.Cluster{Name: "dev", Env: "dev", Arch: "amd64", PoolConfig: store.DefaultClusterPoolConfig()},
		Team:                   &store.Team{ID: "t1", Name: "电商核心组"},
		Space:                  &store.Space{Name: "电商中心-开发", Namespace: "kb-shop-dev"},
		Member:                 &store.Member{Username: "lin.dev"},
		TeamCustomInstructions: kit.CustomInstructions,
		BundledSkills:          kit.Skills,
		BundledMCPs:            kit.MCPs,
	}
	zh := RenderSkillMarkdown(sc, "zh")
	en := RenderSkillMarkdown(sc, "en")
	if !strings.Contains(zh, "所有镜像推送到 shop-harbor 项目") || !strings.Contains(en, "grafana-ro") {
		t.Fatalf("expected team custom instructions and bundled MCP in SKILL.md")
	}

	packed, err := BuildTeamAIKitPackZip(TeamPackOptions{
		SpaceName:      "电商中心-开发",
		Namespace:      "kb-shop-dev",
		PublicURL:      "https://kb.shop.example.com",
		KubeconfigYAML: kc,
		SkillZH:        zh,
		SkillEN:        en,
		Kit:            kit,
	})
	if err != nil {
		t.Fatalf("BuildTeamAIKitPackZip: %v", err)
	}
	zr, err := zip.NewReader(bytes.NewReader(packed), int64(len(packed)))
	if err != nil {
		t.Fatalf("open zip: %v", err)
	}
	files := map[string]string{}
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(rc)
		rc.Close()
		files[f.Name] = string(b)
		if f.Name != "kubeconfig.yaml" && strings.Contains(string(b), cred) {
			t.Fatalf("non-kubeconfig file %s leaked token credential", f.Name)
		}
	}
	for _, want := range []string{
		"kubeconfig.yaml",
		"SKILL.md",
		"SKILL.en.md",
		"README.md",
		"manifest.json",
		"install-ai-env.sh",
		"skills/kubeberth-space/SKILL.md",
		"skills/dockerfile-production-ready/SKILL.md",
		"skills/k8s-workload-standards/SKILL.md",
		"mcp/mcp.template.json",
		"mcp/clients.md",
	} {
		if _, ok := files[want]; !ok {
			t.Fatalf("missing expected file %s in unified access pack", want)
		}
	}
	if !strings.Contains(files["mcp/mcp.template.json"], "${KB_TOKEN}") || !strings.Contains(files["mcp/mcp.template.json"], "${GRAFANA_TOKEN}") {
		t.Fatalf("mcp.template.json missing expected env placeholders: %s", files["mcp/mcp.template.json"])
	}
}
