# KubeBerth v1.0.1

**KubeBerth** 是面向 AI 编程助手与研发/产品团队的 **AI 管控 Kubernetes 部署与发布治理平台**。以单个 `CGO_ENABLED=0` 静态二进制交付（<0.5 秒极速启动），内置纯 Go SQLite（可选 PostgreSQL / MySQL），不污染集群 etcd，内嵌中英双语控制台与一键上手文档抽屉。

- 代码仓库：https://github.com/kubeberth/kubeberth
- 官方文档：https://kubeberth.github.io
- 官方插件市场：https://github.com/kubeberth/plugins

## 核心抽象：Cluster → Team → Project Space → AI Access Pack → Release Track

- **Cluster（多集群）**：支持纳管多个开发 / 测试 / 预发 / 生产 K8s 集群，内置 **Web UI 集群引导向导**（本地或远程 SSH 一键安装 k3s + Gateway API + Envoy Gateway 并实时流式查看日志）以及 `kubeberth init-cluster` / `kubeberth doctor` CLI。
- **Team（团队与分权）**：扁平团队与配额治理、**Team Lead 二级分权**、审批人联系方式，支持 CSV 批量导入与一键离职秒级吊销全部会话与 kubeconfig Token。
- **Project Space（项目空间）**：隔离的 K8s Namespace，具备 4 项安全护栏、密钥保险箱（盲引用）、一键诊断、快照回滚、生产锁（Freeze）、一键休眠与定时自动休眠（Auto-Sleep）、以及免 Docker 源码构建（Kaniko → 集群内 Zot 私有镜像仓）。
- **AI Access Pack & Employee Self-Service Portal**：除管理员签发 `.zip` / MCP 接入包外，内置百人规模 **员工自助门户（`/#/portal`）** 与 **`kubeberth login`** CLI，通过团队邀请码与受控空间模板（`SpaceTemplate`）一键申领个人 Dev 沙箱。
- **Release Track（发布晋级中心 `#/releases`）**：轻量 `Dev → Test → Prod` 3 列泳道不可变版本晋级，内置环境 Overlay（副本、配额、域名、**环境级密钥保险箱映射 `VaultSecretMap`**）、实时 Manifest Diff、QA 验收、🔴 红灯生产审批、自动产前快照 + 自动生产锁 + **10 秒一键回滚**，并支持任意版本 **一键导出标准 Helm v3 Chart (`.tgz`)**。

## 核心能力（v1.0.1）

1. **官方插件市场、离线 `.tgz` 安装与真实 K8s 卸载（对齐 `kubeberth/plugins` v1alpha1 规范）**：
   - 支持配置在线插件目录 `index.json`（默认 `https://kubeberth.github.io/plugins/index.json`，支持自定义内网镜像源、私有仓库 Bearer Token 与 `file://` 本地目录），并支持直接上传离线 `.tgz` 插件包一键安装；
   - 完整实现 `k8s-manifest`（自动国内镜像加速重写、动态表单注入；安装 `local-registry` Zot 镜像仓后自动登记至平台镜像仓库列表）、`webhook-config` 与 `builtin-capability`（`helm-delivery` / `kaniko-builder`）3 种安装模式；
   - 支持带二次确认的真实集群卸载（按 `kubeberth.io/plugin-id` 标签自动清理 Deployment/Service/ConfigMap/Job，默认保留 PVC 防误删，并同步注销对应镜像仓登记）。
2. **原生白盒 Helm Chart 交付中心（`builtin://helm-delivery`）**：
   - 从任意 Project Space 实时抓取白盒运行态资源（Capture Plan），支持一键导出标准 Helm v3 `.tgz` 离线交付包、发布至平台 Chart 交付仓库、归档下载与清理。
3. **免 Docker 源码构建直连集群私有镜像仓（Kaniko → Zot）**：
   - 无需宿主机 Docker 守护进程，在受配额约束的 Project Space 内通过 Kaniko 直接拉取 Git 仓库构建镜像（内置国内镜像源加速 `--registry-mirror`），自动推送至集群内 Zot OCI 私有仓库并立即供业务 Pod 拉取运行。
4. **企业级安全红线与身份治理**：
   - **首次启动 Web UI 自助注册管理员**（未传 `--admin-password` 时自动进入初始化注册界面，完成后接口永久锁定 `403`）+ 账号自主修改密码；
   - **真实企业 SSO 单点登录（OAuth2 / OIDC）**：完整实现飞书、钉钉、企业微信与标准 OIDC 授权跳转与回调（CSRF `state` 防护），配置启用后登录页自动呈现企业 SSO 入口；
   - **原生 HTTPS/TLS**：支持 `--tls-cert`/`--tls-key` 与 `--tls-self-signed` 一键自动签发 ECDSA P-256 TLS 证书；
   - **AES-256-GCM 静态加密**：集群 `kubeconfig_raw`、镜像仓库密码、插件 Secret、SSO Secret 与插件源 Token 自动 `enc:v1:` 密文落盘；
   - **同空间多 Token 独立 RBAC 隔离**：按单个 Token 签发独立 K8s Role/RoleBinding 与 Impersonate 主体（`kubeberth:<user>:tok-<id>`），只读 Token 与部署 Token 彻底隔离；
   - **日志与诊断密钥自动脱敏**：Pod 日志、异常诊断与构建日志自动扫描并脱敏空间密钥保险箱明文为 `***REDACTED***`；
   - **容器逃逸双保险（代理硬拦截 + K8s 原生 PodSecurity `baseline`）**：自动为每个项目空间 Namespace 施加 `pod-security.kubernetes.io/enforce: baseline` 与默认 `LimitRange`，并在 K8s 代理层提前拦截 `privileged` / `hostNetwork` / `hostPID` / `hostIPC`；
   - **数据库迁移版本守门与安全备份**：内置 `kb_schema_migrations` 防止误降级损坏库，升级前自动冷备 SQLite，提供 `kubeberth backup` 一致性归档（`kubeberth.db` + `.kubeberth.key`）；
   - **全局合规审计日志与 CSV 留档（`#/audit`）**：完整记录代理拦截、发布晋级、审批、账号与插件操作，支持多维筛选与一键导出 UTF-8 BOM CSV。
