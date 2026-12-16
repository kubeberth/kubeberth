# KubeBerth

**KubeBerth** 是面向 AI 编程助手与非研发团队（产品经理 / 开发者）的 **AI 管控 Kubernetes 部署平台**。以单个 `CGO_ENABLED=0` 静态二进制交付，内置纯 Go SQLite（可选 PostgreSQL / MySQL），彻底不污染集群 etcd。

仓库地址：https://github.com/kubeberth/kubeberth

## 核心抽象：Cluster → Team → Project Space → AI Access Pack

- **Cluster（多集群）**：支持纳管多个开发 / 测试 / 预发 / 生产 K8s 集群（含裸机一键 `kubeberth init-cluster` 引导）。
- **Team（团队）**：扁平团队与配额治理，内置审批人姓名与飞书/钉钉/企微联系方式，支持成员免登录台账。
- **Project Space（项目空间）**：对应一个隔离的 K8s Namespace，具备 4 项独立安全护栏、密钥保险箱、一键诊断、快照回滚、生产锁、一键休眠与集群内免 Docker 源码构建。
- **AI Access Pack（AI 接入包）**：面向免登录成员签发 `.zip`（含受控 `kubeconfig.yaml` + 中英双语 `SKILL.md`）与 MCP / OpenAPI 凭证，支持有效期与一键轮换，在线调权 1 秒同步 K8s RBAC。

## 核心能力（v0.2.0）

1. **单二进制内置纯 Go 数据库**：默认零 CGO 嵌入式 SQLite（`modernc.org/sqlite`），生产环境一行参数可切外置 PostgreSQL / MySQL（`--db-driver` / `--db-dsn`）。
2. **原生 Kubernetes Gateway API（零旧版 Ingress 回退）**：严格采用 `GatewayClass` → `Gateway` → `HTTPRoute` (`v1`) / `TCPRoute` (`v1alpha2`)，内置 5 款 Gateway API 适配器自动探测、一键初始化默认 Gateway 与 TCP Listener 自动同步。
3. **三色风控自动/人工审批 + 飞书/钉钉/企微通知**：
   - 🟢 **绿灯自动放行**：`dev` 集群内合规小额存储（默认 `≤10Gi`）与健康服务 HTTP 路由 0 秒自动下发；
   - 🟡 **黄灯限时租约**：临时预览路由自动下发并附带到期时间（`expiresAt`），后台 5 分钟巡检自动回收；
   - 🔴 **红灯人工审批**：非 `dev` 环境、TCP 暴露、超额存储、配额扩容与应急 NodePort 强制进入人工审批，并通过内置 EventBus 推送至飞书/钉钉/企微机器人。
4. **密钥保险箱（盲引用）与有状态防误删**：
   - 默认关闭 AI 明文读取 Secret（`AllowSecrets: false`），AI 仅可见 Secret 名称与字段 Key 列表，通过 `secretKeyRef` 安全注入容器；
   - `blockStatefulDelete` 默认拦截 AI 直接 `DELETE` PVC 或 StatefulSet。
5. **一键 AI 排障、空间生命期保护与免 Docker 源码构建**：
   - `GET /openapi/v1/space/diagnose` & MCP `diagnose_space` 聚合异常 Pod、最近日志与根因提示；
   - 支持一键快照与秒级回滚、生产只读锁（`Freeze`）、一键休眠/唤醒（`Sleep / Wake`）；
   - 支持镜像仓库体系（ACR / Harbor / Docker Hub / GHCR）与集群内 Kaniko `batch/v1` Job 免本地 Docker 构建。
6. **陶瓷浅色（默认）+ 暗夜极客双主题与中英双语控制台**：
   - 无限画布流光拓扑（`@xyflow/react`）、Live AI Telemetry 实时脉搏、3D 全息接入卡与 `⌘K` 全局指令面板。

## 快速开始

```bash
# 编译单静态二进制（内嵌前端，纯 Go 零 CGO）
make build-go        # 本机架构 -> bin/kubeberth
make build-linux     # Linux amd64 -> bin/kubeberth-linux-amd64

# 裸机环境可选：一键引导轻量 k3s 集群
./bin/kubeberth init-cluster --china-mirror

# 启动控制面（默认 SQLite：./data/kubeberth.db）
./bin/kubeberth serve \
  --addr :8080 \
  --public-url http://<host>:8080 \
  --kubeconfig /etc/rancher/rke2/rke2.yaml \
  --db-driver sqlite \
  --db-dsn /var/lib/kubeberth/kubeberth.db

# 生产切换外置 PostgreSQL / MySQL
./bin/kubeberth serve --db-driver postgres --db-dsn "postgres://user:pass@127.0.0.1:5432/kubeberth?sslmode=disable"
```

## License

Apache License 2.0
