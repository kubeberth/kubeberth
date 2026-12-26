# 12 微服务多团队全链路场景演练手册

本手册基于本地 **OrbStack Kubernetes (v1.35.6)** 实机回归验证整理，覆盖从多团队建制、AI 护栏接入、运维日常资源维护，到 12 微服务复杂业务系统 `开发 → 测试 → 生产` 升级与回滚的完整路径。

---

## 1. 演练角色与组织拓扑

| 账号 | 身份定位 | 团队与角色归属 | 核心验证视角 |
| --- | --- | --- | --- |
| `admin` | 平台管理员 | 全局管理 | 集群接入、团队预算设定、生产空间绑定、生产审批放行、全局审计 |
| `ops.li` | 平台运维 | 全局运维 | 15 类 K8s 资源全纳管、HPA/PDB/NetworkPolicy 编排、快速扩缩与重启 |
| `wang.lead` | 跨团队负责人 | **电商核心组 (`lead`)** + **支付清算组 (`dev`)** | 验证「一人多团队、角色独立」：控制台仅管理电商核心组，个人工作空间同时参与两个团队 |
| `zhao.lead` | 单团队负责人 | **支付清算组 (`lead`)** | 验证跨团队严格隔离（访问电商核心组空间与资源均返回 403） |
| `lin.dev` | 跨团队研发 | **电商核心组 (`dev`)** + **支付清算组 (`qa`)** | 验证个人工作空间多团队聚合、双团队 AI Kubeconfig 并发生效、AI 护栏拦截与申请闭环 |
| `chen.qa` | 测试验收 | **电商核心组 (`qa`)** | 测试环境预览与版本验收协作 |
| `zhou.dev` | 独立团队成员 | **风控安全组 (`dev`)** | 验证被拉入/移出其他团队时原团队归属不受影响 |

### 团队双层配额设计

- **电商核心组**总预算：`CPU 8 核 / 内存 16Gi / 存储 100Gi / 100 Pod / 最多 5 空间`
  - `电商中心-开发` (`kb-shop-dev`, dev)：`2.5 CPU / 5Gi / 20Gi / 30 Pod`
  - `电商中心-测试` (`kb-shop-test`, test)：`2 CPU / 4Gi / 20Gi / 30 Pod`
  - `电商中心-生产` (`kb-shop-prod`, prod，生产保护)：`2.5 CPU / 5Gi / 30Gi / 30 Pod`
  - 已切分 `7 / 8 核 (88%)`，剩余 `1 CPU / 2Gi / 30Gi / 10 Pod / 2 空间`。
- **支付清算组**总预算：`CPU 4 核 / 内存 8Gi / 存储 50Gi / 40 Pod / 最多 3 空间`
  - `支付网关-开发` (`kb-pay-dev`, dev)：`2 CPU / 4Gi / 20Gi / 20 Pod`

---

## 2. 12 微服务复杂业务架构（`kb-shop-dev`）

为验证真实生产复杂场景且适配 32GB 本机开发机，演练应用基于轻量级镜像构建，包含 **12 个工作负载控制器 + 36+ 个 K8s 资源对象**，总内存占用不足 300Mi：

| 层次 | K8s 资源对象 | 说明 |
| --- | --- | --- |
| **对外入口** | `Ingress/shop-gateway`, `Ingress/shop-ops-portal` | 多路径转发至 `api-gateway`、`order-api`、`payment-svc`、`search-svc`、`coupon-svc` |
| **集群内服务** | 10 个 `Service` (`ClusterIP`) | 覆盖所有 HTTP/TCP 微服务与数据中间件 |
| **无状态工作负载 (9)** | `api-gateway (2)`, `order-api (2)`, `payment-svc`, `inventory-svc`, `user-svc`, `cart-svc`, `coupon-svc`, `search-svc`, `notify-worker` | 包含同步 API 网关、核心交易、营销域与异步日志 Worker |
| **有状态与定时任务 (3)** | `StatefulSet/redis-cache`, `StatefulSet/order-db`, `CronJob/reconcile-cron` | 挂载持久化 PVC (`redis-data-pvc`, `order-db-pvc`) + 每 30 分钟对账任务 |
| **弹性与高可用** | 3 个 `HorizontalPodAutoscaler` (`autoscaling/v2`) + 2 个 `PodDisruptionBudget` (`policy/v1`) | `api-gateway`, `order-api`, `payment-svc` 弹性伸缩与最小可用保障 |
| **配置、密钥与安全** | 2 个 `ConfigMap` + 2 个盲引用 `Secret Vault` + 2 个 `NetworkPolicy` + `ServiceAccount/shop-workload-sa` | 数据库与支付密钥通过 `secretKeyRef` 盲引用；`db-restricted-access` 限制仅核心服务访问 `order-db` |
| **硬配额治理** | `ResourceQuota/kubeberth-quota` + `LimitRange/kubeberth-defaults` | 由平台自动下发至 K8s，实时硬拦截超配调度 |

---

## 3. 五大核心演练场景

