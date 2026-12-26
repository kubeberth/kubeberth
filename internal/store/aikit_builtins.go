package store

import (
	"context"
	"time"
)

// BuiltinAISkills returns KubeBerth's 6 curated cloud-native engineering skills seeded on startup.
// They follow the open Agent Skills SKILL.md standard so Cursor, Claude Code, Codex, and Antigravity
// can load them natively out of the box.
func BuiltinAISkills() []*AISkill {
	now := time.Now().UTC()
	return []*AISkill{
		{
			ID:          "builtin-dockerfile-production-ready",
			Slug:        "dockerfile-production-ready",
			Name:        "生产级 Dockerfile 规范",
			Description: "多阶段构建、非 root 运行、固定基础镜像版本（禁 :latest）、最小运行镜像与层缓存优化。",
			Category:    "container",
			Version:     "1.0.0",
			Scope:       "builtin",
			SourceType:  "builtin",
			Tags:        []string{"docker", "image", "security", "multi-stage"},
			Enabled:     true,
			CreatedBy:   "kubeberth",
			CreatedAt:   now,
			UpdatedAt:   now,
			Content: `---
name: dockerfile-production-ready
description: Write minimal, reproducible, non-root multi-stage Dockerfiles suitable for Kubernetes delivery.
---

# 生产级 Dockerfile 规范

在编写或修改任何 ` + "`Dockerfile`" + ` 时，必须遵守以下基线：

1. **禁止使用 ` + "`:latest`" + `**：基础镜像必须锁定到明确的次版本或摘要（如 ` + "`golang:1.25-alpine`" + `、` + "`node:22-alpine`" + `、` + "`distroless/static:nonroot`" + `），避免开发/测试/生产环境构建漂移。
2. **必须采用多阶段构建（Multi-stage Build）**：构建期工具链（gcc、npm、maven、go compiler）不得进入最终运行镜像。
3. **非 root 用户运行**：在最终阶段创建并切换至非 root 用户（如 ` + "`USER 65532:65532`" + ` 或 ` + "`USER appuser`" + `），不要依赖容器 root 权限。
4. **先拷贝依赖清单再利用缓存**：先 ` + "`COPY go.mod go.sum`" + ` / ` + "`package.json package-lock.json`" + ` 并安装依赖，再拷贝业务源码。
5. **配置 ` + "`.dockerignore`" + `**：排除 ` + "`.git`" + `、` + "`node_modules`" + `、` + "`.env*`" + `、本地密钥与测试产物，禁止把凭据打进镜像层。
6. **尊重目标集群架构**：先调用 KubeBerth MCP ` + "`get_space_context`" + ` 确认集群 CPU 架构（` + "`amd64`" + ` / ` + "`arm64`" + `），构建与基础镜像必须匹配目标架构。
`,
		},
		{
			ID:          "builtin-k8s-workload-standards",
			Slug:        "k8s-workload-standards",
			Name:        "K8s 工作负载与探针规范",
			Description: "强制 requests/limits、存活与就绪探针、优雅停机与反亲和，杜绝裸 Pod 和 hostPath 越权。",
			Category:    "k8s",
			Version:     "1.0.0",
			Scope:       "builtin",
			SourceType:  "builtin",
			Tags:        []string{"kubernetes", "probes", "resources", "reliability"},
			Enabled:     true,
			CreatedBy:   "kubeberth",
			CreatedAt:   now,
			UpdatedAt:   now,
			Content: `---
name: k8s-workload-standards
description: Author Kubernetes Deployment, StatefulSet, Job, and Service manifests with production-safe probes, resource bounds, and graceful shutdown.
---

# K8s 工作负载与探针规范

在项目空间内生成或变更 Kubernetes 清单时，必须遵守以下规范：

1. **必须声明 ` + "`resources.requests`" + ` 与 ` + "`resources.limits`" + `**：所有业务容器必须设置合理的 CPU/内存请求与上限，避免因空间 LimitRange 或 OOMKill 导致启动失败。
2. **HTTP/RPC 服务必须配置探针**：
   - ` + "`readinessProbe`" + `：仅检查本进程能否接流量，决定 Service 是否把请求路由到该 Pod；
   - ` + "`livenessProbe`" + `：检查进程是否死锁，避免把下游 DB 短暂抖动放进 liveness 导致雪崩重启；
   - 启动较慢服务增加 ` + "`startupProbe`" + `。
3. **优雅停机**：设置 ` + "`terminationGracePeriodSeconds: 30`" + `（或按业务调整），并在应用层监听 ` + "`SIGTERM`" + ` 排空在途请求。
4. **禁止越权配置**：严禁使用 ` + "`hostPath`" + `、` + "`hostNetwork`" + `、` + "`privileged: true`" + `；有状态数据必须通过 KubeBerth ` + "`request_storage`" + ` 申请受管 PVC，公网访问必须走 ` + "`request_route`" + `。
5. **标准标签**：工作负载与 Service 统一打上 ` + "`app.kubernetes.io/name`" + ` 与 ` + "`app.kubernetes.io/part-of`" + `，便于拓扑图自动关联与流量排查。
`,
		},
		{
			ID:          "builtin-secret-and-config-hygiene",
			Slug:        "secret-and-config-hygiene",
			Name:        "配置与密钥安全规范",
			Description: "严禁明文密钥入库或写入 ConfigMap，统一使用 KubeBerth 密钥保险箱 secretKeyRef 盲引用。",
			Category:    "security",
			Version:     "1.0.0",
			Scope:       "builtin",
			SourceType:  "builtin",
			Tags:        []string{"secret", "vault", "configmap", "security"},
			Enabled:     true,
			CreatedBy:   "kubeberth",
			CreatedAt:   now,
			UpdatedAt:   now,
			Content: `---
name: secret-and-config-hygiene
description: Enforce zero-plaintext secret hygiene using KubeBerth Secret Vault blind references and strict ConfigMap separation.
---

# 配置与密钥安全规范

1. **配置与密钥严格分流**：
   - 非敏感参数（端口、超时、开关、下游 Service 名）放入 ` + "`ConfigMap`" + `；
   - 任何密码、数据库 DSN、API Key、JWT Secret、私钥、Token **严禁**写入源码、Dockerfile、ConfigMap 或环境变量明文字段。
2. **使用 KubeBerth 盲引用**：
   - 先调用 MCP ` + "`list_vault_secrets`" + ` 获取当前空间已有 Secret 名称和键名（不暴露明文值）；
   - 在工作负载中通过 ` + "`env[].valueFrom.secretKeyRef`" + ` 或 ` + "`envFrom[].secretRef`" + ` 引用；
   - 若缺失所需密钥，提示团队负责人或运维在 KubeBerth 控制台「密钥保险箱」中录入后再部署。
3. **跨环境密钥隔离**：开发/测试/生产应使用同名或通过发布通道 ` + "`vaultSecretMap`" + ` 映射的不同 Secret 实例，严禁把生产凭据填进开发空间。
4. **日志防泄露**：严禁把完整连接串、` + "`Authorization`" + ` 请求头或环境变量全量打印到日志。
`,
		},
		{
			ID:          "builtin-safe-db-migration",
			Slug:        "safe-db-migration",
			Name:        "安全数据库迁移规范",
			Description: "兼容滚动升级与一键回滚的 Expand & Contract 变更规范，防止锁表和破坏性删列。",
			Category:    "security",
			Version:     "1.0.0",
			Scope:       "builtin",
			SourceType:  "builtin",
			Tags:        []string{"database", "migration", "rollback", "zero-downtime"},
			Enabled:     true,
			CreatedBy:   "kubeberth",
			CreatedAt:   now,
			UpdatedAt:   now,
			Content: `---
name: safe-db-migration
description: Design backward-compatible, idempotent database schema migrations that survive rolling upgrades and instant rollbacks.
---

# 安全数据库迁移规范

KubeBerth 发布回滚可恢复应用配置与镜像版本，但数据库 Schema 变更不可逆，因此必须遵守 **先扩后缩（Expand & Contract）** 原则：

1. **单次发布禁止破坏性变更**：不得在同一次升级里直接 ` + "`DROP COLUMN`" + `、` + "`DROP TABLE`" + ` 或修改既有列类型，否则新旧 Pod 并存期或生产回滚会直接报错。
2. **拆成两阶段上线**：
   - 阶段 A（扩）：新增可空列 / 默认值列、双写兼容、新旧代码均可正常运行；
   - 阶段 B（缩）：确认生产稳定且无需回滚到旧版本后，再在下一版本清理废弃列。
3. **迁移脚本必须幂等**：迁移 Job 支持重复执行不报错（如 ` + "`CREATE TABLE IF NOT EXISTS`" + `、版本号锁表检查）。
4. **避免长时间锁表**：大表加索引使用在线 DDL（PostgreSQL ` + "`CREATE INDEX CONCURRENTLY`" + ` / MySQL ` + "`ALGORITHM=INPLACE, LOCK=NONE`" + `）。
5. **显式标注迁移风险**：包含数据库迁移的版本在 KubeBerth 切版本时务必在发布说明里注明变更脚本与回退兼容策略。
`,
		},
		{
			ID:          "builtin-service-observability-basics",
			Slug:        "service-observability-basics",
			Name:        "服务健康与可观测规范",
			Description: "统一 /healthz、/readyz、结构化 JSON 日志与 Request-ID 透传，让 AI 诊断一眼定位根因。",
			Category:    "backend",
			Version:     "1.0.0",
			Scope:       "builtin",
			SourceType:  "builtin",
			Tags:        []string{"logging", "healthz", "tracing", "observability"},
			Enabled:     true,
			CreatedBy:   "kubeberth",
			CreatedAt:   now,
			UpdatedAt:   now,
			Content: `---
name: service-observability-basics
description: Standardize health endpoints, structured stdout logging, and request ID propagation for fast AI and operator troubleshooting.
---

# 服务健康与可观测规范

1. **统一健康检查端点**：
   - ` + "`GET /healthz`" + `：仅返回进程存活状态（HTTP 200），不强依赖外部中间件；
   - ` + "`GET /readyz`" + `：验证必要配置与关键连接就绪后再返回 200，用于 ` + "`readinessProbe`" + `。
2. **日志输出到 stdout/stderr**：禁止仅写容器内本地文件；采用单行结构化日志（含 ` + "`ts`" + `、` + "`level`" + `、` + "`service`" + `、` + "`request_id`" + `、` + "`msg`" + `、` + "`err`" + `），便于 ` + "`kubectl logs`" + ` 和 ` + "`diagnose_space`" + ` 快速提取根因。
3. **启动日志明确关键信息**：进程启动后打印监听端口、版本号与关键非敏感配置摘要（如上游服务地址），失败时输出可读错误码并以非零码退出。
4. **透传请求追踪头**：下游 HTTP/gRPC 调用透传 ` + "`X-Request-ID`" + ` / ` + "`traceparent`" + `，便于跨微服务排查链路超时。
`,
		},
		{
			ID:          "builtin-microservice-delivery-checklist",
			Slug:        "microservice-delivery-checklist",
			Name:        "交付前自检清单",
			Description: "每次在开发空间跑通后，通过 KubeBerth MCP 执行交付体检与诊断，确保满足切版本晋级标准。",
			Category:    "k8s",
			Version:     "1.0.0",
			Scope:       "builtin",
			SourceType:  "builtin",
			Tags:        []string{"delivery", "readiness", "diagnose", "release"},
			Enabled:     true,
			CreatedBy:   "kubeberth",
			CreatedAt:   now,
			UpdatedAt:   now,
			Content: `---
name: microservice-delivery-checklist
description: Run KubeBerth delivery readiness and diagnostics checks before handing off a Dev Space for release cutting and QA verification.
---

# 交付前自检清单

在通知团队负责人「开发空间已就绪、可以切版本推测试」之前，AI 必须完成以下闭环检查：

1. **检查运行态**：调用 MCP ` + "`inspect_space_resources`" + ` 确认所有 Deployment / StatefulSet 副本数达到 Ready，Service 均有可用 Endpoints。
2. **执行一键诊断**：调用 MCP ` + "`diagnose_space`" + `，确保无 ` + "`CrashLoopBackOff`" + `、` + "`ImagePullBackOff`" + `、` + "`OOMKilled`" + `、` + "`Pending`" + ` Pod 或未解决的 Warning Event。
3. **运行交付体检**：调用 MCP ` + "`check_delivery_readiness`" + `，逐项消除：
   - 使用 ` + "`:latest`" + ` 镜像标签；
   - 缺少资源限额或就绪探针；
   - 有状态服务未挂持久化卷；
   - 未通过审批或未绑定完成的 PVC / Route 申请。
4. **输出清晰交付摘要**：向开发者汇报本次变更涉及的工作负载、镜像版本（含 tag/digest）、新增的配置/密钥引用及自测验证结果，便于直接填入版本发布说明。
`,
		},
	}
}

