package openapi

import (
	"archive/zip"
	"bytes"
	"fmt"
	"strings"

	"github.com/kubeberth/kubeberth/cmd/kubeberth/version"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
)

type SkillContext struct {
	Cluster                *store.Cluster
	Team                   *store.Team
	Space                  *store.Space
	Member                 *store.Member
	Permissions            store.Permissions
	VaultSecrets           []k8s.VaultSecretMeta
	PluginTools            []store.PluginAITool
	TeamCustomInstructions string
	BundledSkills          []*store.AISkill
	BundledMCPs            []*store.AIMCPServer
}

// RenderSkillMarkdown generates a clean, AI-agent-ready SKILL.md (lang: "zh" or "en")
// covering local port-forward self-testing, tri-color auto-approval OpenAPI,
// Secret Vault blind reference, one-click diagnostics, and in-cluster source builds.
func RenderSkillMarkdown(sc SkillContext, lang string) string {
	approverName, approverContact := approverInfo(sc.Team)
	teamName := sc.Space.TeamName
	if sc.Team != nil && sc.Team.Name != "" {
		teamName = sc.Team.Name
	}
	if lang != "en" {
		if strings.EqualFold(strings.TrimSpace(teamName), "Default Team") {
			teamName = "默认团队"
		}
		if strings.EqualFold(strings.TrimSpace(approverName), "Platform Admin") {
			approverName = "平台管理员"
		}
		if strings.HasPrefix(strings.ToLower(strings.TrimSpace(approverContact)), "contact platform administrator") {
			approverContact = "请在控制台联系平台管理员"
		}
	}
	gwName := strings.TrimSpace(sc.Cluster.PoolConfig.GatewayPlugin)
	if gwName == "" || gwName == "none" {
		if lang == "en" {
			gwName = "not configured (use kubectl port-forward for local testing)"
		} else {
			gwName = "未启用（开发自测请使用 kubectl port-forward）"
		}
	}
	reg := "$KB_REGISTRY"
	if sc.Space.RegistryURL == "" {
		reg = ""
	}
	if reg == "" {
		if lang == "en" {
			reg = "(not bound — ask cluster admin to bind a Container Registry if pushing custom images)"
		} else {
			reg = "(暂未绑定私有镜像仓，如需构建推送镜像请联系管理员绑定)"
		}
	}
	safeRepoURL, safeRepoBranch := store.SafeSourceRepoForDisplay(sc.Space.SourceRef, sc.Space.SourceBranch)
	effectiveBranch := safeRepoBranch
	if effectiveBranch == "" {
		effectiveBranch = "main"
	}
	var repoContextEN, repoContextZH, buildGuidanceEN, buildGuidanceZH string
	buildGitURL := "https://github.com/org/repo.git"
	buildGitRef := "main"
	imagePathHintEN := "`$KB_REGISTRY/<app-name>:<tag>` (built and pushed by the cluster)"
	imagePathHintZH := "`$KB_REGISTRY/<应用名>:<标签>`（由集群构建并推送）"
	if safeRepoURL != "" {
		buildGitURL = safeRepoURL
		buildGitRef = effectiveBranch
		repoContextEN = fmt.Sprintf("`%s` (branch: `%s`, non-sensitive metadata only)", safeRepoURL, effectiveBranch)
		repoContextZH = fmt.Sprintf("`%s`（分支: `%s`，仅含非敏感仓库信息）", safeRepoURL, effectiveBranch)
		buildGuidanceEN = fmt.Sprintf("Commit changes cleanly and push to `%s` (`%s`) before triggering the build. Omitting `gitUrl` or `gitRef` reuses this Space's bound repo and branch (an explicit different repo defaults `gitRef` to `main`). Never embed Git tokens or credentials in URLs or Skill files. Image path: %s.", safeRepoURL, effectiveBranch, imagePathHintEN)
		buildGuidanceZH = fmt.Sprintf("请先按规范提交并推送代码至 `%s`（分支 `%s`），再触发构建。省略 `gitUrl` 或 `gitRef` 时默认复用当前空间绑定的仓库与分支（显式指定其他仓库时默认分支为 `main`，不继承原空间分支）。禁止在仓库地址或 Skill 中携带任何凭据。镜像路径：%s。", safeRepoURL, effectiveBranch, imagePathHintZH)
	} else {
		repoContextEN = "(not bound — optional; pass `gitUrl` and `gitRef` when triggering source builds)"
		repoContextZH = "(暂未绑定 — 可选；发起源码构建时按需传入 `gitUrl` 与 `gitRef`)"
		buildGuidanceEN = fmt.Sprintf("Commit changes cleanly and push to your Git HTTPS repo before triggering the build. Never embed Git tokens or credentials in URLs or Skill files. Image path: %s.", imagePathHintEN)
		buildGuidanceZH = fmt.Sprintf("请先按规范提交并推送代码至 Git HTTPS 仓库，再触发构建。禁止在仓库地址或 Skill 中携带任何凭据。镜像路径：%s。", imagePathHintZH)
	}
	baseDomain := sc.Cluster.PoolConfig.BaseDomain
	if baseDomain == "" {
		baseDomain = "dev.local"
	}
	quotaSummary := formatQuota(sc.Space.Quota, lang)
	defCPU := sc.Cluster.PoolConfig.DefaultContainerCPU
	if defCPU == "" {
		defCPU = "500m"
	}
	defMem := sc.Cluster.PoolConfig.DefaultContainerMemory
	if defMem == "" {
		defMem = "512Mi"
	}
	autoMaxGi := sc.Cluster.PoolConfig.ApprovalPolicy.AutoApproveStorageMaxGi
	autoHTTP := sc.Cluster.PoolConfig.ApprovalPolicy.AutoApproveDevHTTPRoute
	manualNonDev := sc.Cluster.PoolConfig.ApprovalPolicy.RequireManualForNonDev
	leaseHrs := sc.Cluster.PoolConfig.ApprovalPolicy.DefaultLeaseHours
	if leaseHrs <= 0 {
		leaseHrs = 24
	}
	isDevCluster := strings.EqualFold(sc.Cluster.Env, "dev") || strings.EqualFold(sc.Cluster.Env, "development")
	isDevSpace := sc.Space.Environment == "" || strings.EqualFold(sc.Space.Environment, "dev") || strings.EqualFold(sc.Space.Environment, "development") || sc.Space.Environment == "开发"
	isProtected := store.ProductionEnv(sc.Cluster.Env) || store.ProductionEnv(sc.Space.Environment) || sc.Space.Frozen
	autoEligible := !isProtected && (!manualNonDev || (isDevCluster && isDevSpace))
	var policySummaryEN, policySummaryZH, storageCommentEN, storageCommentZH string
	if !autoEligible {
		policySummaryEN = "Manual approval required for all storage, route, and quota requests in this space."
		policySummaryZH = "当前空间受保护或非开发环境，所有存储、路由与配额申请均需人工审批。"
		storageCommentEN = "# B. Request Storage Volume (manual approval required)"
		storageCommentZH = "# B. 申请持久化存储卷（当前空间需人工审批）"
	} else {
		var partsEN, partsZH []string
		if autoMaxGi > 0 {
			partsEN = append(partsEN, fmt.Sprintf("Green (storage ≤ %dGi auto-approved)", autoMaxGi))
			partsZH = append(partsZH, fmt.Sprintf("绿灯（存储 ≤ %dGi 自动批）", autoMaxGi))
			storageCommentEN = fmt.Sprintf("# B. Request Storage Volume (auto-approved if ≤ %dGi and within quota)", autoMaxGi)
			storageCommentZH = fmt.Sprintf("# B. 申请持久化存储卷（≤ %dGi 且未超配额时自动批，否则转人工审批）", autoMaxGi)
		} else {
			partsEN = append(partsEN, "Storage: manual approval")
			partsZH = append(partsZH, "存储：人工审批")
			storageCommentEN = "# B. Request Storage Volume (manual approval required)"
			storageCommentZH = "# B. 申请持久化存储卷（需人工审批）"
		}
		if autoHTTP && gwName != "not configured (use kubectl port-forward for local testing)" && gwName != "未启用（开发自测请使用 kubectl port-forward）" {
			partsEN = append(partsEN, fmt.Sprintf("HTTP route: auto-approved if healthy / Yellow TTL %dh if unready or leased", leaseHrs))
			partsZH = append(partsZH, fmt.Sprintf("合规 HTTP 路由：健康服务自动批 / 未就绪或限时租约 %dh", leaseHrs))
		} else {
			partsEN = append(partsEN, "HTTP route: manual approval")
			partsZH = append(partsZH, "HTTP 路由：人工审批")
		}
		partsEN = append(partsEN, "Red (TCP / custom domain / quota: manual approval)")
		partsZH = append(partsZH, "红灯（TCP / 自定义域名 / 配额：人工审批）")
		policySummaryEN = strings.Join(partsEN, " · ")
		policySummaryZH = strings.Join(partsZH, " · ")
	}

	var vaultBlock strings.Builder
	if len(sc.VaultSecrets) > 0 {
		for _, vs := range sc.VaultSecrets {
			vaultBlock.WriteString(fmt.Sprintf("- `%s` → keys: `%s`\n", vs.Name, strings.Join(vs.Keys, "`, `")))
		}
	} else {
		if lang == "en" {
			vaultBlock.WriteString("- (No Vault Secrets yet — query `GET $KB_API/secrets` anytime)\n")
		} else {
			vaultBlock.WriteString("- （暂未录入密钥，随时可调用 `GET $KB_API/secrets` 查询最新可用密钥名）\n")
		}
	}

	var b strings.Builder
	if lang == "en" {
		b.WriteString(fmt.Sprintf(`---
name: kubeberth-%s
description: KubeBerth %s Kubernetes deployment, tri-color infrastructure self-service, Secret Vault & diagnostics skill for space %s (%s).
---

# KubeBerth AI Deployment Skill

You are deploying into a KubeBerth-managed Kubernetes **Project Space**.
Use the operator-configured Kubernetes/MCP clients and follow the rules below.
Never open, read, print, copy or upload kubeconfig.yaml, mcp.json, client credentials, or environment values. These files are for trusted clients only; do not put them into AI context. The operator must supply KUBECONFIG, KB_API and KB_TOKEN privately outside AI-readable files. Use their environment variable references without inspecting their values.

## 1. Space & Cluster Context
- **User**: %s (%s) · **Team**: %s
- **Approver**: %s (%s)
- **Target Cluster**: %s (%s, %s, arch: `+"`%s`"+`)
- **Authorized Namespace**: `+"`%s`"+` (strictly scoped)
- **Space Quota**: %s (Default Container LimitRange: CPU `+"`%s`"+`, Memory `+"`%s`"+`)
- **Container Registry**: `+"`%s`"+`
- **Source Repository**: %s
- **Gateway API Base Domain**: `+"`*.%s`"+` (Active Gateway: `+"`%s`"+`)
- **Tri-Color Auto-Approval**: %s

## 2. Quick Setup & Local Self-Testing
`+"```bash"+`
: "${KUBECONFIG:?KUBECONFIG must be configured privately by the operator}"
: "${KB_API:?KB_API must be configured privately by the operator}"
: "${KB_TOKEN:?KB_TOKEN must be configured privately by the operator}"

kubectl get pods -n %s
# Test ClusterIP Services locally without external exposure approval:
kubectl port-forward -n %s svc/<your-service> 18080:80
`+"```"+`

## 3. Secret Vault (Blind Reference — Zero Plaintext Leak)
Never ask for or inspect plaintext Secret values. Mount available Vault Secrets via `+"`secretKeyRef`"+`:
%s
`+"```bash"+`
curl -sS -H "Authorization: Bearer $KB_TOKEN" "$KB_API/secrets"
`+"```"+`

## 4. Infrastructure Self-Service OpenAPI (Storage / Gateway API Route / Quota)
Do NOT directly create, update, patch, rewrite, or delete `+"`Ingress`"+`/`+"`IngressClass`"+` (always prohibited even when optional guardrails are off). Also do NOT directly create `+"`PersistentVolumeClaim`"+`, `+"`HTTPRoute`"+`, `+"`TCPRoute`"+`, `+"`NodePort`"+`, or `+"`hostPath`"+`, and do NOT delete PVCs/StatefulSets. Submit access intent only (`+"`type:\"route\"`"+`) without selecting a specific gateway; the platform maps it to Gateway API `+"`HTTPRoute`"+`/`+"`TCPRoute`"+` by policy.
`+"```bash"+`
# A. Inspect Space, Quota, Vault Secrets & Allocated Resources
curl -sS -H "Authorization: Bearer $KB_TOKEN" "$KB_API/space"

%s
curl -sS -X POST "$KB_API/requests" -H "Authorization: Bearer $KB_TOKEN" -H "Content-Type: application/json" \
  -d '{"type":"storage","volumeName":"app-data","size":"5Gi","reason":"Database storage"}'

# C. Request Gateway API HTTP Route (add "leaseHours":24 for Yellow temporary preview)
curl -sS -X POST "$KB_API/requests" -H "Authorization: Bearer $KB_TOKEN" -H "Content-Type: application/json" \
  -d '{"type":"route","protocol":"http","serviceName":"my-app","servicePort":80,"subdomain":"my-app","reason":"HTTP preview"}'

# D. Request Gateway API TCP Route (Red approval, requires TCPRoute CRD)
curl -sS -X POST "$KB_API/requests" -H "Authorization: Bearer $KB_TOKEN" -H "Content-Type: application/json" \
  -d '{"type":"route","protocol":"tcp","serviceName":"my-db","servicePort":5432,"reason":"TCP debugging"}'

# E. Poll Status
curl -sS -H "Authorization: Bearer $KB_TOKEN" "$KB_API/requests/<REQUEST_ID>"
`+"```"+`
If `+"`status == \"pending\"`"+`, tell the user the `+"`requestId`"+` and approver contact (**%s — %s**), then resume after approval.

## 5. One-Click AI Diagnostics & In-Cluster Source Build (No Local Docker!)
%s
`+"```bash"+`
# One-click Space Diagnostics (unhealthy Pods, last 50 log lines, Warning Events, hints)
curl -sS -H "Authorization: Bearer $KB_TOKEN" "$KB_API/space/diagnose"

# Trigger In-Cluster Source Build (Kaniko builds native %s image & pushes to Space Registry)
curl -sS -X POST "$KB_API/builds" -H "Authorization: Bearer $KB_TOKEN" -H "Content-Type: application/json" \
  -d '{"appName":"my-app","gitUrl":"%s","gitRef":"%s","dockerfilePath":"Dockerfile"}'
`+"```"+`
`,
			sc.Space.Namespace, version.Version, sc.Space.Name, sc.Space.Namespace,
			sc.Member.DisplayName, sc.Member.Username, teamName,
			approverName, approverContact,
			sc.Cluster.Name, sc.Cluster.Env, sc.Cluster.K8sVersion, sc.Cluster.Arch,
			sc.Space.Namespace,
			quotaSummary, defCPU, defMem,
			reg,
			repoContextEN,
			baseDomain, gwName,
			policySummaryEN,
			sc.Space.Namespace, sc.Space.Namespace,
			vaultBlock.String(),
			storageCommentEN,
			approverName, approverContact,
			buildGuidanceEN,
			sc.Cluster.Arch,
			buildGitURL,
			buildGitRef,
		))
	} else {
		b.WriteString(fmt.Sprintf(`---
name: kubeberth-%s
description: KubeBerth %s 项目空间 %s (%s) 的部署规范、三色自助审批、密钥保险箱盲引用与一键诊断技能。
---

# KubeBerth AI 部署技能指南 (SKILL)

你正在向由 **KubeBerth** 治理的 Kubernetes **项目空间** 中部署应用。
请使用管理员已配置的 Kubernetes/MCP 客户端，遵循下方安全与自助申请规范。
禁止打开、读取、打印、复制或上传 kubeconfig.yaml、mcp.json、客户端凭据以及环境变量实际值。这些配置仅供可信客户端使用，不得加入 AI 上下文。管理员应在 AI 可读文件之外安全配置 KUBECONFIG、KB_API 和 KB_TOKEN；只使用环境变量引用，勿检查其内容。

## 1. 空间与集群上下文
- **使用者**: %s (%s) · **团队**: %s
- **审批联系人**: %s (%s)
- **目标集群**: %s (%s, %s, 架构: `+"`%s`"+`)
- **授权命名空间**: `+"`%s`"+` (严格限定在此命名空间内操作)
- **空间配额**: %s（容器默认 LimitRange: CPU `+"`%s`"+`, 内存 `+"`%s`"+`）
- **绑定镜像仓库**: `+"`%s`"+`
- **关联源码仓库**: %s
- **Gateway API 基础域名**: `+"`*.%s`"+`（当前网关: `+"`%s`"+`）
- **审批规则**: %s

## 2. 快速开始与本机自测
`+"```bash"+`
: "${KUBECONFIG:?KUBECONFIG must be configured privately by the operator}"
: "${KB_API:?KB_API must be configured privately by the operator}"
: "${KB_TOKEN:?KB_TOKEN must be configured privately by the operator}"

kubectl get pods -n %s
# 先以 ClusterIP 启动服务，通过 port-forward 映射本机自测（不占外部入口、无需审批）：
kubectl port-forward -n %s svc/<你的服务名> 18080:80
`+"```"+`

## 3. 密钥保险箱（盲引用 · 绝不读取明文密钥）
为防止密钥泄露给外部大模型，禁止直接 `+"`kubectl get secret -o yaml`"+`。请查询可用 Secret 名称与字段 Key，并通过 `+"`valueFrom.secretKeyRef`"+` 注入容器环境变量：
%s
`+"```bash"+`
curl -sS -H "Authorization: Bearer $KB_TOKEN" "$KB_API/secrets"
`+"```"+`

## 4. 基础设施自助申请 OpenAPI（存储 / Gateway API 路由 / 配额扩容）
**绝对禁止**通过 `+"`kubectl`"+` 直接创建、更新、改写或删除 `+"`Ingress`"+`/`+"`IngressClass`"+`（即使关闭可选护栏也始终拒绝）。同时**禁止直接创建** `+"`PVC`"+`、`+"`HTTPRoute/TCPRoute`"+`、`+"`NodePort`"+` 或 `+"`hostPath`"+`，**禁止删除 PVC / StatefulSet**。外部访问统一只提交访问意图（`+"`type:\"route\"`"+`），不要指定具体网关或 IngressClass，由平台按策略映射为 Gateway API `+"`HTTPRoute`"+`/`+"`TCPRoute`"+`。
`+"```bash"+`
# A. 查询空间配额、密钥列表、绑定镜像仓与已分配存储/路由
curl -sS -H "Authorization: Bearer $KB_TOKEN" "$KB_API/space"

%s
curl -sS -X POST "$KB_API/requests" -H "Authorization: Bearer $KB_TOKEN" -H "Content-Type: application/json" \
  -d '{"type":"storage","volumeName":"app-data","size":"5Gi","reason":"业务数据持久化存储"}'

# C. 申请 Gateway API HTTP 域名路由（传 "leaseHours":24 可走黄灯临时预览租约）
curl -sS -X POST "$KB_API/requests" -H "Authorization: Bearer $KB_TOKEN" -H "Content-Type: application/json" \
  -d '{"type":"route","protocol":"http","serviceName":"my-app","servicePort":80,"subdomain":"my-app","reason":"团队联调与预览"}'

# D. 申请 Gateway API TCP 端口路由（红灯人工审批，需集群安装 TCPRoute CRD）
curl -sS -X POST "$KB_API/requests" -H "Authorization: Bearer $KB_TOKEN" -H "Content-Type: application/json" \
  -d '{"type":"route","protocol":"tcp","serviceName":"my-db","servicePort":5432,"reason":"联调数据库 TCP 访问"}'

# E. 查询审批状态
curl -sS -H "Authorization: Bearer $KB_TOKEN" "$KB_API/requests/<REQUEST_ID>"
`+"```"+`
若返回 `+"`status == \"pending\"`"+`（红灯人工审批），请立刻告知使用者申请单号并联系 **%s（%s）** 审批，获批后再轮询继续部署。

## 5. 一键排障诊断 & 免本地 Docker 集群内源码构建
%s
`+"```bash"+`
# 一键诊断空间内所有异常 Pod（聚合近 50 行崩溃日志、Warning 事件与通俗根因提示）
curl -sS -H "Authorization: Bearer $KB_TOKEN" "$KB_API/space/diagnose"

# 免本地 Docker 触发集群内源码构建（自动构建匹配 %s 架构的镜像并推送到空间镜像仓）
curl -sS -X POST "$KB_API/builds" -H "Authorization: Bearer $KB_TOKEN" -H "Content-Type: application/json" \
  -d '{"appName":"my-app","gitUrl":"%s","gitRef":"%s","dockerfilePath":"Dockerfile"}'
`+"```"+`
`,
			sc.Space.Namespace, version.Version, sc.Space.Name, sc.Space.Namespace,
			sc.Member.DisplayName, sc.Member.Username, teamName,
			approverName, approverContact,
			sc.Cluster.Name, sc.Cluster.Env, sc.Cluster.K8sVersion, sc.Cluster.Arch,
			sc.Space.Namespace,
			quotaSummary, defCPU, defMem,
			reg,
			repoContextZH,
			baseDomain, gwName,
			policySummaryZH,
			sc.Space.Namespace, sc.Space.Namespace,
			vaultBlock.String(),
			storageCommentZH,
			approverName, approverContact,
			buildGuidanceZH,
			sc.Cluster.Arch,
			buildGitURL,
			buildGitRef,
		))
	}

	if len(sc.PluginTools) > 0 {
		if lang == "en" {
			b.WriteString("\n## 6. Additional Plugin Capabilities\n")
		} else {
			b.WriteString("\n## 6. 扩展插件能力\n")
		}
		for _, tool := range sc.PluginTools {
			method := tool.Method
			if method == "" {
				method = "POST"
			}
			path := tool.Path
			if !strings.HasPrefix(path, "/") || strings.HasPrefix(path, "//") || strings.ContainsAny(path, "?#") {
				path = "$KB_PLUGIN_PATH"
			}
			b.WriteString(fmt.Sprintf("- **%s** (`%s %s`): %s\n", tool.Name, method, path, tool.Description))
		}
	}

	if strings.TrimSpace(sc.TeamCustomInstructions) != "" || len(sc.BundledSkills) > 0 || len(sc.BundledMCPs) > 0 {
		if lang == "en" {
			b.WriteString("\n## 7. Team AI Kit Conventions & Bundled Skills / MCP\n")
		} else {
			b.WriteString("\n## 7. 团队规范约定与随包 Skill / MCP\n")
		}
		if instr := strings.TrimSpace(sc.TeamCustomInstructions); instr != "" {
			if lang == "en" {
				b.WriteString("\n### Team Instructions\n")
			} else {
				b.WriteString("\n### 团队补充约定\n")
			}
			b.WriteString(instr + "\n")
		}
		if len(sc.BundledSkills) > 0 {
			if lang == "en" {
				b.WriteString("\n### Bundled Team Skills (installed in `skills/`)\n")
			} else {
				b.WriteString("\n### 随包团队 Skills（已打包于 `skills/` 目录，请严格遵循）\n")
			}
			for _, sk := range sc.BundledSkills {
				b.WriteString(fmt.Sprintf("- **`%s`** (%s · v%s): %s\n", sk.Slug, sk.Name, sk.Version, sk.Description))
			}
		}
		if len(sc.BundledMCPs) > 0 {
			if lang == "en" {
				b.WriteString("\n### Additional Team MCP Servers (see `mcp/mcp.template.json`; enforced by external servers)\n")
			} else {
				b.WriteString("\n### 团队登记的外部 MCP（详见 `mcp/mcp.template.json`，由目标服务端独立鉴权）\n")
			}
			for _, srv := range sc.BundledMCPs {
				b.WriteString(fmt.Sprintf("- **`%s`** (%s · `%s`): %s\n", srv.Slug, srv.Name, srv.Transport, srv.Description))
			}
		}
	}

	return b.String()
}

