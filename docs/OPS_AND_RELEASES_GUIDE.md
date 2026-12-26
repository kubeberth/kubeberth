# 运维级资源全纳管与版本发布/回滚原理

本文面向平台运维与研发负责人，介绍 KubeBerth 空间级全量 Kubernetes 资源维护方式，以及版本发布升级与回滚的底层实现机制。

---

## 1. 运维级空间资源全纳管（15 类 K8s 资源）

打开任意项目空间，顶部按运维直觉分为 5 个清晰视图：

| 标签页 | 纳管资源类型 | 可视化运维能力 |
| --- | --- | --- |
| **概览与拓扑** | 4 层全链路应用拓扑 (`Ingress/HTTPRoute/NodePort → Service → Workload → PVC / Secret Vault`) | 12+ 微服务零交叉自动对齐排布、点击任意节点聚焦上下游链路、缩略图导航、一键全屏展开、一键诊断 |
| **工作负载** | `Deployment`, `StatefulSet`, `DaemonSet`, `CronJob`, `Job`, `Pod`, **`HorizontalPodAutoscaler (HPA)`**, **`PodDisruptionBudget (PDB)`** | 紧凑单行工作负载列表（支持按类型筛选）、非生产原地调整副本数与一键滚动重启（内置 K8s 409 冲突自动重试）、**HPA 可视化伸缩表单**（选择目标工作负载、最小/最大副本、CPU/内存阈值并实时预览 YAML）、Pod 实时日志与销毁重建 |
| **网络与访问** | `Ingress`, `HTTPRoute`, `TCPRoute`, `Service`, **`NetworkPolicy`** | 对外入口状态与访问地址直达、集群内 Service 与就绪后端核对、东西向网络隔离策略（NetworkPolicy）新建与编辑 |
| **存储与配置** | `PersistentVolumeClaim`, `ConfigMap`, `Secret Vault`（盲引用）, **`ServiceAccount`**, **`ResourceQuota`（只读）**, **`LimitRange`（只读）** | **ConfigMap 键值可视化表单**（支持多行配置）、PVC 预分配、盲引用密钥保险箱（不回显明文）、ServiceAccount 维护、命名空间 K8s 硬配额实占只读透视 |
| **安全与治理** | `SpaceSnapshot`, 资源申请记录, 空间操作审计, 护栏与配额 | 手工创建与恢复配置快照、在线修改 AI 护栏与配额上限（自动同步更新 K8s `ResourceQuota`） |

### 统一新建与安全编辑守卫
- **11 种运维常用新建模板**：点击「新建 YAML」或各卡片右上角 `+ 新增` 按钮，可直接基于 `Deployment`、`StatefulSet`、`HPA`、`PDB`、`CronJob`、`Job`、`Service`、`Ingress`、`NetworkPolicy`、`ConfigMap`、`ServiceAccount` 模板创建对象。
- **结构化 Diff 与并发冲突保护**：编辑现有资源时自动剥离 `uid`、`managedFields`、`status` 等服务端噪声，提供变更前后逐行 Diff，并通过 `resourceVersion` 防止多人并发覆盖。
- **只读与高危对象守卫**：
  - `Secret` 严禁通过通用 YAML 编辑器读写，强制走「密钥保险箱」盲引用；
  - `ResourceQuota` 与 `LimitRange` 仅开放只读 YAML 透视，强制通过「护栏与配额」修改以保证团队预算校验不被绕过；
  - 禁止删除命名空间默认的 `ServiceAccount/default` 与 `ConfigMap/kube-root-ca.crt`；
  - **生产保护空间**的所有扩缩容、滚动重启与 YAML 变更均自动路由至「变更预览 → 填写原因 / 提交审批 → 自动留存变更前快照 → 审计落盘」。

### 集群级资源与平台设置入口
- **集群管理**：统一包含 `概况`、`用量与配额`、`存储卷`、`访问入口`、`集群组件` 5 个页签；网关检测与默认网关选择、内置 Zot 等集群组件安装均在「集群管理 → 集群组件」维护。
- **平台设置（侧栏底部折叠项）**：`镜像仓库` 维护平台共享接入与默认仓库（项目空间内构建/部署按需绑定），`扩展` 管理可选平台扩展。
- **审批中心 → 通知渠道**：飞书、钉钉、企业微信等审批通知渠道在此配置，不再作为扩展重复安装。

---

## 2. 版本升级与回滚底层实现原理

