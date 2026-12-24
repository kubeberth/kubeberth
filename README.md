# KubeBerth

[0.1 测试版 5 · v0.1.0-beta.5](https://github.com/kubeberth/kubeberth/releases/tag/v0.1.0-beta.5)　建议先在独立开发环境试用。当前没有正式版。

**面向 AI Agent 的 Kubernetes 管控与应用交付平台**

开发者可以让 Cursor、Claude Code、Codex 等 AI Agent 在指定空间部署应用、本机自测、按规申请资源，无需交出集群管理员权限。团队统一在控制台审批高危变更与生产发布，通过密钥保险箱保护明文，并追溯经 KubeBerth 执行的每一步操作。

[官网](https://kubeberth.github.io/) · [首次部署指南](https://kubeberth.github.io/guide/first-deployment) · [快速开始](https://kubeberth.github.io/guide/quickstart) · [国内安装](https://kubeberth.github.io/guide/china-install) · [生产应用](https://kubeberth.github.io/guide/production) · [English](#english)

## 从一次受控部署开始

| 任务 | KubeBerth 怎么处理 | 如何确认结果 |
| --- | --- | --- |
| 开发者用 MCP 确认边界，通过受控的 kubectl 部署 | 按授权检查集群、命名空间、操作和工作负载限制；默认支持本地 `port-forward` 自测 | 用受限身份验证服务响应，核对操作审计 |
| 应用需要大容量数据卷或公网访问 | 越权直建被 403 拦截并返回申请路径；按配额与策略自动放行或转交人工审批 | 获批后查询原申请单，核实资源状态再继续部署 |
| 应用需要数据库密码或 API Key | 通过密钥保险箱盲引用字段名，AI 无法读取任何明文值 | 在空间「密钥保险箱」核对键名与掩码状态 |
| 团队准备上线 | 从开发空间创建不可变版本，检查差异、测试验收，再申请生产审批发布 | 核对固定摘要镜像、就绪副本和业务访问 |
| 值班人员接手生产 | 生产空间默认禁止 AI 直写；运维预览重启、扩缩容或配置恢复范围后按原因执行 | 对照审核人、快照范围和当前状态，验证业务与原卷数据 |

### 部署交给 AI Agent，谁来批准上线？

团队共用一个 Kubernetes 集群。管理员在「集群管理 → 策略与访问设置」定好规则，成员打开「我的工作空间」查看已分配的项目空间或领取个人临时沙盒，复制 MCP 配置与启动提示词就能让 AI 开始工作。涉及大额存储、公网入口或生产上线时，申请自动流入「审批中心」；上线后即便遇到故障，运维也能只恢复工作负载与服务配置，不动数据库与存储卷数据。

[![观看 KubeBerth 演示：部署交给 AI Agent，谁来批准上线？](https://kubeberth.github.io/media/kubeberth-beta3.zh.webp)](https://kubeberth.github.io/experience#demo-film)

[看中文演示 · 2:08](https://kubeberth.github.io/experience#demo-film) · [体验发布审批](https://kubeberth.github.io/#demo) · [体验故障恢复](https://kubeberth.github.io/experience#walkthrough) · [首次部署指南](https://kubeberth.github.io/guide/first-deployment)

**Beta 5 重点更新**：完成全站按钮、输入框、策略与场景反推审查并修复全部 P0/P1 问题——加固邀请注册（拦截无密码账号接管）、收紧团队管理员 `lead` 越权（禁止增删改团队/跨团队删邀请/创建 `lead`/绑定生产空间）、补齐 `/usage` 与资源池 RBAC、SSO 校验与 `canLogin` 拦截、改密/禁用登录吊销旧会话及 iframe `sandbox`；修复自动审批策略绕过（`leaseHours` 与空间环境标签），让 `SKILL.md` / MCP 工具描述实时反映真实策略并开放只读构建/就绪检查工具；修复发布抓取吞错、Helm 导出镜像同步、差异对比 `beforeYaml`、两段式与自定义环境发布通道、审计 2000 条导出与 `console` 过滤、`PortalView` 登出与自助改密、CSV 行错误展示及空间断连错误态，并通过实机 k3s 22 项守卫复测。

[示例源码](https://github.com/kubeberth/order-desk/blob/main/README.zh-CN.md) · [团队试点手册](https://kubeberth.github.io/guide/pilot) · [架构与边界](https://kubeberth.github.io/guide/architecture) · [申请资源与审批](https://kubeberth.github.io/guide/tri-color-approvals) · [处理被拦截的请求](https://kubeberth.github.io/guide/guardrail-proxy) · [版本说明](https://kubeberth.github.io/guide/changelog) · [实机验证](https://kubeberth.github.io/guide/field-test) · [路线图](./ROADMAP.md#路线图)

## 生产保护与恢复范围

- 发布通道的生产目标、明确指定的生产空间、生产集群内的空间，任一条件命中即受保护。即便与开发共用集群，也不能通过工具代理直接修改生产应用或对整个生产空间设置定时休眠。
- 管理员和运维可在预览后填写原因执行变更。团队负责人只能在本团队发起此类申请。目标已变化时需重新预览。生产发布仍需人工审批。
- 配置恢复会重新应用快照中的工作负载、服务和 ConfigMap。空快照无法恢复。数据库、卷数据、密钥、路由和发布后新增的对象需要单独处理。
- 在测试环境验证空间绑定、授权和恢复流程，涉及真实数据前先做好独立备份。详见[使用前检查](https://kubeberth.github.io/guide/compatibility)。

**管控范围**　KubeBerth 只治理经过平台的请求。管理员应隔离助手工作区中的独立集群凭据，另行配置集群权限与网络访问。任务标识用于关联同一空间、同一授权下的记录，无法单独证明是谁输入了提示。公网可达性和业务可用性要独立验证。[查看管控边界](https://kubeberth.github.io/guide/control-scope)

## 开始使用

KubeBerth 以单个 Go 二进制文件交付，内嵌中英文控制台，默认使用 SQLite，也支持 PostgreSQL 和 MySQL。发行版覆盖 Linux 和 macOS 的 AMD64、ARM64 架构。

**已有团队邀请**的成员可以直接[领取接入包并验证权限](https://kubeberth.github.io/guide/ai-workflow)。网页入口为 `/#/portal`，在「我的工作空间」即可查看已分配空间、运行状态与日志，并按两步复制 MCP 配置与 AI 启动提示词。命令行 `kubeberth login` 会在本地生成 kubeconfig、技能说明和 MCP 配置。接入文件请保存在版本控制之外。

### 管理员在本机试用

下载 [GitHub 测试版](https://github.com/kubeberth/kubeberth/releases/tag/v0.1.0-beta.5)，核对同一版本的 SHA256 校验值。安装脚本默认固定到本次测试版。国内下载、镜像源与离线方式先看[国内安装指南](https://kubeberth.github.io/guide/china-install)。

```bash
curl -fsSL https://github.com/kubeberth/kubeberth/releases/download/v0.1.0-beta.5/install.sh -o install.sh &&
(printf '%s  install.sh\n' b511838e585a0c54c517cc301a7ab3270b1e75359e8df05ea97a8fae816ed216 | if command -v sha256sum >/dev/null; then sha256sum -c -; else shasum -a 256 -c -; fi) &&
sh -n install.sh &&
mkdir -p "$HOME/.local/bin" &&
KUBEBERTH_INSTALL_DIR="$HOME/.local/bin" KUBEBERTH_VERSION=v0.1.0-beta.5 sh ./install.sh &&
"$HOME/.local/bin/kubeberth" version
export PATH="$HOME/.local/bin:$PATH"
```

示例固定安装 `v0.1.0-beta.5`。请先按[国内安装指南](https://kubeberth.github.io/guide/china-install)核对安装脚本校验值，并确认安装目录在 `PATH` 中。

先确认当前 kubeconfig 指向**开发集群**。自动接入的宿主集群会被标记为 `dev`。

```bash
kubectl config current-context
kubeberth serve --addr 127.0.0.1:8080 --public-url http://127.0.0.1:8080 \
  --kubeconfig ~/.kube/config --db-dsn ./data/kubeberth.db
```

打开[本机控制台](http://127.0.0.1:8080)创建管理员。在同一目录另开终端，运行 `kubeberth doctor --kubeconfig ~/.kube/config --db-dsn ./data/kubeberth.db` 验证数据库和集群连接。

向成员发放接入包前，请将 `--public-url` 配置为团队可访问的 HTTPS 地址，并在[管理员指南](https://kubeberth.github.io/guide/admin-handbook)中查看团队、空间模板和邀请设置。

### 其他部署方式

- [空白 Linux 主机与离线安装](https://kubeberth.github.io/guide/quickstart)提供 k3s、Gateway API、Envoy Gateway 和 systemd 引导，可先使用 `--dry-run` 预览。下载失败时可显式配置可信代理或镜像；安装器不自动选择第三方代理，详见[国内安装指南](https://kubeberth.github.io/guide/china-install)。
- [CLI 参考](https://kubeberth.github.io/reference/cli)涵盖自定义端口、TLS、外部数据库和 SQLite 备份。备份压缩包可能包含主密钥文件，请加密保存。
- 本地容器试用可执行下列命令，启动后通过控制台接入集群。

```bash
docker build -t kubeberth:local .
docker run -d --name kubeberth -p 127.0.0.1:8080:8080 -v kubeberth-data:/var/lib/kubeberth \
  kubeberth:local serve --addr :8080 --db-dsn /var/lib/kubeberth/kubeberth.db --public-url http://127.0.0.1:8080
```

## 接入、兼容与更多文档

- 空间规则作用于受控接入路径；独立集群凭据需另行管理。严格工作负载规则下的更新方式、出口策略的 CNI 要求和业务影响，先查[管控范围](https://kubeberth.github.io/guide/control-scope)。
- 向成员发放接入包前，配置团队可访问的 HTTPS 入口与匹配证书。旧接入包和 AI 技能说明不会自动更新，重新签发与客户端信任设置见[管理员指南](https://kubeberth.github.io/guide/admin-handbook)。接入文件应保存在版本控制和 AI 可读上下文之外。
- 已有集群优先直接接入，集群级 CRD 变更需单独审查。升级前备份数据库、配置和应用数据，并验证恢复步骤，详见[兼容性说明](https://kubeberth.github.io/guide/compatibility)。
- [OpenAPI / MCP](https://kubeberth.github.io/reference/openapi-mcp) · [应用发布与回滚](https://kubeberth.github.io/guide/releases) · [集群组件与插件中心](https://kubeberth.github.io/guide/plugins) · [CLI](https://kubeberth.github.io/reference/cli)

## English

**Kubernetes governance and application delivery for AI agents**

The current public beta is `v0.1.0-beta.5`. We recommend using a dedicated development environment. There is no stable release yet.

Give developers a scoped way to deploy in development with Cursor, Claude Code, or Codex, test locally via `port-forward`, request resources when blocked, and resume work after approval. Coding agents check scope with MCP and deploy via authorized `kubectl` without cluster-admin credentials. The management console lets teams review releases, keep secrets blind-referenced in the vault, inspect live runtime state, and manage production changes safely.

- If a volume or public route requires approval, direct creation returns 403 with a clear request path. Poll the same request after approval and verify the resource before continuing.
- In `v0.1.0-beta.5`, a full end-to-end audit hardened security/RBAC (blocking passwordless invite takeover, tightening team-admin scoping, enforcing RBAC on usage and pool APIs, checking `canLogin` on SSO, revoking sessions on password changes, and sandboxing legacy plugin iframes), fixed approval policy bypasses (`leaseHours` and non-dev space labels), made `SKILL.md` and MCP tool schemas reflect live policy, and resolved key UX gaps across releases, diff previews (`beforeYaml`), audit export, portal logout/password changes, and space error handling.
- A production release target, a space marked for production, or a space on a production cluster is protected. Administrators preview changes and provide a reason; team admins can request changes for their own team.
- Offline-embedded `envoy-gateway v0.1.1` and `local-registry v0.1.0` cluster components deploy without direct GitHub access, while the decoupled Plugin Center supports custom Helm repositories and local `.tgz` uploads.
- Only traffic through KubeBerth is governed. Isolate independent cluster credentials in the agent workspace. Task IDs correlate records within a grant and space; they cannot prove who authored a prompt.

### AI agents deploy to dev. Who approves production?

[![Watch the KubeBerth demo](https://kubeberth.github.io/media/kubeberth-beta3.en.webp)](https://kubeberth.github.io/en/experience#demo-film)

[Watch in English · 2:06](https://kubeberth.github.io/en/experience#demo-film) · [Review a release](https://kubeberth.github.io/en/#demo) · [Try recovery](https://kubeberth.github.io/en/experience#walkthrough) · [First deployment guide](https://kubeberth.github.io/en/guide/first-deployment)

Verified end-to-end on a live k3s cluster: Envoy Gateway bootstrap, MCP & scoped `kubectl` deploy, `port-forward` HTTP 200, four 403 guardrail blocks, blind-reference Secret Vault, red storage approval & real PVC creation, yellow temporary `HTTPRoute` serving live HTTP 200, `dev → test → prod` release promotion with pinned SHA-256 image digest, safe config snapshot rollback keeping persistent storage intact, and task-scoped audit tracing.

[Order Desk source](https://github.com/kubeberth/order-desk) · [Team pilot guide](https://kubeberth.github.io/en/guide/pilot) · [Architecture](https://kubeberth.github.io/en/guide/architecture) · [Resource approvals](https://kubeberth.github.io/en/guide/tri-color-approvals) · [Release notes](https://kubeberth.github.io/en/guide/changelog) · [Field tests](https://kubeberth.github.io/en/guide/field-test) · [Plugins](https://kubeberth.github.io/en/guide/plugins) · [Roadmap](./ROADMAP.md) · [GitHub v0.1.0-beta.5](https://github.com/kubeberth/kubeberth/releases/tag/v0.1.0-beta.5)

## License

[Apache License 2.0](./LICENSE)