5. **原生 Kubernetes Gateway API（零旧版 Ingress 回退）**：
   - 严格采用 `GatewayClass` → `Gateway` → `HTTPRoute` (`v1`) / `TCPRoute` (`v1alpha2`)，实机验证真实 **Envoy Gateway (`eg`)** HTTP 200 与 TCP 端口数据面闭环。
6. **三色风控自动/人工审批 + 飞书/钉钉/企微通知**：
   - 🟢 绿灯自动放行（`dev` 小额存储 & 健康 HTTP 路由 0 秒放行）
   - 🟡 黄灯限时租约（预览路由自动带 TTL，到期自动回收）
   - 🔴 红灯人工审批（生产发布 `release_prod`、TCP 暴露、超额存储、非 `dev` 集群强制人工审批 + HMAC 签名机器人推送）
7. **百人规模化冷启动（Self-Service Portal + CLI + 离职吊销）**：
   - 团队邀请码链接 `/#/portal?invite=<code>` + 空间模板限额（`MaxActivePerMember`）+ `kubeberth login` 零手动 CLI + CSV 批量导入 + 一键离职秒级吊销 + 定时自动休眠（`autoSleepSchedule`）。
8. **宽屏自适应陶瓷浅色 / 暗夜极客双主题 + 内置 4 步使用指南抽屉**：
   - 无限画布流光拓扑（`@xyflow/react`）、Live AI Telemetry 实时脉搏、3D 全息接入卡、`⌘K` 全局指令面板，以及右上角常驻 `? 使用指南` 4 步离线速查抽屉与官方完整文档站入口。

## 快速开始

### 方式一：一键安装脚本（推荐，支持 `GH_PROXY` 国内加速）

```bash
curl -fsSL https://raw.githubusercontent.com/kubeberth/kubeberth/main/install.sh | sudo sh
# 国内网络可加加速前缀：
# curl -fsSL https://ghfast.top/https://raw.githubusercontent.com/kubeberth/kubeberth/main/install.sh | sudo GH_PROXY=https://ghfast.top/ sh
```

### 方式二：Docker 容器运行

```bash
docker build -t kubeberth:v1.0.0 .
docker run -d --name kubeberth -p 8080:8080 -v kubeberth-data:/var/lib/kubeberth \
  kubeberth:v1.0.0 serve --addr :8080 --data-dir /var/lib/kubeberth --public-url http://<SERVER_IP>:8080
```

### 方式三：源码编译单静态二进制

```bash
# 编译单静态二进制（内嵌前端，纯 Go 零 CGO）
make build-go        # 本机架构 -> bin/kubeberth
make build-linux     # Linux amd64 -> bin/kubeberth-linux-amd64

# 极速启动控制面（<0.5s，打开浏览器即可注册首个管理员；加 --tls-self-signed 一键开启 HTTPS）
./bin/kubeberth serve --addr :8080 --public-url http://<SERVER_IP>:8080
# 开启原生 HTTPS + 自定义加密主密钥
./bin/kubeberth serve --addr :8443 --public-url https://<SERVER_IP>:8443 --tls-self-signed --encryption-key "<your-master-key>"

# 裸机一键 CLI 初始化（自动配置国内镜像源 docker.m.daocloud.io + k3s + Gateway API + Envoy Gateway）
sudo ./bin/kubeberth init-cluster --china-mirror --with-envoy-gateway --install-systemd --public-host <SERVER_IP>
sudo ./bin/kubeberth doctor --kubeconfig /etc/rancher/k3s/k3s.yaml

# 员工/PM 命令行零手动领包（自动写入 kubeconfig.yaml / SKILL.md / mcp.json）
./bin/kubeberth login --server http://<SERVER_IP>:8080 --invite <INVITE_CODE> --username alice --space my-app

# 生产切换外置 PostgreSQL / MySQL
./bin/kubeberth serve --db-driver postgres --db-dsn "postgres://user:pass@127.0.0.1:5432/kubeberth?sslmode=disable"

# 一致性备份 SQLite 数据库与 AES-256-GCM 主密钥（0600 加密归档）
./bin/kubeberth backup --db-dsn /var/lib/kubeberth/kubeberth.db --out kubeberth-backup.tar.gz
```

## License

Apache License 2.0
