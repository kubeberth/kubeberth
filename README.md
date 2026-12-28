# KubeBerth

> ## 独立预览版：`v0.1.2-beta.1`（稳定版 `latest` 仍为 [`v0.1.1`](https://github.com/kubeberth/kubeberth/releases/tag/v0.1.1)）
>
> **仅限全新 Ubuntu Linux / systemd 测试机试用，不覆盖旧平台。** 下方主文档仍对应稳定版 `v0.1.1`，本段仅适用于预览版 `v0.1.2-beta.1`（尚未完成 Ubuntu 完整安装实测，不承诺安装时长）。支持在确认后接入已有集群；云主机处于 NAT 环境时可能仅识别到内网地址，可在安装时通过 `--public-host HOST` 指定可达地址。
>
> **安全警告**：预览安装器创建的 `kubeberth.service` 默认以 **HTTP `0.0.0.0:8080`** 监听，**仅限受控网络下测试**；**无默认密码、无注册口令**，任何能访问该端口的人都可抢先注册首位管理员。**运行前务必自行将访问来源限制为本人或可信内网，禁止公网无保护暴露**（安装器不会修改云安全组，也不会安装网关）。
>
> ### 目标 Linux 服务器下载并校验后运行
>
> - **国内（CNB，`--cn`）**：
>   ```sh
>   (umask 077; f=$(mktemp /tmp/kb-install.XXXXXX.sh) && trap 'rm -f "$f"' EXIT && curl -qfsSL --proto '=https' --proto-redir '=https' https://cnb.cool/kubeberth/releases/-/releases/download/v0.1.2-beta.1/install.sh -o "$f" && printf '%s  %s\n' 'c80e7f3c0c088e3dbfeb48a27eb8afc6ea18ffb221fc340b980474ba9fbe0b97' "$f" | (command -v sha256sum >/dev/null && sha256sum -c - || shasum -a 256 -c -) && sudo bash "$f" --cn)
>   ```
> - **国际（GitHub，不传 `--cn`）**：
>   ```sh
>   (umask 077; f=$(mktemp /tmp/kb-install.XXXXXX.sh) && trap 'rm -f "$f"' EXIT && curl -qfsSL --proto '=https' --proto-redir '=https' https://github.com/kubeberth/kubeberth/releases/download/v0.1.2-beta.1/install.sh -o "$f" && printf '%s  %s\n' 'c80e7f3c0c088e3dbfeb48a27eb8afc6ea18ffb221fc340b980474ba9fbe0b97' "$f" | (command -v sha256sum >/dev/null && sha256sum -c - || shasum -a 256 -c -) && sudo bash "$f")
>   ```
>
> ### 交互流程与显式参数
>
> - 无显式模式参数时通过 `/dev/tty` 交互（非交互终端直接拒绝）：先探测现有 RKE2 / K3s / kubeadm / 受信任静态 `kubeconfig` 并请确认；未检测到集群时选择 `1` 新建轻量单机 K3s 或 `2` 仅安装平台控制面（独立部署后可在控制台接入多集群）。
> - **三选一互斥参数**：`--only-control-plane`（仅控制面）、`--with-cluster`（全新单机 K3s，不装网关）、`--kubeconfig PATH`（仅接受 `root` 拥有、非组/其他可写、无 `exec`/`auth-provider` 插件的静态绝对路径配置）。可另传 `--public-host HOST` 覆盖通告地址。
> - 若已存在 `/usr/local/bin/kubeberth`、`/var/lib/kubeberth` 或 `kubeberth.service`（`--with-cluster` 另检查 K3s/RKE2/kubeadm 残留与 `8080`/`6443`/`10250` 端口），安装器直接退出并拒绝覆盖。
>
> ---