### 场景 A：多团队权限隔离与预算守卫
1. 以 `wang.lead` 登录控制台，进入「团队与权限」：
   - 看到 `电商核心组 [我管理]`（含完整预算切分、集群当前实占、各空间明细）与 `支付清算组 [我参与]`（只读成员参考卡，引导至「我的工作空间」）。
   - 尝试新建项目空间时，团队下拉框仅包含其拥有 `lead` 权限的 `电商核心组`；若申请 `3 CPU`（超出剩余 1 核预算）或留空配额，平台立即拦截。
   - 点击「拉入已有成员」将 `zhou.dev` 加入电商核心组，随后点「移出本团队」——`zhou.dev` 账号与原属 `风控安全组` 不受任何影响。
   - 若尝试全局停用跨团队成员 `lin.dev`，后端返回 `409 Conflict`，保护其他团队的正常协作。
2. 以 `admin` 尝试将 `电商核心组` CPU 上限从 `8` 调低至 `5`（低于已分配的 `7` 核），平台拦截并提示先缩减空间配额。

### 场景 B：运维人员全量资源巡检与可视化编排
1. 进入「项目空间 → `电商中心-开发`」：
   - **概览与拓扑**：4 层对齐拓扑图清晰呈现 `入口 → 服务 → 工作负载 → 存储/密钥` 链路，支持点击任意节点聚焦上下游调用链、缩略图导航与一键「展开大图」。
   - **工作负载**：紧凑单行列表展示全部 12 个工作负载（按类型与名称排序），支持在非生产环境原地调整副本数与一键滚动重启；下方「弹性伸缩与高可用策略」展示全部 HPA/PDB，点击 `可视化编辑` 通过表单修改最小/最大副本与 CPU/内存阈值并实时预览 YAML；开发空间内的源码构建绑定「平台设置 → 镜像仓库」中配置的仓库。
   - **网络与访问**：统一查看对外入口 Ingress、10 个内部 Service 与 2 条 NetworkPolicy，支持一键新建与 YAML 编辑。
   - **存储与配置**：查看已绑定 PVC、通过键值表单直编 ConfigMap、在密钥保险箱核对掩码盲引用密钥，并在下方只读透视集群内真实生效的 `ResourceQuota`（实时显示 `limits.cpu` / `limits.memory` / `pods` / `requests.storage` 实占）与 `ServiceAccount`。
2. 跨空间与集群级巡检统一进入侧栏「集群管理」，按页签切换 `概况`、`用量与配额`、`存储卷`、`访问入口` 与 `集群组件`（网关默认选择与内置 Zot 安装在此处理）；审批通知渠道位于「审批中心 → 通知渠道」，可选扩展与共享镜像仓库位于侧栏底部「平台设置」下的 `扩展` 与 `镜像仓库`。

### 场景 C：AI Agent 跨团队接入、护栏拦截与审批闭环
1. 以 `lin.dev` 登录 `/#/portal`（「我的工作空间」）：
   - 顶部清晰展示 `电商核心组 · 团队成员` 与 `支付清算组 · 团队成员`，下方同时列出两个团队的授权空间与接入包。
2. 使用两张 AI Token 通过 `/k8s-proxy/` 并发操作：
   - 电商 Token 读取 `kb-shop-dev` 与支付 Token 读取 `kb-pay-dev` 同时成功（`200 OK`）；
   - 电商 Token 越权读取 `kb-pay-dev` 返回 `403`；
   - AI 尝试直接创建 PVC 或挂载 `hostPath` 均被护栏 `403` 拦截，并返回 OpenAPI / MCP 正规申请路径；
   - AI 调用 `POST /openapi/v1/requests` 申请 `1Gi` 存储卷后，按绿色自动放行策略（开发空间 `<= 10Gi`）自动在 K8s 创建 PVC，全过程记入「操作审计」。

### 场景 D：12 微服务版本发布、增量升级与安全回滚
1. 进入「版本发布 → `电商核心平台`」：
   - **基线发布 (`v1.0.0`)**：从 `kb-shop-dev` 打包 `v1.0.0`（自动抓取全部 36 个资源对象，包含 `ServiceAccount`、`HPA`、`PDB`、`CronJob`、`Ingress`、`NetworkPolicy`），预览差异后推至测试环境；点击阶段卡右上角 `11/11 就绪` 在**居中弹窗**查看每个微服务副本进度与集群事件；验收通过后发布至生产空间 `kb-shop-prod`。
   - **增量升级 (`v1.0.1`)**：在开发空间仅升级 `api-gateway`、`order-api`、`payment-svc` 镜像至 `:v1.0.1` 并修改 `shop-global-config`；打包 `v1.0.1` 后查看 Diff——系统精准标出 4 个变更对象与 31 个无变更对象；经测试验收后由 `wang.lead` 提交生产审批、`admin` 在「审批中心」一键放行，生产升级前自动留存安全快照。
   - **安全回滚 (`v1.0.1 → v1.0.0`)**：在生产卡片点击「回滚」，在居中目标选择弹窗选中 `v1.0.0`（或选择上线前自动快照），系统执行滚动回退并实时展示受影响组件进度，生产 PVC (`order-db-pvc`, `redis-data-pvc`) 全程保留不动。

### 场景 E：全链路操作审计与 Helm Chart 导出
1. 进入「操作审计」，按空间、来源（控制台 / `AI·kubectl`）、操作类型或「仅拦截」筛选，可完整回溯每一次 YAML 变更、扩缩容、重启、AI 护栏拦截与审批放行记录。
2. 在版本历史菜单点击「导出 Helm Chart (`.tgz`)」，将任意不可变版本导出为标准 Helm v3 制品包用于离线交付或外部 CI/GitOps 衔接。
