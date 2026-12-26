package openapi

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/kubeberth/kubeberth/cmd/kubeberth/version"
	"github.com/kubeberth/kubeberth/internal/store"
)

// ResolvedAIKit holds the active, enabled Skills and MCP servers resolved for a team.
type ResolvedAIKit struct {
	TeamID             string               `json:"teamId"`
	TeamName           string               `json:"teamName"`
	KitHash            string               `json:"kitHash"`
	IncludeBuiltinMCP  bool                 `json:"includeBuiltinMcp"`
	CustomInstructions string               `json:"customInstructions,omitempty"`
	Skills             []*store.AISkill     `json:"skills"`
	MCPs               []*store.AIMCPServer `json:"mcps"`
}

// AIKitSummary is a lightweight summary returned in space context, MCP tools, and access pack responses.
type AIKitSummary struct {
	TeamID            string   `json:"teamId"`
	TeamName          string   `json:"teamName"`
	KitHash           string   `json:"kitHash"`
	IncludeBuiltinMCP bool     `json:"includeBuiltinMcp"`
	SkillCount        int      `json:"skillCount"`
	MCPCount          int      `json:"mcpCount"`
	SkillSlugs        []string `json:"skillSlugs"`
	MCPSlugs          []string `json:"mcpSlugs"`
}

func (k *ResolvedAIKit) Summary() AIKitSummary {
	if k == nil {
		return AIKitSummary{IncludeBuiltinMCP: true, MCPCount: 1, MCPSlugs: []string{"kubeberth"}, SkillSlugs: []string{}}
	}
	skillSlugs := make([]string, 0, len(k.Skills))
	for _, sk := range k.Skills {
		skillSlugs = append(skillSlugs, sk.Slug)
	}
	mcpSlugs := make([]string, 0, len(k.MCPs)+1)
	if k.IncludeBuiltinMCP {
		mcpSlugs = append(mcpSlugs, "kubeberth")
	}
	for _, srv := range k.MCPs {
		mcpSlugs = append(mcpSlugs, srv.Slug)
	}
	return AIKitSummary{
		TeamID:            k.TeamID,
		TeamName:          k.TeamName,
		KitHash:           k.KitHash,
		IncludeBuiltinMCP: k.IncludeBuiltinMCP,
		SkillCount:        len(k.Skills),
		MCPCount:          len(mcpSlugs),
		SkillSlugs:        skillSlugs,
		MCPSlugs:          mcpSlugs,
	}
}

// AIKitCatalog caches a single request's snapshot of skills, MCP servers, and team configs
// so resolving AI kits across many teams takes O(1) store round-trips instead of O(4*T).
type AIKitCatalog struct {
	skills       []*store.AISkill
	mcps         []*store.AIMCPServer
	configsByTID map[string]*store.TeamAIKitConfig
}

// LoadAIKitCatalog loads all skills (seeding built-ins if needed), MCP servers, and team bindings
// in 3 store queries total. Never shared across requests or tenants.
func LoadAIKitCatalog(ctx context.Context, repo store.Repository) *AIKitCatalog {
	cat := &AIKitCatalog{
		configsByTID: map[string]*store.TeamAIKitConfig{},
	}
	if repo == nil {
		return cat
	}
	cat.skills, _ = store.EnsureAndListBuiltinAISkills(ctx, repo)
	cat.mcps, _ = repo.ListAIMCPServers(ctx)
	configs, _ := repo.ListTeamAIKitConfigs(ctx)
	for _, cfg := range configs {
		if cfg != nil && cfg.TeamID != "" {
			cat.configsByTID[cfg.TeamID] = cfg
		}
	}
	return cat
}

// ResolveTeam resolves a single team's AI kit using the pre-loaded request-scoped catalog.
func (c *AIKitCatalog) ResolveTeam(teamID, teamName string) *ResolvedAIKit {
	var cfg *store.TeamAIKitConfig
	if c != nil && teamID != "" {
		cfg = c.configsByTID[teamID]
	}
	var allSkills []*store.AISkill
	var allMCPs []*store.AIMCPServer
	if c != nil {
		allSkills = c.skills
		allMCPs = c.mcps
	}
	return resolveTeamAIKitFromData(teamID, teamName, cfg, allSkills, allMCPs)
}

