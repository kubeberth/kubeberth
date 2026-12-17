# KubeBerth v1.0.2

**KubeBerth** 是面向 AI 编程助手（Cursor / Claude Code / Windsurf / Cline 等）与研发/产品团队的 **AI 管控 Kubernetes 部署与发布治理平台**——给 AI 发“带护栏的 K8s 驾照”，而不是集群 root 权限。

以单个 `CGO_ENABLED=0` 静态二进制交付（<0.5 秒极速启动，常驻内存 ~18MB），支持 **Linux / macOS × amd64 / arm64** 全平台，内置纯 Go SQLite（可选 PostgreSQL / MySQL），不污染集群 etcd，内嵌中英双语控制台。

- **官方文档**：https://kubeberth.github.io
- **代码仓库**：https://github.com/kubeberth/kubeberth
- **发布下载（含 ARM64）**：https://github.com/kubeberth/kubeberth/releases/latest
- **官方插件市场**：https://github.com/kubeberth/plugins （在线目录：https://kubeberth.github.io/plugins/index.json ）

## 核心抽象：Cluster → Team → Project Space → AI Access Pack → Release Track

- **Cluster（多集群）**：支持纳管多个开发 / 测试 / 预发 / 生产 K8s 集群，内置 **Web UI 集群引导向导**（本地或远程 SSH 一键安装 k3s + Gateway API + Envoy Gateway 并实时流式查看日志）以及 `kubeberth init-cluster` / `kubeberth doctor` CLI。
- **Team（团队与分权）**：扁平团队与配额治理、**Team Lead 二级分权**、审批人联系方式，支持 CSV 批量导入与一键离职秒级吊销全部会话与 kubeconfig Token。
- **Project Space（项目空间）**：隔离的 K8s Namespace，默认启用 K8s 原生 `PodSecurityAdmission: baseline` + 默认 `LimitRange` + `ResourceQuota` + 4 项安全护栏、多键密钥保险箱（盲引用）、一键诊断、快照回滚、生产锁（Freeze）、一键休眠与定时自动休眠（Auto-Sleep），以及免 Docker 源码构建（Kaniko → 集群内 Zot 私有镜像仓）。
- **AI Access Pack & Employee Self-Service Portal**：内置百人规模 **员工自助门户（`/#/portal`）** 与 **`kubeberth login`** CLI，通过团队邀请码与受控空间模板（支持默认镜像仓、4 项护栏与定时休眠）一键申领个人 Dev 沙箱，自动生成 `kubeconfig.yaml` + `SKILL.md` + `mcp.json`（含 **11 个读写闭环 MCP 工具**）。
- **Release Track（发布晋级中心 `#/releases`）**：轻量 `Dev → Test → Prod` 3 列泳道不可变版本晋级，自动解析运行中 Pod 锁定 `repo@sha256:...` 不可变 Digest、自动剔除黄灯临时预览路由、自动打包去绑定字段的 PVC，内置环境 Overlay（副本、配额、域名、**环境级密钥映射 `VaultSecretMap`**）、实时 Manifest Diff、QA 验收、🔴 红灯生产审批、自动产前快照 + 自动生产锁 + **10 秒一键回滚**，并支持任意版本 **一键导出标准 Helm v3 Chart (`.tgz`)**。

## 核心能力（v1.0.2）

1. **AI 护栏代理与全链路密钥防泄露**：
   - 实时拦截越权跨 Namespace、直建 PVC / NodePort / LoadBalancer / 路由、`hostPath`、有状态删除以及容器逃逸配置（`privileged` / `hostNetwork` / `hostPID` / `hostIPC`），并向 AI 返回结构化自纠错指令；
   - **密钥盲引用 + 流式日志脱敏**：禁止 AI 直接读取 `Secret` 明文；`kubectl logs`、`kubectl logs -f`（代理流式实时脱敏）、一键诊断与构建日志自动将空间 Vault 密钥脱敏为 `***REDACTED***`。
2. **原生 MCP 11 工具 + OpenAPI v1 + 三色分级审批**：
   - 原生 Streamable HTTP MCP (`/mcp`) 提供 11 个工具（含 `get_space_context`、`diagnose_space`、`list_vault_secrets`、`request_storage`、`request_route`、`get_request_status`、`start_source_build` 等），AI 无需依赖 Shell 即可完成自助申请与诊断闭环；
   - 🟢 绿灯 0 秒自动放行（Dev 小额存储 / 健康 HTTP 路由）· 🟡 黄灯限时租约自动回收 · 🔴 红灯人工审批（生产发布 `release_prod` / TCP 暴露 / 超额存储，支持飞书 / 钉钉 / 企微 HMAC 签名推送）。