当前稳定版：[v0.1.1](https://github.com/kubeberth/kubeberth/releases/tag/v0.1.1)（安装反馈补丁版，保留显式 `KUBEBERTH_VERSION=v0.1.0` 兼容）。

**面向 AI Agent 的 Kubernetes 管控与应用交付平台**

KubeBerth 帮助研发与运维团队把 Cursor、Claude Code、Codex 等 AI Agent 纳入统一的 Kubernetes 治理边界：开发者在受控开发空间内通过 MCP 与受限 `kubectl` 部署和本机自测，无需交出集群管理员权限；高危资源与生产变更走审批与审计；团队通过不可变版本通道完成从开发、测试到生产的可控发布与安全回滚。

[官网](https://kubeberth.github.io/) · [首次部署指南](https://kubeberth.github.io/guide/first-deployment) · [快速开始](https://kubeberth.github.io/guide/quickstart) · [国内安装](https://kubeberth.github.io/guide/china-install) · [生产应用](https://kubeberth.github.io/guide/production) · [English](#english)

## 为谁解决什么问题

| 角色 | 典型痛点 | 常用能力 | 控制台入口 |
| --- | --- | --- | --- |
| **平台管理员 / 运维** (`admin` / `ops`) | 既想让团队用 AI 提速，又不能发集群 `cluster-admin` 凭据；生产变更与配额缺少统一闸门 | 接入集群、配置团队总预算与安全护栏、维护全局资源/集群组件/共享镜像仓库与扩展、审批高危资源与生产上线、执行生产变更预览与回滚 | 管理控制台（`#/overview`、`集群管理`、`团队与权限`、`审批中心`、`平台设置`） |
| **团队管理员** (`lead`) | 跨环境维护开发/测试/生产空间成本高，希望自主推进日常迭代但不误碰生产底线 | 在本团队预算内建空间、管理本团队成员与 AI 接入包、维护非生产空间工作负载与源码构建、打包不可变版本、推进测试与标记验收、**提交**生产发布或生产变更审批（不可直发生产或修改生产绑定） | 管理控制台（`#/overview`、`项目空间`、`版本发布`、`团队与权限`、`审批中心`） |
| **普通成员** (`dev` / `qa` / `pm`) | 需要快速拿到安全的开发沙盒与 AI 配置，又不想被复杂集群运维界面干扰 | 登录即进入个人入口，查看已授权空间状态与日志、按模板自助领取临时沙盒、复制/下载 AI 接入包（MCP、技能说明与受控 `kubeconfig`），以及**只读查看**本团队已部署测试/生产版本的访问地址；开发部署通过受控 AI 代理执行，控制台不提供直接写入、源码构建、发版或审批操作 | 我的工作空间（`#/portal`） |

> 支持**一人多团队、按团队独立角色**：同一账号可在 A 团队担任 `lead`、在 B 团队担任 `dev`，管理视角仅覆盖本人担任 `lead` 的团队，参与团队通过「我的工作空间」和各自团队的 AI Token 隔离使用。

## 界面预览（示例数据）

以下截图为 `v0.1.0-beta.6` 时期示例数据界面，展示成员入口与版本发布通道视图。

### 成员首页：我的工作空间

普通成员登录后直达「我的工作空间」（`/#/portal`），集中查看本人授权的开发空间、领取受限沙盒、获取团队 AI 接入包（MCP 与受控 `kubeconfig`），并只读查看当前可体验的已部署版本链接。

![KubeBerth 成员首页「我的工作空间」：展示已授权开发空间、AI 接入包与只读可体验版本（beta.6 · 示例数据）](./docs/images/workspace-zh.webp)

### 版本发布：三阶段通道详情

团队管理员与平台管理员在「版本发布」中围绕不可变版本推进 `开发 → 测试 → 生产`：区分当前已就绪的线上版本与发布中/待审批候选版本，支持发布前差异对比、配额预检、居中实时滚动进度观测与安全回滚。

![KubeBerth 版本发布通道详情：展示当前线上版本、发布中或待处理候选版本与开发到生产三阶段状态（beta.6 · 示例数据）](./docs/images/releases-zh.webp)

> 正式界面演示（`v0.1.0` · 隔离示例数据 · 无旁白，自带中英字幕）：[观看中文演示](https://kubeberth.github.io/experience#demo-film) · [交互演示](https://kubeberth.github.io/#demo) · [多角色演练](https://kubeberth.github.io/experience#walkthrough)

## 主要使用路径

1. **平台初始化与基础设施收口（平台管理员）**
   - 在 **集群管理** 统一维护 `概况`、`用量与配额`、`存储卷`、`访问入口` 与 `集群组件`（网关检测、默认网关及内置离线 Zot 仓库安装均在此完成）。
   - 在侧栏底部 **平台设置** 统一维护 `镜像仓库`（平台共享仓库接入）与 `扩展`（可选 Helm 扩展与离线 `.tgz` 导入）。
   - 在 **审批中心 → 通知渠道** 配置飞书、钉钉、企业微信等审批通知，在 **团队与权限** 设定团队总预算、成员角色、邀请链接与团队级 Skill/MCP 接入包。
2. **团队空间、受控 AI 开发与资源申请（团队管理员 + 普通成员）**
   - 团队管理员在 **项目空间** 创建开发/测试空间（受团队总预算与命名空间 K8s `ResourceQuota` / `LimitRange` 双层约束），可按「概览与拓扑 / 工作负载 / 网络与访问 / 存储与配置 / 安全与治理」维护 15 类 K8s 资源，并在开发空间触发「从源码构建」或绑定平台镜像仓库。
   - 普通成员进入 **我的工作空间**（`/#/portal`）获取受控 `kubeconfig`、MCP 配置与启动提示词，通过 AI Agent 在授权开发空间内迭代并用 `port-forward` 本机自测；若触发大容量存储卷、公网路由等护栏规则，平台返回 `403` 与规范申请路径，按配额策略自动放行或转入 **审批中心**。
   - 应用所需数据库密码与 API Key 存入空间 **密钥保险箱** 盲引用，AI 无法读取明文值。
3. **不可变版本发布、审批上线与安全回滚（团队管理员 + 平台管理员）**
   - 团队管理员在 **版本发布** 从开发空间打包不可变快照（捕获 ServiceAccount、ConfigMap、Service、迁移 Job、Deployment、StatefulSet、引用 PVC、CronJob、HPA、PDB、Ingress、NetworkPolicy、HTTPRoute），结合环境覆写（EnvOverlay）预览差异并推送测试、完成验收后提交生产审批。
   - 平台管理员在 **审批中心** 核对差异与配额预检结果后放行上线；生产升级前自动留存快照，故障时可按历史版本或上线前快照回滚，所有操作可按空间与来源在 **操作审计** 追溯。

## 安全安装与快速体验

KubeBerth 以单个 Go 二进制文件交付，内嵌中英文控制台，默认使用 SQLite，也支持 PostgreSQL 和 MySQL。发行版覆盖 Linux 和 macOS 的 AMD64、ARM64 架构。

**已有团队邀请**的成员可直接[领取接入包并验证权限](https://kubeberth.github.io/guide/ai-workflow)。网页入口为 `/#/portal`，命令行 `kubeberth login` 会在本地生成 `kubeconfig`、技能说明和 MCP 配置。接入文件请保存在版本控制和 AI 通用可读目录之外。

### 管理员在本机安装（v0.1.1）

下载稳定版 [v0.1.1](https://github.com/kubeberth/kubeberth/releases/tag/v0.1.1) 并核对同一版本的 SHA256 校验值。**GitHub Releases 为官方主源**，国内下载源：[CNB `v0.1.1` 发行页](https://cnb.cool/kubeberth/releases/-/releases/tag/v0.1.1)（下载前请核对同版本附件与 SHA256 校验和）；**不提供自动升级**，受限网络可按[国内安装指南](https://kubeberth.github.io/guide/china-install)走可信镜像、HTTPS 代理或离线目录安装。

> **v0.1.1 修复与验证边界**：
> - 安装脚本输出带引号的绝对路径及临时 `export PATH` 提示（不改 profile），区分已有集群 `serve` 与空白主机 `init-cluster --dry-run`。
> - `doctor` 缺失数据库时不建库、不建目录；`init-cluster --dry-run` 默认不选网关、步骤编号随参数动态连续生成并提示回环与 SSH 转发。
> - 已按[空白主机指南](https://kubeberth.github.io/guide/quickstart#empty-host)完成 Ubuntu 24.04 AMD64 国内源安装，[查看实测](https://kubeberth.github.io/guide/field-test#v0-1-1)；需安装旧版时可显式指定 `KUBEBERTH_VERSION=v0.1.0` 并核对对应脚本与校验和。

```bash
curl -fsSL https://github.com/kubeberth/kubeberth/releases/download/v0.1.1/install.sh -o install.sh &&
(printf '%s  install.sh\n' a2b34a1dcea1dc982fea0078e09a1c9391059740c74ca6f1973b74645a21b253 | if command -v sha256sum >/dev/null; then sha256sum -c -; else shasum -a 256 -c -; fi) &&
sh -n install.sh &&
mkdir -p "$HOME/.local/bin" &&
KUBEBERTH_INSTALL_DIR="$HOME/.local/bin" KUBEBERTH_VERSION=v0.1.1 sh ./install.sh &&
"$HOME/.local/bin/kubeberth" version
export PATH="$HOME/.local/bin:$PATH"
```

示例固定安装 `v0.1.1`（如需回退上一版可显式传 `KUBEBERTH_VERSION=v0.1.0` 并使用对应 `v0.1.0` 脚本与校验和）。请先按[国内安装指南](https://kubeberth.github.io/guide/china-install)核对安装脚本校验值，并确认安装目录在 `PATH` 中。

先确认当前 `kubeconfig` 指向**开发集群**（macOS 推荐使用 OrbStack 一键启用内置 Kubernetes：`orbctl config set k8s.enable true && orbctl stop && orbctl start`，自带 `local-path` 默认存储类）。自动接入的宿主集群会被标记为 `dev`。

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
- 本地容器试用可执行下列命令，启动后通过控制台接入集群：

```bash
docker build -t kubeberth:local .
docker run -d --name kubeberth -p 127.0.0.1:8080:8080 -v kubeberth-data:/var/lib/kubeberth \
  kubeberth:local serve --addr :8080 --db-dsn /var/lib/kubeberth/kubeberth.db --public-url http://127.0.0.1:8080
```

## 交付与安全边界

- **生产保护与就绪判定**：发布通道的生产目标、明确指定的生产空间或生产集群内的空间，任一条件命中即受保护，禁止通过工具代理直接写入或定时休眠。生产发布使用 `deploying` 中间态，仅当目标工作负载新版本 Pod 全部就绪（或纯配置变更）时才转为线上 `deployed`；部分就绪（如 `0/2`、`1/2`）不会标为已上线，触发 `FailedCreate`（含配额超限）或超时将由服务端后台自动收敛为 `failed`。回滚处于 `deploying` 或失败时，原线上版本状态保持不变。
- **配额预检与阻断**：平台空间配额与集群 `ResourceQuota` 按 `limits` 与 `requests` 分别核对现存保留负载与目标变更；超额时在发布与审批阶段返回 `409 Conflict` 阻断，集群不可达或预检失败不会静默降级为成功。集群外手工创建的裸 Pod 或自定义 CRD Pod 不在静态预检统计范围内，但执行期触发 K8s `ResourceQuota` 拦截时仍会收敛为失败。
- **恢复范围与数据安全**：配置恢复会重新应用快照中的工作负载、服务和 ConfigMap；空快照无法恢复。升级、版本回滚与快照恢复均不会删除或覆写已有 PVC 数据卷、密钥保险箱内容或外部数据库数据，相关数据与发布后新增对象需单独备份和治理。
- **角色与权限边界**：普通成员（`dev` / `qa` / `pm`）使用 `/#/portal`，日常开发部署通过受控 AI 接入包与代理执行，不在控制台直接修改工作负载、触发源码构建、点击测试验收或审批发版；门户中可只读查看本团队已部署的测试与生产访问地址。
- **管控范围**：KubeBerth 只治理经过平台的请求。管理员应隔离助手工作区中的独立集群凭据，另行配置集群权限与网络访问。任务标识用于关联同一空间、同一授权下的记录，无法单独证明是谁输入了提示。公网可达性与业务可用性需在目标环境独立验证。
- **v0.1.0 功能边界与限制**：
  - **仓库连接（无新增菜单 · 代码归团队、绑定归空间）**：复用 `#/pools/registries` 为 **平台设置 → 仓库连接**（含 **镜像仓库** / **源码仓库** `?section=source`）。管理员按团队登记无凭据 HTTPS Git 地址，**登记不等于授权、托管或自动拉取**。空间独立保存绑定（支持跳过、选用本团队登记项或手填；切换团队或取消选用会清空源自预填的内容，移除登记不影响已有空间）。
  - **三条交付路径与严格边界**：① **已有镜像直接部署**；② **集群构建（试用）**（已有 HTTPS Git → 推送到绑定仓库，无托管 Git）；③ **外部构建**（本地/CI 推送）。控制台、OpenAPI 与 MCP（`start_source_build` 仅必填 `appName`）共用校验：已绑定仓库时，显式或自动生成的镜像目标**必须位于空间所选仓库与目录前缀下**（拒绝跨仓、跨目录与凭据）；省略 `gitUrl` 复用绑定仓库；省略 `gitRef` 且同仓库继承项目分支，**显式换仓库默认 `main`**（前端未手改分支时自动切换）。
  - **解绑与删除保护**：切换匿名仓库、解绑或修改仓库地址会清空旧 `registrySecret` 关联（**不删除集群现有 Secret**）；同步新凭据失败返回 `502` 并保留原绑定；`registryId` 与 `registryUrl` 冲突返回 `400`。删除仍被引用的仓库、团队或卸载 `cleanupK8s=true` 的 Zot 返回 `409`；显式传入不存在的 `registryId` 返回 `404` 且零集群写入。
  - **网关仅限内置 Traefik / Envoy 与适用边界**：仅在集群内运行的服务**无需网关**；需要对外 URL 必须准备 Gateway / `HTTPRoute`（已有网关可复用，切换默认需显式操作，历史 `Ingress` 仅只读查看）。内置组件清单与独立历史插件仓不同，**以主程序内置版为准**；**不建议安装历史 Envoy `0.1.0`**。内置 **Traefik `v3.8.3`**（插件包 `0.1.0`，需已有 Gateway API `v1.7` Standard，禁用 Dashboard/Ingress/CRD provider）；内置 **Envoy Gateway `v1.10.1`**（插件包 `0.1.2`，配套 Gateway API `v1.6.1` 含 `safe-upgrades` 准入策略，检测到 `v1.7+` 直接阻止写入）。**禁止降级 CRD 或撤销 `safe-upgrades`**。`init-cluster` 默认不自动安装 Envoy Gateway，需按需显式勾选。
  - **Envoy 代理镜像核对要求**：**控制器离线可安装不等于 Envoy 代理镜像可拉取**。启用前须核对**所有节点**对 tag 与 digest 两种引用的可达性；缺失时先验证内容摘要一致再补登记。
  - **源码构建（Kaniko · 试用）与内置镜像仓库（Zot · 试用）**：**正式环境推荐接入已有且可从每个集群节点拉取的镜像仓库**。内置 Zot 仅作为**受控内网、单租户试用选项**（当前仅 AMD64、默认未配置认证及 HTTPS，不能直接作为多租户或生产仓库使用）。Kaniko 源码构建同样标注为试用：**不保证私有 Git 登录、语言依赖下载或任意环境离线构建**；不保证国内加速渠道、网络可达性或自动升级。

## 深入指南、兼容与文档

- 已有集群优先直接接入，集群级 CRD 变更需单独审查；升级前请备份数据库、配置与应用数据并验证恢复步骤，详见[使用前检查与兼容性说明](https://kubeberth.github.io/guide/compatibility)与[管控边界](https://kubeberth.github.io/guide/control-scope)。
- 旧接入包和 AI 技能说明不会自动更新，重新签发与客户端信任设置见[管理员指南](https://kubeberth.github.io/guide/admin-handbook)。
- 仓库内专项手册：[多团队与双层配额治理](./docs/TEAMS_AND_QUOTA_GOVERNANCE.md) · [运维资源全纳管与发布/回滚原理](./docs/OPS_AND_RELEASES_GUIDE.md) · [12 微服务全链路场景演练](./docs/SCENARIO_WALKTHROUGH.md) · [插件开发与去中心化分发](./docs/PLUGIN_DEVELOPMENT.md) · [路线图](./ROADMAP.md#路线图)
- 官网与示例：[示例源码 (Order Desk)](https://github.com/kubeberth/order-desk/blob/main/README.zh-CN.md) · [OpenAPI / MCP](https://kubeberth.github.io/reference/openapi-mcp) · [应用发布与回滚](https://kubeberth.github.io/guide/releases) · [集群组件与扩展](https://kubeberth.github.io/guide/plugins) · [CLI 参考](https://kubeberth.github.io/reference/cli)

---

## English

**Kubernetes governance and application delivery for AI agents**

Current stable release: [v0.1.1](https://github.com/kubeberth/kubeberth/releases/tag/v0.1.1) (install-feedback patch; explicit `KUBEBERTH_VERSION=v0.1.0` remains supported).

KubeBerth gives engineering and operations teams a controlled way to use Cursor, Claude Code, or Codex with Kubernetes. Developers inspect boundaries via MCP and deploy to scoped dev spaces with authorized `kubectl` and local `port-forward`—without cluster-admin credentials. High-risk resources and production changes go through approvals, blind-referenced secrets, and audit trails, while releases move through immutable `dev → test → prod` tracks with safe rollback.

### Who It Is For & Role Boundaries

| Role | Primary Workflow | Entry |
| --- | --- | --- |
| **Platform Admin / Ops** (`admin` / `ops`) | Connect clusters, set team budgets and guardrails, manage cluster resources/components (`Clusters`), shared registries & optional extensions (`Platform Settings`), approve resource and production requests, and execute previewed production changes or rollbacks. | Management Console (`#/overview`, `Clusters`, `Teams & Access`, `Approvals`, `Platform Settings`) |
| **Team Lead** (`lead`) | Create and manage non-production spaces within team budgets, manage team members and AI access kits, build from source in dev spaces, cut immutable releases, deploy/verify test stages, and **submit** production approval requests (cannot directly push to production or modify production bindings). | Management Console (`#/overview`, `Spaces`, `Releases`, `Teams & Access`, `Approvals`) |
| **Member** (`dev` / `qa` / `pm`) | Land directly in the personal portal to view scoped spaces and logs, claim template-based sandboxes, copy/download team AI access kits (MCP, skills, scoped `kubeconfig`), and view **read-only** links for deployed test/prod releases. Code deployment runs through the authorized AI proxy; members do not have console write, source build, release promotion, or approval permissions. | My Workspace (`#/portal`) |

A single account can belong to multiple teams with independent per-team roles (for example `lead` in Team A and `dev` in Team B). Console management views are strictly scoped to teams where the user is `lead`, while member access stays isolated in `My Workspace` and per-team AI tokens.

### Interface Preview (Sample Data)

The screenshots below show historical `v0.1.0-beta.6` UI with sample data, highlighting the member portal and release track views.

#### Member Home: My Workspace

Members land directly on `My Workspace` (`#/portal`) to inspect assigned spaces, claim sandboxes, copy or download their team AI access kit, and open read-only links to currently deployed versions.

![KubeBerth My Workspace member portal showing scoped dev spaces, AI access kit, and read-only review links (beta.6 · sample data)](./docs/images/workspace-en.webp)

#### Release Track Detail

Team leads and platform admins manage immutable `dev → test → prod` promotions with clear separation between the active live version and deploying or pending candidates, pre-deploy diffs, quota preflight checks, and rollout progress tracking.

![KubeBerth release track detail showing active live version, deploying or pending candidate, and dev-to-prod stages (beta.6 · sample data)](./docs/images/releases-en.webp)

> Official `v0.1.0` UI demo (isolated sample data · silent, burned-in captions): [Watch demo in English](https://kubeberth.github.io/en/experience#demo-film) · [Release approval demo](https://kubeberth.github.io/en/#demo) · [Multi-role walkthrough](https://kubeberth.github.io/en/experience#walkthrough)

### Core Navigation & Workflow

- **Clusters**: Unified tabs for `Overview`, `Usage & Quotas`, `Storage`, `Routes`, and `Components` (including gateway detection and offline-embedded Envoy Gateway / local Zot registry installation).
- **Platform Settings**: Shared `Registries` (bound by spaces as needed) and optional `Extensions` (Helm repositories and local `.tgz` uploads). Approval notifications (Feishu, DingTalk, WeCom) live under **Approvals → Notification Channels**.
- **Spaces & Guardrails**: Spaces enforce two-layer limits (team budget + Kubernetes `ResourceQuota`/`LimitRange`), blind-referenced Secret Vault entries, and 403 interception with structured request paths when AI attempts restricted storage or public exposure.
- **Releases & Rollback**: Immutable snapshots capture 12 Kubernetes resource kinds with per-environment overlays (`EnvOverlay`), pre-deploy production snapshots, and rollback that preserves existing PVC data.

### Safe Installation & Quick Evaluation

KubeBerth ships as a single Go binary with an embedded bilingual console (SQLite by default; PostgreSQL and MySQL supported) for Linux and macOS (AMD64 / ARM64). Use the pinned `v0.1.1` install commands in [安全安装与快速体验](#安全安装与快速体验) above (`install.sh` SHA256: `a2b34a1dcea1dc982fea0078e09a1c9391059740c74ca6f1973b74645a21b253`; explicit `KUBEBERTH_VERSION=v0.1.0` stays compatible), or follow the [First Deployment Guide](https://kubeberth.github.io/en/guide/first-deployment) and [Quickstart](https://kubeberth.github.io/en/guide/quickstart) for blank Linux host bootstrap and offline installation. GitHub Releases is the canonical source; China download page: [CNB `v0.1.1`](https://cnb.cool/kubeberth/releases/-/releases/tag/v0.1.1) (verify matching version assets and SHA256 checksums before downloading). Automatic upgrades are not provided.

> **v0.1.1 scope & verification boundary**:
> - `install.sh` prints the shell-quoted absolute binary path and a temporary `export PATH` hint (never editing profiles), separating existing-cluster `serve` from blank-host `init-cluster --dry-run`.
> - `doctor` never creates missing databases/directories; `init-cluster --dry-run` skips gateways by default, numbers steps dynamically based on flags, and prints loopback/SSH forwarding hints.
> - Recorded one blank Ubuntu 24.04 AMD64 CNB install following the [fresh-host guide](https://kubeberth.github.io/en/guide/quickstart#empty-host) ([field test](https://kubeberth.github.io/en/guide/field-test#v0-1-1)). To install the previous release, pass `KUBEBERTH_VERSION=v0.1.0` explicitly with its matching script and checksum.

### Delivery & Security Boundaries

- **Production Readiness & Protection**: Production release targets, spaces marked for production, and spaces on production clusters are protected from direct AI proxy writes and scheduled sleep. Production rollouts stay in `deploying` until all target workload pods are ready (or for config-only changes); partial readiness (`0/2` or `1/2`) is not marked `deployed`, and quota `FailedCreate` errors or timeouts converge automatically to `failed`. If a rollback fails or is still deploying, the previous live version remains `deployed`.
- **Quota Preflight**: Space quotas and cluster `ResourceQuota` are checked separately for `limits` vs `requests`. Over-quota promotions or approvals return `409 Conflict`, and unreachable clusters fail closed rather than silently succeeding. Standalone unmanaged pods or custom CRD pods created outside standard controllers are not counted in static preflight, though runtime K8s quota rejections are still caught and surfaced as failed rollouts.
- **Recovery Scope**: Snapshot recovery reapplies workloads, Services, and ConfigMaps without deleting or overwriting existing PVCs, Secret Vault values, or external database data. Back up persistent data independently before production use.
- **Control Scope**: Only traffic routed through KubeBerth is governed; isolate independent cluster credentials in agent workspaces. Task IDs correlate actions within a grant and space and cannot prove who authored a prompt.
- **v0.1.0 scope & boundaries**:
  - **Repositories (no new menu · entries per team, bindings per space)**: Reuses `#/pools/registries` as **Platform Settings → Repositories** (**Image Registries** / **Source Repositories** `?section=source`). Admins register credential-free HTTPS Git URLs per team; **registering a URL does not grant access, host code, or auto-pull**. Each space stores its own binding (skip, pick a same-team entry, or type manually; switching teams or clearing selection clears preset-derived fields; deleting an entry never alters existing spaces).
  - **Three delivery paths & strict build bounds**: (1) **Deploy an existing image directly**; (2) **In-cluster build (trial)** (existing HTTPS Git → bound registry; no hosted Git); (3) **External build** (local/CI push). Console, OpenAPI, and MCP (`start_source_build` requires only `appName`) share validation: when a registry is bound, explicit or generated image targets **must stay within the space's bound registry and directory prefix** (rejects cross-registry, cross-directory, and credentials). Omitting `gitUrl` reuses the bound repo; omitting `gitRef` inherits `sourceBranch` on the same repo, while **switching to a different repo defaults to `main`** (the UI auto-resets unless the branch was manually edited).
  - **Unbind & deletion guards**: Switching to an anonymous registry, unbinding, or changing `registryUrl` clears the stored `registrySecret` reference (**does not delete existing cluster Secrets**). Pull-secret sync failure returns `502` and keeps the old binding; mismatched `registryId`/`registryUrl` returns `400`. Deleting referenced registries/teams or uninstalling referenced Zot (`cleanupK8s=true`) returns `409`; nonexistent `registryId` returns `404` with zero cluster writes.
  - **Built-in gateways & historical `Ingress`**: Services running only inside the cluster **do not need a gateway**; external URLs require Gateway / `HTTPRoute` (existing gateways are reusable, switching default requires an explicit action, and legacy `Ingress` is read-only). Built-in component manifests differ from the legacy standalone plugin repository — **always use the built-in packages shipped with the main binary**; **do not install the legacy Envoy `0.1.0` package**. Built-in **Traefik `v3.8.3`** (package `0.1.0`) requires existing Gateway API `v1.7` Standard and disables Dashboard/Ingress/CRD provider. Built-in **Envoy Gateway `v1.10.1`** (package `0.1.2`) pairs with Gateway API `v1.6.1` including `safe-upgrades` admission policy and blocks `v1.7+` clusters before writing. **Never downgrade CRDs or revoke `safe-upgrades`.** `init-cluster` no longer installs Envoy Gateway by default (opt-in only).
  - **Envoy proxy image checks**: **An offline-installable controller does not guarantee nodes can pull the Envoy proxy image.** Verify both **tag and digest** references on **every node** before enabling.
  - **Source builds (Kaniko · trial) & built-in Zot (trial)**: **For production, connect an existing image registry reachable from every cluster node.** Built-in Zot is a **controlled internal, single-tenant trial option only** (AMD64-only, no authentication or HTTPS by default; not for multi-tenant or production use). Kaniko in-cluster source builds are marked as trial: **private Git authentication, language dependency downloads, and arbitrary offline builds are not guaranteed**. China mirror availability, external network access, and automatic upgrades are not guaranteed.

### Further Guides

[Order Desk source](https://github.com/kubeberth/order-desk) · [Team pilot guide](https://kubeberth.github.io/en/guide/pilot) · [Architecture](https://kubeberth.github.io/en/guide/architecture) · [Control scope](https://kubeberth.github.io/en/guide/control-scope) · [Compatibility](https://kubeberth.github.io/en/guide/compatibility) · [Resource approvals](https://kubeberth.github.io/en/guide/tri-color-approvals) · [Release notes](https://kubeberth.github.io/en/guide/changelog) · [Plugins](https://kubeberth.github.io/en/guide/plugins) · [Roadmap](./ROADMAP.md) · [GitHub v0.1.1](https://github.com/kubeberth/kubeberth/releases/tag/v0.1.1) · [v0.1.0](https://github.com/kubeberth/kubeberth/releases/tag/v0.1.0)

Repo guides (Chinese): [Teams & Quota Governance](./docs/TEAMS_AND_QUOTA_GOVERNANCE.md) · [Ops & Releases Guide](./docs/OPS_AND_RELEASES_GUIDE.md) · [Scenario Walkthrough](./docs/SCENARIO_WALKTHROUGH.md) · [Plugin Development](./docs/PLUGIN_DEVELOPMENT.md)

## License

[Apache License 2.0](./LICENSE)