// ResolveTeamAIKit resolves a team's configured Skills, external MCPs, and deterministic KitHash.
// Teams without an explicit saved config automatically receive KubeBerth's default curated skills and built-in MCP.
func ResolveTeamAIKit(ctx context.Context, repo store.Repository, teamID, teamName string) *ResolvedAIKit {
	if repo == nil {
		return resolveTeamAIKitFromData(teamID, teamName, nil, nil, nil)
	}
	allSkills, _ := store.EnsureAndListBuiltinAISkills(ctx, repo)

	if teamName == "" && teamID != "" {
		if tm, err := repo.GetTeam(ctx, teamID); err == nil && tm != nil {
			teamName = tm.Name
		}
	}

	var cfg *store.TeamAIKitConfig
	if teamID != "" {
		if saved, err := repo.GetTeamAIKitConfig(ctx, teamID); err == nil && saved != nil {
			cfg = saved
		}
	}
	allMCPs, _ := repo.ListAIMCPServers(ctx)
	return resolveTeamAIKitFromData(teamID, teamName, cfg, allSkills, allMCPs)
}

func resolveTeamAIKitFromData(teamID, teamName string, cfg *store.TeamAIKitConfig, allSkills []*store.AISkill, allMCPs []*store.AIMCPServer) *ResolvedAIKit {
	res := &ResolvedAIKit{
		TeamID:            teamID,
		TeamName:          teamName,
		IncludeBuiltinMCP: true,
		Skills:            []*store.AISkill{},
		MCPs:              []*store.AIMCPServer{},
	}
	if cfg == nil {
		cfg = &store.TeamAIKitConfig{
			TeamID:            teamID,
			SkillIDs:          store.DefaultTeamSkillIDs(),
			MCPIDs:            []string{},
			IncludeBuiltinMCP: true,
		}
	}
	res.IncludeBuiltinMCP = cfg.IncludeBuiltinMCP
	res.CustomInstructions = strings.TrimSpace(cfg.CustomInstructions)

	skillByID := make(map[string]*store.AISkill, len(allSkills))
	for _, sk := range allSkills {
		if !sk.Enabled {
			continue
		}
		if sk.Scope == "team" && sk.TeamID != teamID {
			continue
		}
		skillByID[sk.ID] = sk
	}
	seenSkill := map[string]bool{}
	for _, sid := range cfg.SkillIDs {
		sk := skillByID[sid]
		if sk == nil || seenSkill[sk.Slug] {
			continue
		}
		seenSkill[sk.Slug] = true
		res.Skills = append(res.Skills, sk)
	}
	sort.Slice(res.Skills, func(i, j int) bool { return res.Skills[i].Slug < res.Skills[j].Slug })

	mcpByID := make(map[string]*store.AIMCPServer, len(allMCPs))
	for _, srv := range allMCPs {
		if !srv.Enabled {
			continue
		}
		if srv.Scope == "team" && srv.TeamID != teamID {
			continue
		}
		mcpByID[srv.ID] = srv
	}
	seenMCP := map[string]bool{}
	for _, mid := range cfg.MCPIDs {
		srv := mcpByID[mid]
		if srv == nil || seenMCP[srv.Slug] || srv.Slug == "kubeberth" {
			continue
		}
		seenMCP[srv.Slug] = true
		res.MCPs = append(res.MCPs, srv)
	}
	sort.Slice(res.MCPs, func(i, j int) bool { return res.MCPs[i].Slug < res.MCPs[j].Slug })

	res.KitHash = computeKitHash(res)
	return res
}