3. **原生 Kubernetes Gateway API（零旧版 Ingress 回退）**：
   - 严格采用 `GatewayClass` → `Gateway` → `HTTPRoute` (`v1`) / `TCPRoute` (`v1alpha2`)，支持自定义 HTTP Listener 端口（默认 `80`，国内云未备案测试环境可一键设为 `8081` / `8888`），实机验证真实 **Envoy Gateway (`eg`)** HTTP 与 TCP 端口数据面闭环。
4. **官方插件市场、离线 `.tgz` 安装与真实 K8s 卸载**：
   - 对齐 `kubeberth/plugins` v1alpha1 规范，内置 5 个官方插件（`envoy-gateway`、`local-registry` Zot、`im-notifier`、`kaniko-builder`、`helm-delivery`），支持在线 `index.json`（含国内镜像源加速）与离线 `.tgz` 上传安装，支持按 `kubeberth.io/plugin-id` 标签真实清理集群资源（默认保留 PVC 防误删）。
5. **原生白盒 Helm Chart 交付中心 & 免 Docker 源码构建**：
   - 支持从任意空间抓取白盒资源、导出标准 Helm v3 `.tgz` 离线交付包、发布至平台 Chart 仓库；
   - 通过 Kaniko 免 Docker 从 Git 仓库在集群内构建镜像并直推集群内 Zot 私有仓库，支持国内基础镜像加速。
6. **企业级安全加固与可靠升级**：
   - 首次启动 Web UI 自助注册管理员 + 自助改密 + **飞书 / 钉钉 / 企微 / OIDC 真实 SSO 单点登录**；
   - 原生 HTTPS (`--tls-self-signed` / `--tls-cert`) + **AES-256-GCM 静态加密** + **同空间多 Token 独立 RBAC 隔离** + 全局审计日志 CSV 留档（`#/audit`）；
   - **数据库迁移版本守门（`kb_schema_migrations`）+ 升级前 SQLite 自动冷备 + `kubeberth backup` 在线一致性加密归档（含 `.kubeberth.key`）**。

## 快速开始

### 方式一：一键安装脚本（自动识别 Linux/macOS 与 amd64/arm64）

```bash
# 公网直连
curl -fsSL https://kubeberth.github.io/install.sh | sudo sh

# 国内网络加速（GH_PROXY）
curl -fsSL https://kubeberth.github.io/install.sh | sudo GH_PROXY=https://ghfast.top/ sh
```

> 预编译静态二进制下载（`linux-amd64` / `linux-arm64` / `darwin-amd64` / `darwin-arm64`）：https://github.com/kubeberth/kubeberth/releases/latest

### 方式二：极速启动控制面（接入已有 K8s）或空白裸机一键初始化

```bash
# A. 接入已有 K8s（<0.5s 启动，浏览器打开即可注册首个管理员）
kubeberth serve --addr :8080 --public-url http://<SERVER_IP>:8080

# B. 空白 Linux 裸机一键初始化（k3s + Gateway API + Envoy Gateway + systemd，支持国内镜像源）
sudo kubeberth init-cluster --china-mirror --with-envoy-gateway --install-systemd --public-host <SERVER_IP>
sudo kubeberth doctor --kubeconfig /etc/rancher/k3s/k3s.yaml

# C. 员工/研发命令行自助领沙箱（自动写入 kubeconfig.yaml / SKILL.md / mcp.json）
kubeberth login --server http://<SERVER_IP>:8080 --invite <INVITE_CODE> --username alice --space my-app

# D. 生产开启原生 HTTPS + 外置 PostgreSQL / MySQL 或 SQLite 一致性备份
kubeberth serve --addr :8443 --public-url https://kb.yourcompany.com:8443 --tls-self-signed \
  --db-driver postgres --db-dsn "postgres://user:pass@127.0.0.1:5432/kubeberth?sslmode=disable"
kubeberth backup --db-dsn /var/lib/kubeberth/kubeberth.db --out kubeberth-backup.tar.gz
```

### 方式三：Docker 容器运行

```bash
docker build -t kubeberth:v1.0.2 .
docker run -d --name kubeberth -p 8080:8080 -v kubeberth-data:/var/lib/kubeberth \
  kubeberth:v1.0.2 serve --addr :8080 --db-dsn /var/lib/kubeberth/kubeberth.db --public-url http://<SERVER_IP>:8080
```

## License

Apache License 2.0
