# KubeBerth

**面向 AI 编程助手的 Kubernetes 操作治理与应用交付平台**

开发者可以用本地编程助手更新测试应用、申请存储并检查部署结果。管理员决定哪个团队能操作哪些空间、哪些请求需要人工审批，生产变更由人复核。开发工具无需持有集群管理员凭据。

[官网](https://kubeberth.github.io/) · [快速开始](https://kubeberth.github.io/guide/quickstart) · [国内安装](https://kubeberth.github.io/guide/china-install) · [生产应用](https://kubeberth.github.io/guide/production) · [English](#english)

## 从一次受控部署开始

| 任务 | KubeBerth 怎么处理 | 如何确认结果 |
| --- | --- | --- |
| 开发者通过 MCP、kubectl 或 OpenAPI 部署 | 按授权检查集群、命名空间、操作和工作负载限制 | 用受限身份查看实例，核对操作审计 |
| 助手需要一块数据盘 | 直接创建受限时返回申请路径。按配额及策略自动处理或交给人工审批 | 用申请编号查询卷名，挂载后确认绑定和服务响应 |
| 团队准备上线 | 从开发空间创建版本，检查差异、测试验收，再申请生产发布 | 核对实际镜像、就绪副本和业务访问 |
| 值班人员接手生产 | 在控制台预览滚动重启、调整副本或恢复范围，填写原因并按权限执行 | 对照审核人、操作结果和当前状态，验证实际服务 |

在开发空间，若单次自动审批上限是 10 GiB，且配额充足、存储可供应，申请 5 GiB 可由策略自动处理，20 GiB 则需要审核。审批通过后，采用延迟绑定的卷可能仍在等第一个工作负载。工作台只提示需要关注的事项，申请容量、实际 CPU 和内存、采样覆盖率在资源管理里查看。

[查看实机演示](https://kubeberth.github.io/experience#demo-film) · [模拟审批流程](https://kubeberth.github.io/#demo) · [处理被拦截的请求](https://kubeberth.github.io/guide/guardrail-proxy)

## v1.2.0 的生产保护与升级

- 发布通道的生产目标、明确指定的生产空间、生产集群内的空间，任一条件命中即受保护。即便与开发共用集群，也不能通过工具代理直接修改生产应用或对整个生产空间设置定时休眠。
- 管理员和运维可在预览后填写原因执行变更。团队负责人只能在本团队发起此类申请。目标已变化时需重新预览。生产发布仍需人工审批。
- 配置恢复会重新应用快照中的工作负载、服务和 ConfigMap。空快照无法恢复。数据库、卷数据、密钥、路由和发布后新增的对象需要单独处理。
- 升级前备份数据并核对生产绑定和现有授权。旧版未完成的生产发布申请缺少变更校验信息，需要驳回后重新提交。详见[升级检查](https://kubeberth.github.io/guide/compatibility)。

**管控范围**　KubeBerth 只治理经过平台的请求。管理员应隔离助手工作区中的独立集群凭据，另行配置集群权限与网络访问。任务标识用于关联同一空间、同一授权下的记录，无法单独证明是谁输入了提示。公网可达性和业务可用性要独立验证。[查看管控边界](https://kubeberth.github.io/guide/control-scope)

## 开始使用

KubeBerth 以单个 Go 二进制文件交付，内嵌中英文控制台，默认使用 SQLite，也支持 PostgreSQL 和 MySQL。发行版覆盖 Linux 和 macOS 的 AMD64、ARM64 架构。

**已有团队邀请**的成员可以直接[领取接入包并验证权限](https://kubeberth.github.io/guide/ai-workflow)。网页入口为 `/#/portal`，MCP 配置需另行复制。命令行 `kubeberth login` 会在本地生成 kubeconfig、技能说明和 MCP 配置。接入文件请保存在版本控制之外。

### 管理员在本机试用

下载 [CNB 国内发行](https://cnb.cool/kubeberth/releases/-/releases)或 [GitHub 正式版](https://github.com/kubeberth/kubeberth/releases/tag/v1.2.0)，核对同一版本的 SHA256 校验值。下方安装脚本默认跟随稳定版。国内下载与离线方式先看[国内安装指南](https://kubeberth.github.io/guide/china-install)。

```bash
curl -fsSL https://kubeberth.github.io/install.sh -o install.sh
sh -n install.sh
mkdir -p "$HOME/.local/bin"
KUBEBERTH_INSTALL_DIR="$HOME/.local/bin" KUBEBERTH_VERSION=v1.2.0 sh ./install.sh
export PATH="$HOME/.local/bin:$PATH"
kubeberth version
```

示例固定安装 v1.2.0。请先按[安装指南](https://kubeberth.github.io/guide/china-install)核对安装脚本校验值，并确认安装目录在 PATH 中。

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

**Kubernetes governance for coding agents**

Give developers a scoped way to deploy in development, request resources and resume work after approval. A coding assistant can use MCP, kubectl or OpenAPI without holding cluster administrator credentials. The management console lets people review releases, inspect runtime state and manage production changes.

- If direct storage creation is blocked, request a managed volume. Poll the request, mount the approved claim, then verify binding and application health.
- In v1.2.0, a production release target, a space marked for production or a space on a production cluster is protected. Administrators and operators preview changes and provide a reason. Team leads can request changes for their own team.
- Recheck production mappings and existing grants before upgrading. Reject and resubmit pending production releases from earlier versions. Configuration restores exclude persistent data, databases, secrets and routes.
- Only traffic through KubeBerth is governed. Isolate independent cluster credentials in the agent workspace. Task IDs correlate records within a grant and space. They cannot prove who authored a prompt.

[Get started](https://kubeberth.github.io/en/guide/quickstart) · [Production operations](https://kubeberth.github.io/en/guide/production) · [Control scope](https://kubeberth.github.io/en/guide/control-scope) · [Upgrades](https://kubeberth.github.io/en/guide/compatibility) · [GitHub v1.2.0](https://github.com/kubeberth/kubeberth/releases/tag/v1.2.0) · [CNB mirror](https://cnb.cool/kubeberth/releases/-/releases)

## License

[Apache License 2.0](./LICENSE)
