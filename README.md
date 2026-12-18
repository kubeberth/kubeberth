# KubeBerth

**让 AI 部署 Kubernetes 应用，权限由团队掌控。**

KubeBerth 是开源的 Kubernetes 交付与治理平台。开发者用 Cursor、Claude Code 等 AI 助手在指定的项目空间里部署应用。管理员配置权限、配额和审批条件，决定哪些资源可以自动分配、哪些发布需要人工确认。

[官网](https://kubeberth.github.io/) · [English docs](https://kubeberth.github.io/en/) · [快速开始](https://kubeberth.github.io/guide/quickstart) · [下载发行版](https://github.com/kubeberth/kubeberth/releases/latest) · [插件仓库](https://github.com/kubeberth/plugins)

## v1.1.0 已正式发布

[v1.1.0](https://github.com/kubeberth/kubeberth/releases/tag/v1.1.0) 已正式发布，默认安装和 GitHub `latest` 均指向 **v1.1.0**。正式版沿用已验收 RC 的程序；下方保留历史 RC 实测范围，本次没有新增升级验证。此次能力包括：

- **空间工作负载限制**：可分别启用 Secret、ServiceAccount 名称许可清单和禁止自动挂载；限制开启且清单为空时全部拒绝，省略账户名按 `default` 检查。禁自动挂载要求显式 `automountServiceAccountToken: false`。受控代理检查原生工作负载的完整 create/replace；严格规则启用时，PATCH（含 server-side apply）和自定义控制器写入需管理员处理。已有 Pod、外部控制器与独立集群凭据须另行核查。可选出口 NetworkPolicy 仅放行到 `kube-system` 的 TCP/UDP 53，需 CNI 支持，可能中断业务依赖；其他策略的允许规则仍会叠加，平台提交状态不等于隔离证明。
- **显式任务审计**：通过受控代理、OpenAPI/MCP 显式传递任务 ID，按空间、签发记录与任务联合查询审批和操作证据。任务名或时间接近不能自动认领操作，关联也不代表业务成功；旧记录不会自动补齐关联。
- **资源用量与闲置排查**：按团队、空间与空间负责人查看资源请求量、实际 CPU/内存与采样覆盖率、PVC 申请容量和闲置线索。请求量不是实际消耗，PVC 申请量不是已用容量；部分或缺失采样保留未知，不能填零或部分合计。负责人不等同于资源创建者，闲置线索需人工核查，不自动回收。
- **并发可靠性**：申请、审批和配额操作增加并发保护。PostgreSQL/MySQL 隔离库双 Store 回归各连续三次通过；这不是吞吐、生产高可用或数据库升级兼容性保证。

历史 v1.1.0-rc.1 在 Linux amd64 单节点 k3s 隔离实例中已验证引用/自动挂载拒绝、合规部署、出口连接允许 → 限制 → 恢复、任务查询、冻结与撤销。Round-3 真实指标覆盖 **2/2** 时与直查一致，**2/3** 时实际 CPU/内存为未知；PVC 申请容量、未挂载卷线索及本次跨版本旧任务读取也已核对。完整证据与未覆盖范围见[管控范围与验证清单](https://kubeberth.github.io/guide/control-scope)（[English](https://kubeberth.github.io/en/guide/control-scope)），不推广到其他 CNI、架构或生产高可用。

安装正式版（显式指定版本）：

```bash
curl -fsSL https://kubeberth.github.io/install.sh | sudo env KUBEBERTH_VERSION=v1.1.0 sh
kubeberth version
```

国内受限网络、可信镜像与离线安装见[专项安装指南](https://kubeberth.github.io/guide/china-install)。已有部署升级前先读[更新日志](https://kubeberth.github.io/guide/changelog)和[兼容性](https://kubeberth.github.io/guide/compatibility)，备份数据库、配置及应用数据，并在隔离副本验证恢复；上述结果不代表全版本迁移或真实集群安装/升级已验收。已有 Gateway 的集群优先直接接入，集群级 CRD 变更需单独审查；[v1.0.2 实测案例](https://kubeberth.github.io/guide/field-test)保留原版本边界，官网浏览器体验仅为模拟。

## 以 PostgreSQL 申请存储为例

开发空间开启了存储护栏，单次自动批准上限为 10 GiB。假设配额足够，存储服务可用。

1. AI 直接创建存储卷时，代理返回 403 和申请指引。
2. AI 可以通过 MCP 的 `request_storage` 或 OpenAPI 提交申请。5 GiB 可自动批准，20 GiB 交给管理员审核。
3. AI 用 `get_request_status` 查询结果。审批通过后，按返回的 `request.claimName` 挂载存储卷，检查 Pod 是否就绪。若申请被驳回，先确认原因。

[模拟一次审批](https://kubeberth.github.io/#demo) · [查看接口示例](https://kubeberth.github.io/guide/guardrail-proxy)

## 开始使用

KubeBerth 以单个 Go 二进制文件交付，内嵌中英文控制台，默认使用 SQLite，也支持 PostgreSQL 和 MySQL。发行版覆盖 Linux 和 macOS 的 AMD64、ARM64 架构。

**已有团队邀请**的成员可以直接[领取接入包并验证权限](https://kubeberth.github.io/guide/ai-workflow)。网页入口为 `/#/portal`，MCP 配置需另行复制。命令行 `kubeberth login` 会在本地生成 kubeconfig、技能说明和 MCP 配置。接入文件请保存在版本控制之外。

### 管理员在本机试用

下载[稳定版预编译文件](https://github.com/kubeberth/kubeberth/releases/latest)并核对校验值，或使用下方默认安装脚本。当前两者均选择正式版 v1.1.0，也可使用上方命令固定安装该版本。

```bash
curl -fsSL https://kubeberth.github.io/install.sh | sudo sh
kubeberth version
```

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

## 交付和治理能力

| 团队任务 | 实现方式 |
| --- | --- |
| 限定 AI 的操作范围 | [护栏代理](https://kubeberth.github.io/guide/guardrail-proxy)结合 Kubernetes Impersonation、RBAC 和空间策略检查操作，记录代理审计。独立的集群凭据需要单独管理。 |
| 安排团队接入 | 管理多个集群、团队配额和成员，支持空间模板、SSO、授权撤销与空间休眠。 |
| 让应用使用密钥 | [密钥保险箱](https://kubeberth.github.io/guide/secret-vault)提供名称和字段名供应用引用，按权限对代理日志和诊断中的匹配值脱敏。 |
| 管理存储和访问入口 | [分级审批](https://kubeberth.github.io/guide/tri-color-approvals)支持自动批准、限时预览和人工审核，基于 Gateway API 创建 HTTPRoute 或 TCPRoute。 |
| 接入 AI 和自动化脚本 | [OpenAPI v1 与 MCP](https://kubeberth.github.io/reference/openapi-mcp)提供空间信息、资源诊断、申请和构建等能力。MCP 按权限列出最多 11 个工具。 |
| 测试和生产交付 | [发布通道](https://kubeberth.github.io/guide/releases)支持清单差异、环境覆盖、生产审批、生产锁和快照回滚。请核对镜像摘要，单独安排数据库和卷数据恢复。 |
| 给客户交付应用 | 导出 Helm v3 Chart。离线环境还要准备镜像、目标配置和密钥。 |
| 按需扩展 | [插件目录](https://kubeberth.github.io/guide/plugins)提供 Envoy Gateway、Zot、Kaniko、通知和 Helm 交付能力，支持在线和本地包安装。 |

## 接入与升级注意

v1.1.0 新签发的 HTTPS kubeconfig 默认验证公开入口的证书与域名。原生 `--tls-self-signed` 可嵌入公开证书；企业 CA 或反向代理可用 `--access-pack-ca /path/to/public-ca.pem` 指定公开证书链，系统信任的代理入口可用 `--access-pack-ca system`。入口域名须匹配证书 SAN，不要使用上游集群 CA 或关闭证书验证。`login --ca-file /path/to/public-ca.pem` 仅配置本次 CLI 的信任；OpenAPI/MCP 客户端信任仍需单独配置。旧接入包不会自动更新，域名或信任变更后应重新签发，按暴露情况撤销旧凭据；HTTP 兼容入口只用于可信隔离网络。

`init-cluster` 默认监听 `127.0.0.1:8080`，可先用 `--dry-run` 查看计划，再通过本机或 SSH 隧道完成首次管理员注册。显式 `--addr :8080` 会监听所有网卡；`--public-host` 只指定输出 URL，不改变监听范围。引导会检查并复用兼容的 Gateway API CRD，发现缺项即停止，不自动覆盖已有 CRD；这不证明旧控制器与新 CRD 兼容，已有集群宜先直接接入。安装器会验证同一 Release 的唯一 SHA256 和文件头，失败保留旧程序；完整离线集群部署还需预备镜像、清单和依赖。

管理员可用 `reset-password --password-stdin` 从安全提示程序或凭据管理器的进程管道读取输入；不要把敏感值写进命令行、历史或文件，且不能与旧 `--password` 参数同时使用。成功重置会撤销目标用户的既有控制台会话。正式数据库恢复与升级先在隔离备份演练，不能将数据库可打开等同于完整迁移验收。

新生成的 SKILL 与 AI 提示仅引用环境变量名，不携带实际授权值或入口 URL；真实 kubeconfig/MCP 配置仍仅供客户端读取，应保存在版本控制及 AI 可读上下文之外。旧 SKILL 不自动改写，应重新生成并按暴露情况撤销旧授权。历史审批页缺失时间或结果时仍显示未记录；旧的同空间审计不能据时间推断审批因果，批准也不代表工作负载健康。

## License

[Apache License 2.0](./LICENSE)
