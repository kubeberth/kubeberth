# KubeBerth

**KubeBerth** 是面向 AI 编程助手与非研发团队（产品经理 / 开发者）的 **AI 管控 Kubernetes 部署与发布治理平台**。以单个 `CGO_ENABLED=0` 静态二进制交付（<0.5 秒极速启动），内置纯 Go SQLite（可选 PostgreSQL / MySQL），彻底不污染集群 etcd。

仓库地址：https://github.com/kubeberth/kubeberth

## 核心抽象：Cluster → Team → Project Space → AI Access Pack → Release Track

- **Cluster（多集群）**：支持纳管多个开发 / 测试 / 预发 / 生产 K8s 集群，内置 **Web UI 集群引导向导**（本地或远程 SSH 一键安装 k3s + Gateway API + Envoy Gateway 并实时流式查看日志）以及 `kubeberth init-cluster` / `kubeberth doctor` CLI。
- **Team（团队与分权）**：扁平团队与配额治理、**Team Lead 二级分权**、审批人联系方式，支持 CSV 批量导入与一键离职秒级吊销全部会话与 kubeconfig Token。
- **Project Space（项目空间）**：隔离的 K8s Namespace，具备 4 项安全护栏、密钥保险箱（盲引用）、一键诊断、快照回滚、生产锁（Freeze）、一键休眠（Sleep/Wake）与免 Docker 源码构建。
- **AI Access Pack & Employee Self-Service Portal**：除管理员签发 `.zip` / MCP 接入包外，内置百人规模 **员工自助门户（`/#/portal`）** 与 **`kubeberth login`** CLI，通过团队邀请码与受控空间模板（`SpaceTemplate`）一键申领个人 Dev 沙箱。
- **Release Track（发布晋级中心 `#/releases`）**：轻量 `Dev → Test → Prod` 3 列泳道不可变版本晋级，内置环境 Overlay（副本、配额、域名、**环境级密钥保险箱映射 `VaultSecretMap`**）、实时 Manifest Diff、QA 验收、🔴 红灯生产审批、自动产前快照 + 自动生产锁 + **10 秒一键回滚**，并支持任意版本 **一键导出标准 Helm v3 Chart (`.tgz`)**。

## 核心能力（v0.3.0）

1. **首次启动 Web UI 自助注册管理员（告别随机密码）**：
   - 首次启动若未传入 `--admin-password`，自动展示「创建首个平台管理员」注册界面（`POST /api/v1/auth/setup`），完成初始化后接口永久锁定返回 `403`。
2. **原生 Kubernetes Gateway API（零旧版 Ingress 回退）**：
   - 严格采用 `GatewayClass` → `Gateway` → `HTTPRoute` (`v1`) / `TCPRoute` (`v1alpha2`)，实机验证真实 **Envoy Gateway (`eg`)** HTTP 200 与 TCP 端口数据面闭环。
3. **三色风控自动/人工审批 + 飞书/钉钉/企微通知**：
   - 🟢 绿灯自动放行（`dev` 小额存储 & 健康 HTTP 路由 0 秒放行）
   - 🟡 黄灯限时租约（预览路由自动带 TTL，到期自动回收）
   - 🔴 红灯人工审批（生产发布 `release_prod`、TCP 暴露、超额存储、非 `dev` 集群强制人工审批 + HMAC 签名机器人推送）
4. **发布晋级中心（`Dev → Test → Prod`）与标准 Helm `.tgz` 导出**：
   - 从 Dev 空间冻结不可变 `AppRelease`，按环境 Overlay 自动隔离 Dev/Prod 密钥（如 `dev-llm-keys → prod-llm-keys`），支持 `kubeberth.io/hook: pre-upgrade` 迁移 Job、10 秒产前快照回滚与一键导出标准 Helm v3 `.tgz` 包。
5. **百人规模化冷启动（Self-Service Portal + CLI + 离职吊销 + SSO）**：
   - 团队邀请码链接 `/#/portal?invite=<code>` + 空间模板限额（`MaxActivePerMember`）+ `kubeberth login` 零手动 CLI + CSV 批量导入 + 一键离职秒级吊销 + 飞书/钉钉/企微/OIDC SSO 配置。
6. **陶瓷浅色（默认）+ 暗夜极客双主题与中英双语控制台**：
   - 无限画布流光拓扑（`@xyflow/react`）、Live AI Telemetry 实时脉搏、3D 全息接入卡与 `⌘K` 全局指令面板。

## 快速开始

```bash
# 编译单静态二进制（内嵌前端，纯 Go 零 CGO）
make build-go        # 本机架构 -> bin/kubeberth
make build-linux     # Linux amd64 -> bin/kubeberth-linux-amd64

# 方式一：极速启动控制面（<0.5s，打开浏览器即可注册首个管理员并在网页内一键初始化集群）
./bin/kubeberth serve --addr :8080 --public-url http://<SERVER_IP>:8080

# 方式二：裸机一键 CLI 初始化（自动配置国内镜像源 docker.m.daocloud.io + k3s + Gateway API + Envoy Gateway）
sudo ./bin/kubeberth init-cluster --china-mirror --with-envoy-gateway --install-systemd --public-host <SERVER_IP>
sudo ./bin/kubeberth doctor --kubeconfig /etc/rancher/k3s/k3s.yaml

# 员工/PM 命令行零手动领包（自动写入 kubeconfig.yaml / SKILL.md / mcp.json）
./bin/kubeberth login --server http://<SERVER_IP>:8080 --invite <INVITE_CODE> --username alice --space my-app

# 生产切换外置 PostgreSQL / MySQL
./bin/kubeberth serve --db-driver postgres --db-dsn "postgres://user:pass@127.0.0.1:5432/kubeberth?sslmode=disable"
```

## License

Apache License 2.0