// DefaultTeamSkillIDs returns the built-in skills bound by default for teams that haven't customized their AI Kit yet.
func DefaultTeamSkillIDs() []string {
	return []string{
		"builtin-dockerfile-production-ready",
		"builtin-k8s-workload-standards",
		"builtin-secret-and-config-hygiene",
		"builtin-microservice-delivery-checklist",
	}
}

// EnsureBuiltinAISkills seeds any missing built-in skills idempotently without clobbering existing records.
func EnsureBuiltinAISkills(ctx context.Context, repo Repository) error {
	_, err := EnsureAndListBuiltinAISkills(ctx, repo)
	return err
}

// EnsureAndListBuiltinAISkills ensures all built-in skills exist and returns the full skill list
// in a single store round-trip whenever all built-ins are already seeded.
func EnsureAndListBuiltinAISkills(ctx context.Context, repo Repository) ([]*AISkill, error) {
	if repo == nil {
		return []*AISkill{}, nil
	}
	existing, err := repo.ListAISkills(ctx)
	if err != nil {
		return nil, err
	}
	byID := make(map[string]bool, len(existing))
	for _, sk := range existing {
		byID[sk.ID] = true
	}
	created := false
	for _, sk := range BuiltinAISkills() {
		if byID[sk.ID] {
			continue
		}
		if err := repo.CreateAISkill(ctx, sk); err != nil && err != ErrConflict {
			return nil, err
		}
		created = true
	}
	if !created {
		return existing, nil
	}
	return repo.ListAISkills(ctx)
}
