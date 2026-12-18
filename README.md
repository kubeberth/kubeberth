# KubeBerth

**面向编程智能体的 Kubernetes 管控平台**

统一管理编程智能体在 Kubernetes 中的操作权限、资源申请与应用部署。通过安全护栏、审批机制和操作审计，帮助团队掌握智能体的部署行为与资源使用情况。

- **权限管控**：限定集群与项目空间内的授权操作范围，配置工作负载引用规则。
- **资源管理**：提交和审批资源申请，查看请求量、实际用量与采样覆盖率。
- **操作审计**：通过任务标识关联变更与审批，查询已有操作记录。
- **应用交付**：通过发布通道将应用从开发推进到测试及生产，结合审批、快照和回滚管理发布。

开发者可使用 kubectl 部署和排查应用，或通过 MCP 接入 Cursor、Claude Code 等编程助手。脚本可调用 OpenAPI，团队成员也可直接在控制台手工操作。空间规则可限制工作负载引用的 Secret 和 ServiceAccount 名称。

团队可以查看谁提交了申请、谁审核、处理结果和操作记录；显式关联任务后，还可按任务查看审批与审计。资源视图按团队、空间和空间负责人展示请求量、实际 CPU/内存、采样覆盖率、PVC 申请容量及闲置线索，采样不完整时显示未知。

[官网](https://kubeberth.github.io/) · [源码](https://github.com/kubeberth/kubeberth) · [快速开始](https://kubeberth.github.io/guide/quickstart) · [国内安装指南](https://kubeberth.github.io/guide/china-install) · [CNB 正式版 v1.1.0](https://cnb.cool/kubeberth/releases/-/releases/tag/v1.1.0) · [English](#english)

## 一个例子：给测试数据库申请存储

管理员为开发空间设置了单次 10 GiB 的自动批准上限。在配额充足、存储服务可用时，开发者通过申请入口申请 5 GiB，可以自动处理；申请 20 GiB 则交给管理员审核。双方都能查看申请、审核决定与资源结果，开发者再检查数据库是否就绪。

之后，团队可以在资源视图中看这个空间申请了多少存储、Pod 实际使用多少 CPU 和内存，以及哪些卷需要排查。PVC 申请容量不是已用数据量，闲置线索也不会触发自动删除。

[观看实机演示](https://kubeberth.github.io/experience#demo-film)（受控 API 与控制台操作） · [体验审批流程](https://kubeberth.github.io/#demo) · [了解受控操作](https://kubeberth.github.io/guide/guardrail-proxy)

## v1.1.0 正式版

v1.1.0 已正式发布，是默认安装和 GitHub latest 的当前版本。此次提供空间工作负载引用限制、可选出口网络策略、显式任务审计，以及资源用量与闲置排查，并加强申请和审批的并发保护。

具体支持哪些操作、记录如何关联、资源数据如何解释，见[管控范围](https://kubeberth.github.io/guide/control-scope)；已有部署的安装、升级与恢复要求见[兼容性说明](https://kubeberth.github.io/guide/compatibility)。

## 开始使用

KubeBerth 以单个 Go 二进制文件交付，内嵌中英文控制台，默认使用 SQLite，也支持 PostgreSQL 和 MySQL。发行版覆盖 Linux 和 macOS 的 AMD64、ARM64 架构。

**已有团队邀请**的成员可以直接[领取接入包并验证权限](https://kubeberth.github.io/guide/ai-workflow)。网页入口为 `/#/portal`，MCP 配置需另行复制。命令行 `kubeberth login` 会在本地生成 kubeconfig、技能说明和 MCP 配置。接入文件请保存在版本控制之外。

### 管理员在本机试用

下载 [CNB 国内正式版](https://cnb.cool/kubeberth/releases/-/releases/tag/v1.1.0)或 [GitHub 正式版](https://github.com/kubeberth/kubeberth/releases/latest)，核对同一版本的 SHA256 校验值；也可使用下方安装脚本，默认选择 v1.1.0。国内下载与离线方式先看[国内安装指南](https://kubeberth.github.io/guide/china-install)。

```bash
curl -fsSL https://kubeberth.github.io/install.sh | sudo sh
kubeberth version
```

需要固定版本时，把安装命令中的 `sudo sh` 换成 `sudo env KUBEBERTH_VERSION=v1.1.0 sh`。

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
- [OpenAPI / MCP](https://kubeberth.github.io/reference/openapi-mcp) · [应用发布与回滚](https://kubeberth.github.io/guide/releases) · [插件](https://kubeberth.github.io/guide/plugins) · [CLI](https://kubeberth.github.io/reference/cli)

## English

**Kubernetes Governance for Coding Agents**

Unify the management of coding agents’ permissions, resource requests, and application deployment in Kubernetes. Safety guardrails, approval workflows, and operation auditing help teams understand agents’ deployment actions and resource usage.

- **Permission Control**: define authorized operations within clusters and project spaces, including workload reference rules.
- **Resource Management**: request and review resource allocations, and inspect requests, actual usage and sampling coverage.
- **Operation Auditing**: associate changes and approvals through task IDs and inspect recorded operations.
- **Application Delivery**: promote applications from development to test and production using approvals, snapshots and rollback.

Developers can use kubectl to deploy and troubleshoot applications, or connect coding assistants such as Cursor and Claude Code through MCP. Scripts can call OpenAPI, and team members can use the console directly. Space rules can restrict which Secret and ServiceAccount names workloads may reference.

Teams can review requests, reviewers, decisions and operation records. Explicit task IDs connect approvals and audit records. Resource views show requests, actual CPU/memory, sampling coverage, PVC requested capacity and idle-resource clues, grouped by team, space and space owner. Missing observations remain unknown; PVC requested capacity is not used storage, and idle clues do not trigger automatic deletion.

For example, an administrator allows storage requests up to 10 GiB to be approved automatically. With sufficient quota and available storage, a developer's request for 5 GiB can proceed automatically; 20 GiB needs review. Both can inspect the decision and resulting resource, then check whether the database is ready.

**v1.1.0 is the current stable/default release.** Download from [CNB](https://cnb.cool/kubeberth/releases/-/releases/tag/v1.1.0) or [GitHub](https://github.com/kubeberth/kubeberth/releases/latest), and verify the release checksums. Use the [China installation guide](https://kubeberth.github.io/en/guide/china-install) for domestic or offline downloads. See [Quickstart](https://kubeberth.github.io/en/guide/quickstart), [Control scope](https://kubeberth.github.io/en/guide/control-scope) and [Compatibility](https://kubeberth.github.io/en/guide/compatibility) before connecting or upgrading an existing deployment. Controlled access does not govern independent cluster credentials; egress restrictions require CNI support. Back up data and configuration and verify recovery before upgrading.

## License

[Apache License 2.0](./LICENSE)