func BuildAccessPackZip(spaceName, namespace, kubeconfigYAML, skillZH, skillEN string) ([]byte, error) {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	files := []struct {
		Name string
		Body string
	}{
		{Name: "kubeconfig.yaml", Body: kubeconfigYAML},
		{Name: "SKILL.md", Body: skillZH},
		{Name: "SKILL.en.md", Body: skillEN},
		{Name: "README.txt", Body: fmt.Sprintf(
			"KubeBerth %s AI Access Pack\nSpace: %s (Namespace: %s)\n\n1. Run: export KUBECONFIG=$(pwd)/kubeconfig.yaml\n2. Give only SKILL.md (Chinese) or SKILL.en.md (English) to your AI coding assistant. Never give it kubeconfig.yaml, mcp.json, credential values, or the entire access pack. Privately configure KUBECONFIG, KB_API and KB_TOKEN for trusted clients outside AI-readable files.\n3. Use KubeBerth OpenAPI or MCP tools for Storage, Gateway API routes, Secret Vault blind ref, Diagnostics & In-Cluster Source Builds.\n\nTransport: HTTPS kubeconfigs verify the endpoint certificate. Embedded CA trust applies to kubectl only; install the public CA in your AI/MCP client trust store if needed. Never disable verification. HTTP compatibility mode sends credentials in clear text, including a credential-bearing proxy URL: use only on a trusted isolated network and switch to HTTPS. Keep all pack files private. Existing packs are unchanged; reissue them to adopt certificate verification.\n",
			version.Version, spaceName, namespace,
		)},
	}
	for _, f := range files {
		w, err := zw.Create(f.Name)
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

func formatQuota(q store.ResourceQuotaSpec, lang string) string {
	var parts []string
	if q.CPULimit != "" {
		parts = append(parts, "CPU ≤ "+q.CPULimit)
	}
	if q.MemoryLimit != "" {
		parts = append(parts, "Memory ≤ "+q.MemoryLimit)
	}
	if q.StorageLimit != "" {
		parts = append(parts, "Storage ≤ "+q.StorageLimit)
	}
	if q.MaxPods > 0 {
		parts = append(parts, fmt.Sprintf("Pods ≤ %d", q.MaxPods))
	}
	if len(parts) == 0 {
		if lang == "en" {
			return "unlimited"
		}
		return "未限制"
	}
	return strings.Join(parts, ", ")
}