KubeBerth 的发布引擎采用 **「不可变规范化 YAML 快照（SQLite 存储）+ 环境覆写渲染（EnvOverlay）+ 差量对比 + K8s 原地 Upsert + 生产前自动快照」** 架构，全程透明可控，且绝不误删持久化数据卷。

### 核心流程拆解

1. **打包不可变版本（`Cut`）—— SQLite 持久化多文档 YAML 快照**
   - 当在开发空间点击「打包新版本」时，控制面调用 `CaptureImmutableRelease` 从源命名空间实时抓取以下 **12 类规范化对象**，按依赖顺序组装为多文档 YAML 存入 SQLite `app_releases.manifest_yaml`（同时记录镜像列表与资源清单）：
     - `ServiceAccount`（非 `default`，优先创建，避免目标命名空间 Pod 因缺少 SA 启动失败）
     - `ConfigMap`（排除 `kube-*` 系统配置）
     - `Service`（剥离集群专属 `clusterIP` / `clusterIPs` / `externalIPs`）
     - 带 `kubeberth.io/hook: pre-upgrade` 注解的迁移 `Job`
     - `Deployment`、`StatefulSet`（若容器镜像带可拉取摘要则自动固定为 `@sha256:...`）
     - 工作负载引用的 `PersistentVolumeClaim`（剥离旧卷绑定 `volumeName`）
     - `CronJob`、`HorizontalPodAutoscaler`、`PodDisruptionBudget`、`Ingress`、`NetworkPolicy`、`HTTPRoute`
   - 版本一旦创建即**不可变**；后续代码或配置修改需在开发空间调整后打包新版本号。

2. **按目标环境渲染（`ApplyReleaseOverlay`）与真实差异对比（`Diff`）**
   - 推向测试或生产空间前，系统将 `manifest_yaml` 重写 `metadata.namespace` 为目标命名空间，并按通道配置的 `testOverlay` / `prodOverlay` 注入环境差异（副本数、CPU/内存上限、网关域名、镜像仓库前缀、密钥保险箱名称映射）。
   - 调用 `DiffReleaseAgainstSpace` 将渲染后的目标 YAML 与目标空间当前在线状态逐对象规范化对比，精准标出 `create`（新建）、`update`（升级变更）、`unchanged`（无变更）与 `retain`（目标空间已有且不受影响的对象，包括已有 PVC）。

3. **升级下发（`DeployReleaseToSpace`）与实时滚动观测**
   - 升级**不是粗暴清空命名空间重建**，而是分阶段执行 K8s API `Create / Update`（Upsert）：
     1. 先确保自定义 `ServiceAccount` 就绪；
     2. 若存在迁移 `Job`，顺序执行并等待完成；
     3. 依次对 `ConfigMap`、`Service`（更新时自动保留现有 `ClusterIP` 防止内部服务断连）、`PVC`（**仅在不存在时创建，绝不修改或删除已有 PVC**）、`Deployment`、`StatefulSet`、`CronJob`、`HPA`、`PDB`、`Ingress`、`NetworkPolicy`、`HTTPRoute` 执行创建或带 `resourceVersion` 的原地更新。
   - 下发后，前端居中弹出**实时进度弹窗**，持续轮询 `/api/v1/spaces/{id}/rollout-status`，按组件展示新旧副本滚动替换比例、Pod 异常原因、实时日志与集群事件，支持最小化到顶部单行状态条后台跟踪。
   - 推送至**生产空间**前，系统自动调用 `CaptureSpaceSnapshot` 将生产空间当前在线配置（Deployment / StatefulSet / Service / ConfigMap）存入 SQLite `space_snapshots.manifest_yaml`，作为兜底恢复点。

4. **双路径安全回滚（版本回退 vs 快照恢复）**
   - **路径一：按历史版本回滚（推荐）**：在生产卡片点击「回滚」选择任意曾上线或已验收的历史版本（如 `v1.0.1 → v1.0.0`），控制面先预览将受影响的组件差异，确认后将该历史版本的不可变 YAML 重新通过 `ApplyReleaseOverlay` + `DeployReleaseToSpace` 下发到生产空间，触发 K8s 标准滚动回退并实时展示回滚进度。
   - **路径二：恢复上线前自动快照**：当需要按原样还原某次发布前（含手工调优配置）的生产状态时，可直接选择该版本关联的 `pre-deploy` 快照执行恢复。
   - **数据安全底线**：无论是升级、版本回滚还是快照恢复，均**不会删除或覆写已有的 `PersistentVolumeClaim` 卷数据、盲引用密钥（Secret Vault）或外部数据库数据**。