func computeKitHash(k *ResolvedAIKit) string {
	h := sha256.New()
	fmt.Fprintf(h, "team=%s|builtin=%v|custom=%s\n", k.TeamID, k.IncludeBuiltinMCP, k.CustomInstructions)
	for _, sk := range k.Skills {
		fmt.Fprintf(h, "skill:%s:%s:%s\n", sk.Slug, sk.Version, sk.Content)
	}
	for _, srv := range k.MCPs {
		b, _ := json.Marshal(struct {
			Slug      string             `json:"slug"`
			Transport string             `json:"transport"`
			URL       string             `json:"url"`
			Command   string             `json:"command"`
			Args      []string           `json:"args"`
			AuthMode  string             `json:"authMode"`
			Headers   map[string]string  `json:"headers"`
			EnvKeys   []store.EnvKeySpec `json:"envKeys"`
		}{
			Slug: srv.Slug, Transport: srv.Transport, URL: srv.URL,
			Command: srv.Command, Args: srv.Args, AuthMode: srv.AuthMode,
			Headers: srv.HeadersTemplate, EnvKeys: srv.EnvKeys,
		})
		h.Write(b)
		h.Write([]byte("\n"))
	}
	return hex.EncodeToString(h.Sum(nil))[:16]
}

// RenderMCPTemplateJSON builds a strictly credential-free mcpServers configuration template
// using ${KB_TOKEN} / ${ENV_VAR} placeholders so it can safely be inspected or checked by tools.
func RenderMCPTemplateJSON(publicURL string, kit *ResolvedAIKit) string {
	base := strings.TrimRight(strings.TrimSpace(publicURL), "/")
	if base == "" {
		base = "${KB_BASE_URL}"
	}
	servers := map[string]any{}
	if kit == nil || kit.IncludeBuiltinMCP {
		servers["kubeberth"] = map[string]any{
			"type": "http",
			"url":  base + "/mcp",
			"headers": map[string]string{
				"Authorization": "Bearer ${KB_TOKEN}",
			},
			"_meta": map[string]any{
				"managedBy": "kubeberth",
				"note":      "KubeBerth built-in governed MCP (scoped to space RBAC & guardrails)",
			},
		}
	}
	if kit != nil {
		for _, srv := range kit.MCPs {
			entry := map[string]any{}
			switch srv.Transport {
			case "stdio":
				entry["command"] = srv.Command
				if len(srv.Args) > 0 {
					entry["args"] = srv.Args
				}
				if len(srv.EnvKeys) > 0 {
					envMap := map[string]string{}
					for _, ek := range srv.EnvKeys {
						envMap[ek.Name] = "${" + ek.Name + "}"
					}
					entry["env"] = envMap
				}
			default: // http or sse
				entry["type"] = srv.Transport
				if entry["type"] == "" {
					entry["type"] = "http"
				}
				entry["url"] = srv.URL
				headers := map[string]string{}
				switch srv.AuthMode {
				case "kubeberth_token":
					headers["Authorization"] = "Bearer ${KB_TOKEN}"
				case "env_bearer":
					envName := "MCP_TOKEN"
					if len(srv.EnvKeys) > 0 && strings.TrimSpace(srv.EnvKeys[0].Name) != "" {
						envName = strings.TrimSpace(srv.EnvKeys[0].Name)
					}
					headers["Authorization"] = "Bearer ${" + envName + "}"
				}
				for hk, hv := range srv.HeadersTemplate {
					headers[hk] = hv
				}
				if len(headers) > 0 {
					entry["headers"] = headers
				}
			}
			entry["_meta"] = map[string]any{
				"managedBy": "external",
				"name":      srv.Name,
				"note":      "External MCP cataloged by team; authentication and permissions are enforced by the target MCP server.",
			}
			servers[srv.Slug] = entry
		}
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	_ = enc.Encode(map[string]any{"mcpServers": servers})
	return buf.String()
}

// RenderClientsGuideMarkdown renders bilingual setup instructions for Cursor, Claude Code, Codex, and Antigravity.
func RenderClientsGuideMarkdown(spaceName, namespace, publicURL string, kit *ResolvedAIKit) string {
	base := strings.TrimRight(strings.TrimSpace(publicURL), "/")
	if base == "" {
		base = "<KUBEBERTH_URL>"
	}
	var b strings.Builder
	b.WriteString("# AI 客户端装配指南 / AI Client Setup Guide\n\n")
	if spaceName != "" {
		b.WriteString(fmt.Sprintf("- **项目空间 / Space**: `%s` (`ns/%s`)\n", spaceName, namespace))
	}
	if kit != nil {
		b.WriteString(fmt.Sprintf("- **团队 AI 能力包指纹 / Kit Hash**: `%s`\n", kit.KitHash))
		b.WriteString(fmt.Sprintf("- **随包 Skills**: %d 个团队规范 Skill%s\n", len(kit.Skills), func() string {
			if spaceName != "" {
				return " + `kubeberth-space` 空间运行时 Skill"
			}
			return ""
		}()))
	}
	b.WriteString("\n## 1. 推荐：一行命令自动装配（不污染业务代码仓）\n\n")
	b.WriteString("```bash\n")
	b.WriteString("chmod +x ./install-ai-env.sh\n")
	b.WriteString("./install-ai-env.sh --client auto\n")
	b.WriteString("# 如需把纯规范 Skill 装入某个项目目录（不含任何凭据）：\n")
	b.WriteString("# ./install-ai-env.sh --client auto --scope project --project /path/to/your-repo\n")
	b.WriteString("```\n\n")
	b.WriteString("安装脚本会把私有凭据隔离到 `~/.kubeberth/`（权限 `0600`），把开放标准的 `skills/*/SKILL.md` 安装到你本机的 AI 客户端技能目录。\n\n")

	b.WriteString("## 2. 按客户端手动装配参考\n\n")
	b.WriteString("### Claude Code\n")
	b.WriteString("```bash\n")
	b.WriteString("# Skills 目录：~/.claude/skills/ 或 <repo>/.claude/skills/\n")
	b.WriteString("cp -R ./skills/* ~/.claude/skills/\n")
	b.WriteString("# 注册受控 KubeBerth MCP（先 source ~/.kubeberth/.../kubeberth.env 加载 $KB_TOKEN）：\n")
	b.WriteString(fmt.Sprintf("claude mcp add --transport http kubeberth %s/mcp --header \"Authorization: Bearer ${KB_TOKEN}\"\n", base))
	b.WriteString("```\n\n")

	b.WriteString("### Cursor\n")
	b.WriteString("- Skills：将 `skills/` 复制到 `~/.agents/skills/` 或项目 `.agents/skills/`（或使用 `./install-ai-env.sh --client cursor --project <repo>` 自动生成 `.cursor/rules/kubeberth-*.mdc`）。\n")
	b.WriteString("- MCP：参考 `mcp/mcp.template.json`，在 Cursor 设置 → MCP 中添加 `kubeberth`（`url: " + base + "/mcp`），Header 使用私有环境变量中的 Token。\n\n")

	b.WriteString("### Codex / Antigravity / OpenCode\n")
	b.WriteString("```bash\n")
	b.WriteString("# 开放 Agent Skills 标准目录：\n")
	b.WriteString("cp -R ./skills/* ~/.agents/skills/   # Antigravity / OpenCode\n")
	b.WriteString("cp -R ./skills/* ~/.codex/skills/    # Codex\n")
	b.WriteString("```\n\n")

	if kit != nil && len(kit.MCPs) > 0 {
		b.WriteString("## 3. 团队外部 MCP 与环境变量清单\n\n")
		b.WriteString("> 边界说明：以下外部 MCP 由团队统一登记下发配置模板，其实际权限与鉴权由各自目标 MCP 服务端控制。\n\n")
		for _, srv := range kit.MCPs {
			b.WriteString(fmt.Sprintf("- **%s** (`%s` · `%s`)", srv.Name, srv.Slug, srv.Transport))
			if srv.Description != "" {
				b.WriteString("：" + srv.Description)
			}
			b.WriteString("\n")
			if len(srv.EnvKeys) > 0 {
				for _, ek := range srv.EnvKeys {
					req := ""
					if ek.Required {
						req = "（必填）"
					}
					b.WriteString(fmt.Sprintf("  - 环境变量 `%s`%s：%s\n", ek.Name, req, ek.Description))
				}
			}
		}
		b.WriteString("\n")
	}

	b.WriteString("## 4. 团队规范更新后如何热同步（无需轮换 Token）\n\n")
	b.WriteString("```bash\n")
	b.WriteString("# 方式 A：使用 kubeberth CLI 增量同步\n")
	b.WriteString(fmt.Sprintf("kubeberth sync --server %s --dir ~/.agents/skills\n\n", base))
	b.WriteString("# 方式 B：登录 KubeBerth 员工自助门户 (#/portal) 下载最新「纯规则同步包」并运行 ./install-ai-env.sh\n")
	b.WriteString("```\n")
	return b.String()
}

// RenderInstallScript creates a zero-dependency POSIX/bash installer that keeps credentials strictly
// under ~/.kubeberth (0600) while installing pure-rule skills to detected AI clients.
func RenderInstallScript(spaceName, namespace, publicURL string, kit *ResolvedAIKit) string {
	ns := strings.TrimSpace(namespace)
	if ns == "" {
		ns = "team-kit"
	}
	base := strings.TrimRight(strings.TrimSpace(publicURL), "/")
	var missingEnvLines strings.Builder
	if kit != nil {
		for _, srv := range kit.MCPs {
			for _, ek := range srv.EnvKeys {
				if ek.Required && strings.TrimSpace(ek.Name) != "" {
					missingEnvLines.WriteString(fmt.Sprintf("check_env %q %q %q\n", ek.Name, srv.Slug, ek.Description))
				}
			}
		}
	}

	return fmt.Sprintf(`#!/usr/bin/env bash
set -euo pipefail

# KubeBerth AI Workspace Installer (%s)
# - Isolates private credentials under ~/.kubeberth (0600), never inside your business git repo
# - Installs open Agent Skills (skills/*/SKILL.md) to Cursor / Claude Code / Codex / Antigravity

CLIENT="auto"
SCOPE="user"
PROJECT_DIR=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --client) CLIENT="${2:-auto}"; shift 2 ;;
    --scope) SCOPE="${2:-user}"; shift 2 ;;
    --project) PROJECT_DIR="${2:-}"; shift 2 ;;
    -h|--help)
      echo "Usage: ./install-ai-env.sh [--client auto|cursor|claude|codex|antigravity|all] [--scope user|project] [--project /path/to/repo]"
      exit 0
      ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

PACK_DIR="$(cd "$(dirname "$0")" && pwd)"
SPACE_NS=%q
BASE_URL=%q
PRIVATE_DIR="${HOME}/.kubeberth/spaces/${SPACE_NS}"

install_skills_into() {
  local dest="$1"
  mkdir -p "$dest"
  for d in "${PACK_DIR}/skills/"*; do
    [ -d "$d" ] || continue
    local name
    name="$(basename "$d")"
    rm -rf "${dest}/${name}"
    cp -R "$d" "${dest}/${name}"
  done
  echo "  [skills] installed -> ${dest}"
}

install_cursor_mdc() {
  local proj="$1"
  local rules_dir="${proj}/.cursor/rules"
  mkdir -p "$rules_dir"
  for d in "${PACK_DIR}/skills/"*; do
    [ -d "$d" ] || continue
    [ -f "${d}/SKILL.md" ] || continue
    local name
    name="$(basename "$d")"
    cp "${d}/SKILL.md" "${rules_dir}/kubeberth-${name}.mdc"
  done
  echo "  [cursor] rules installed -> ${rules_dir}"
}

echo "=== KubeBerth AI Workspace Setup (${SPACE_NS}) ==="

# 1. Isolate private credentials (only when kubeconfig.yaml is bundled)
if [ -f "${PACK_DIR}/kubeconfig.yaml" ]; then
  mkdir -p "$PRIVATE_DIR"
  chmod 700 "${HOME}/.kubeberth" "${HOME}/.kubeberth/spaces" "$PRIVATE_DIR"
  cp "${PACK_DIR}/kubeconfig.yaml" "${PRIVATE_DIR}/kubeconfig.yaml"
  chmod 600 "${PRIVATE_DIR}/kubeconfig.yaml"

  RAW_TOKEN="$(awk '/^[[:space:]]*token:[[:space:]]*/ { print $2; exit }' "${PRIVATE_DIR}/kubeconfig.yaml" | tr -d '"' | tr -d "'")"
  ENV_FILE="${PRIVATE_DIR}/kubeberth.env"
  {
    echo "export KUBECONFIG=\"${PRIVATE_DIR}/kubeconfig.yaml\""
    [ -n "$BASE_URL" ] && echo "export KB_API=\"${BASE_URL}/openapi/v1\""
    [ -n "$BASE_URL" ] && echo "export KB_MCP_URL=\"${BASE_URL}/mcp\""
    [ -n "$RAW_TOKEN" ] && echo "export KB_TOKEN=\"${RAW_TOKEN}\""
  } > "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  echo "  [private] kubeconfig & env saved (0600) -> ${PRIVATE_DIR}"
fi

# 2. Save credential-free manifest & MCP template reference
mkdir -p "$PRIVATE_DIR"
[ -f "${PACK_DIR}/manifest.json" ] && cp "${PACK_DIR}/manifest.json" "${PRIVATE_DIR}/manifest.json"
[ -f "${PACK_DIR}/mcp/mcp.template.json" ] && cp "${PACK_DIR}/mcp/mcp.template.json" "${PRIVATE_DIR}/mcp.template.json"

# 3. Install pure-rule Skills
if [ -d "${PACK_DIR}/skills" ]; then
  if [ "$SCOPE" = "project" ]; then
    if [ -z "$PROJECT_DIR" ]; then
      echo "Error: --scope project requires --project /path/to/repo" >&2
      exit 1
    fi
    install_skills_into "${PROJECT_DIR}/.agents/skills"
    if [ "$CLIENT" = "claude" ] || [ "$CLIENT" = "all" ]; then
      install_skills_into "${PROJECT_DIR}/.claude/skills"
    fi
    if [ "$CLIENT" = "cursor" ] || [ "$CLIENT" = "all" ]; then
      install_cursor_mdc "$PROJECT_DIR"
    fi
  else
    case "$CLIENT" in
      claude)
        install_skills_into "${HOME}/.claude/skills"
        ;;
      codex)
        install_skills_into "${HOME}/.codex/skills"
        ;;
      cursor|antigravity)
        install_skills_into "${HOME}/.agents/skills"
        ;;
      all)
        install_skills_into "${HOME}/.agents/skills"
        install_skills_into "${HOME}/.claude/skills"
        install_skills_into "${HOME}/.codex/skills"
        ;;
      auto|*)
        install_skills_into "${HOME}/.agents/skills"
        [ -d "${HOME}/.claude" ] && install_skills_into "${HOME}/.claude/skills"
        [ -d "${HOME}/.codex" ] && install_skills_into "${HOME}/.codex/skills"
        ;;
    esac
  fi
fi

# 4. Check required env vars for external team MCPs
check_env() {
  local key="$1"
  local slug="$2"
  local desc="$3"
  if [ -z "${!key:-}" ]; then
    echo "  [env-hint] external MCP '${slug}' requires \${${key}} (${desc})"
  fi
}
%s
echo ""
echo "Done! Next steps:"
if [ -f "${PRIVATE_DIR}/kubeberth.env" ]; then
  echo "  1. Load private env in your shell:  source \"${PRIVATE_DIR}/kubeberth.env\""
  echo "  2. Verify cluster guardrail access: kubectl get pods"
  echo "  3. MCP template (credential-free):  ${PRIVATE_DIR}/mcp.template.json"
  echo "     Never commit kubeconfig.yaml or kubeberth.env to Git."
else
  echo "  1. Team Skills & MCP template synced without rotating your token."
  echo "  2. MCP template: ${PRIVATE_DIR}/mcp.template.json"
fi
`, version.Version, ns, base, missingEnvLines.String())
}

// TeamPackOptions defines inputs for building the upgraded unified AI Workspace Access Pack ZIP.
type TeamPackOptions struct {
	SpaceName      string
	Namespace      string
	PublicURL      string
	KubeconfigYAML string
	SkillZH        string
	SkillEN        string
	Kit            *ResolvedAIKit
}

// BuildTeamAIKitPackZip builds the unified Team AI Workspace Access Pack ZIP.
// Security invariant: ONLY kubeconfig.yaml contains client credentials; every other file in the ZIP
// (skills, mcp template, manifest, README, install script) is strictly credential-free.
func BuildTeamAIKitPackZip(opts TeamPackOptions) ([]byte, error) {
	kit := opts.Kit
	if kit == nil {
		kit = &ResolvedAIKit{IncludeBuiltinMCP: true}
	}
	manifest := map[string]any{
		"format":      "kubeberth-ai-kit/v1",
		"version":     version.Version,
		"generatedAt": time.Now().UTC().Format(time.RFC3339),
		"spaceName":   opts.SpaceName,
		"namespace":   opts.Namespace,
		"teamId":      kit.TeamID,
		"teamName":    kit.TeamName,
		"kitHash":     kit.KitHash,
		"skills":      kit.Summary().SkillSlugs,
		"mcps":        kit.Summary().MCPSlugs,
	}
	manifestBytes, _ := json.MarshalIndent(manifest, "", "  ")
	mcpTemplate := RenderMCPTemplateJSON(opts.PublicURL, kit)
	clientsDoc := RenderClientsGuideMarkdown(opts.SpaceName, opts.Namespace, opts.PublicURL, kit)
	installSh := RenderInstallScript(opts.SpaceName, opts.Namespace, opts.PublicURL, kit)

	readme := fmt.Sprintf(`# KubeBerth %s · AI 工作台接入包 / AI Workspace Access Pack

- **Space / 项目空间**: %s (`+"`ns/%s`"+`)
- **Team AI Kit Hash**: `+"`%s`"+` (`+"`%d`"+` Skills · `+"`%d`"+` MCPs)

## 快速开始 / Quick Start

1. 运行一键装配脚本（推荐）：
   `+"```bash\n   chmod +x ./install-ai-env.sh && ./install-ai-env.sh\n   source ~/.kubeberth/spaces/%s/kubeberth.env\n   ```"+`
2. 查看各客户端（Cursor / Claude Code / Codex / Antigravity）接入详情：`+"`mcp/clients.md`"+`。
3. 仅把 `+"`SKILL.md`"+`、`+"`skills/`"+` 和 `+"`mcp/mcp.template.json`"+` 提供给 AI 助手阅读；**严禁**将 `+"`kubeconfig.yaml`"+` 或 `+"`kubeberth.env`"+` 提交到 Git 或粘贴进对话上下文。

## 安全与传输说明 / Security & Transport

- HTTPS kubeconfig verifies the public endpoint certificate (never disable TLS verification).
- HTTP compatibility mode transmits credentials in clear text; use only on a trusted isolated network and migrate to HTTPS.
- External MCP servers listed in `+"`mcp/mcp.template.json`"+` enforce their own authentication and permissions independently of KubeBerth.
`, version.Version, opts.SpaceName, opts.Namespace, kit.KitHash, len(kit.Skills), kit.Summary().MCPCount, opts.Namespace)

	type zipEntry struct {
		Name       string
		Body       string
		Executable bool
	}
	entries := []zipEntry{
		{Name: "kubeconfig.yaml", Body: opts.KubeconfigYAML},
		{Name: "SKILL.md", Body: opts.SkillZH},
		{Name: "SKILL.en.md", Body: opts.SkillEN},
		{Name: "README.md", Body: readme},
		{Name: "manifest.json", Body: string(manifestBytes) + "\n"},
		{Name: "install-ai-env.sh", Body: installSh, Executable: true},
		{Name: "skills/kubeberth-space/SKILL.md", Body: opts.SkillZH},
		{Name: "skills/kubeberth-space/SKILL.en.md", Body: opts.SkillEN},
		{Name: "mcp/mcp.template.json", Body: mcpTemplate},
		{Name: "mcp/clients.md", Body: clientsDoc},
	}
	for _, sk := range kit.Skills {
		entries = append(entries, zipEntry{
			Name: "skills/" + sk.Slug + "/SKILL.md",
			Body: sk.Content,
		})
	}

	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, f := range entries {
		hdr := &zip.FileHeader{
			Name:   f.Name,
			Method: zip.Deflate,
		}
		if f.Executable {
			hdr.SetMode(0o755)
		} else {
			hdr.SetMode(0o644)
		}
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			return nil, err
		}
		if _, err := w.Write([]byte(f.Body)); err != nil {
			return nil, err
		}
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// BuildTeamRulesSyncZip builds a strictly credential-free ZIP containing only team Skills,
// MCP template, manifest, and install-ai-env.sh so developers can sync updated team rules
// without rotating their kubeconfig token.
func BuildTeamRulesSyncZip(publicURL string, kit *ResolvedAIKit) ([]byte, error) {
	if kit == nil {
		kit = &ResolvedAIKit{IncludeBuiltinMCP: true}
	}
	manifest := map[string]any{
		"format":      "kubeberth-ai-kit-sync/v1",
		"version":     version.Version,
		"generatedAt": time.Now().UTC().Format(time.RFC3339),
		"teamId":      kit.TeamID,
		"teamName":    kit.TeamName,
		"kitHash":     kit.KitHash,
		"skills":      kit.Summary().SkillSlugs,
		"mcps":        kit.Summary().MCPSlugs,
	}
	manifestBytes, _ := json.MarshalIndent(manifest, "", "  ")
	mcpTemplate := RenderMCPTemplateJSON(publicURL, kit)
	clientsDoc := RenderClientsGuideMarkdown("", "", publicURL, kit)
	installSh := RenderInstallScript("", "team-"+kit.TeamID, publicURL, kit)
	readme := fmt.Sprintf("# KubeBerth Team AI Kit Sync (%s)\n\nTeam: %s (`%s`)\nKit Hash: `%s`\n\nThis archive contains only team Skills and credential-free MCP templates (no kubeconfig or tokens).\nRun `./install-ai-env.sh` to refresh your local AI client skills without rotating your KubeBerth token.\n",
		version.Version, kit.TeamName, kit.TeamID, kit.KitHash)

	type zipEntry struct {
		Name       string
		Body       string
		Executable bool
	}
	entries := []zipEntry{
		{Name: "README.md", Body: readme},
		{Name: "manifest.json", Body: string(manifestBytes) + "\n"},
		{Name: "install-ai-env.sh", Body: installSh, Executable: true},
		{Name: "mcp/mcp.template.json", Body: mcpTemplate},
		{Name: "mcp/clients.md", Body: clientsDoc},
	}
	for _, sk := range kit.Skills {
		entries = append(entries, zipEntry{
			Name: "skills/" + sk.Slug + "/SKILL.md",
			Body: sk.Content,
		})
	}
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, f := range entries {
		hdr := &zip.FileHeader{
			Name:   f.Name,
			Method: zip.Deflate,
		}
		if f.Executable {
			hdr.SetMode(0o755)
		} else {
			hdr.SetMode(0o644)
		}
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			return nil, err
		}
		if _, err := w.Write([]byte(f.Body)); err != nil {
			return nil, err
		}
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// BuildTeamRulesSyncB64 returns the base64-encoded rules sync ZIP for JSON APIs.
func BuildTeamRulesSyncB64(publicURL string, kit *ResolvedAIKit) (string, error) {
	b, err := BuildTeamRulesSyncZip(publicURL, kit)
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(b), nil
}
