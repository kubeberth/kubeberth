# KubeBerth Roadmap

[简体中文](#路线图) · [Release notes](https://kubeberth.github.io/en/guide/changelog) · [Team pilot guide](https://kubeberth.github.io/en/guide/pilot)

KubeBerth is for Kubernetes teams giving AI agents a role in application delivery. The test is whether an agent can finish a task with scoped access while the team retains control of production decisions and can verify the outcome.

## Available in the public beta

`v0.1.0-beta.6` provides revocable space grants, a guarded `kubectl` proxy, resource requests via MCP and OpenAPI, a unified management console and Plugin Center, offline embedded Envoy Gateway & Zot components, **multi-team per-team RBAC & two-layer team quota governance**, **ops-grade full Kubernetes resource management** (HPA visual form, ConfigMap KV editor, PDB, NetworkPolicy, ServiceAccount, read-only ResourceQuota/LimitRange, non-prod quick scale/restart, and 12+ microservice aligned Topology), and a **3-stage release pipeline** with centered live rollout progress, diff preview, target rollback, and automatic pre-deploy snapshots preserving PVCs. See [Scenario Walkthrough](./docs/SCENARIO_WALKTHROUGH.md) for the verified 12-microservice multi-team walkthrough.

## What to verify in Beta 3

| Question | Evidence we look for |
| --- | --- |
| Can the agent resume after approval? | The agent checks the original request, verifies the resource and completes a real write and read. An audit outage produces clear guidance. |
| How can a ready replica still leave users stranded? | The console distinguishes workload readiness, Service backends and application checks. A changed endpoint set requires a fresh observation. |
| Did we test this version? | The sign-off check uses deployed objects, image references and readiness. Earlier evidence cannot stand in for a replaced workload. |
| Can operations recover the service? | A human reviews the objects in scope and restores their configuration. Reading the original orders checks the retained volume separately. |

The [demo film](https://kubeberth.github.io/en/experience#demo-film) and [team pilot guide](https://kubeberth.github.io/en/guide/pilot) walk through an isolated k3s trial of Beta 3. Check the release notes for the published feature set.

## Priorities for later trials

1. **Controlled access.** Test isolated agent workspaces. Give administrators a way to review independent credentials, network reachability, Kubernetes permissions and platform policy together.
2. **Identity and evidence.** Improve the link between a member, access grant, client session and recorded result. Caller-supplied task IDs alone cannot establish who wrote a prompt.
3. **Resumable requests.** Compare how clients handle a denial, request lookup, uncertain outcomes and revoked grants. Avoid duplicate work.
4. **Delivery boundaries.** Verify artifact identity, approval evidence and recovery. Keep existing CI and GitOps tools and identify the system responsible for writes in each environment.

These are priorities without committed release dates. General-purpose pipelines, autonomous production operations and multi-agent orchestration are outside the current scope.

[Share pilot feedback](https://github.com/kubeberth/kubeberth/issues) with the version, role, redacted steps and expected and observed results. Omit access packs, raw logs and sensitive configuration.

## 路线图

KubeBerth 面向已经使用 Kubernetes、准备让 AI Agent 参与开发和交付的团队。我们优先验证开发者能否用有限的授权把任务做完，团队又能否查清谁批准了什么、实际发生了什么、出现问题如何恢复。

### 当前公开测试版与最新演进

`v0.1.0-beta.6` 已支持：按空间签发与撤销 AI 授权、受控 `kubectl` 代理与护栏拦截、通过 MCP / OpenAPI 申请资源与三色审批、**一人多团队（按团队独立角色）与双层配额预算治理**、**运维级 15 类 K8s 资源全纳管**（HPA 可视化表单、ConfigMap 键值表单、PDB、NetworkPolicy、ServiceAccount、ResourceQuota/LimitRange 透视、非生产一键扩缩/重启、12+ 微服务对齐拓扑）、以及**三段式不可变版本发布通道**（覆盖 12 类 K8s 资源抓取、居中实时升级/回滚进度弹窗、生产前自动快照及 PVC 数据保护）。完整本地实测路径见 [12 微服务全链路场景演练手册](./docs/SCENARIO_WALKTHROUGH.md)。

### Beta 3 试点验收

| 团队遇到的问题 | 如何判断改进有效 |
| --- | --- |
| 审批后，Agent 能否继续原任务 | 使用同一申请单检查进度，验证资源可用，完成真实写入与读回。审计不可用时给出明确下一步 |
| 副本就绪，用户却用不了服务 | 区分副本、服务后端和业务访问。配置变化后要求重新验证 |
| 测试验收与实际版本不一致 | 核对部署对象、镜像与测试就绪状态，旧版本不能替当前对象完成验收 |
| 运维能否接手异常 | 预览影响范围，复核后执行恢复，重新读取原订单，区分配置与数据恢复 |

[新版产品演示](https://kubeberth.github.io/experience#demo-film)和[团队试点手册](https://kubeberth.github.io/guide/pilot)展示基于真实 k3s 集群的 Beta 3 验证过程。已发布的功能范围见对应的版本说明。

### 后续重点

1. **受控入口**。验证隔离的 Agent 工作区部署方式，让管理员能核对独立凭据、网络可达范围、集群原生授权与平台策略。
2. **身份与审计**。进一步关联发起成员、授权、客户端会话与执行证据。现有任务标识由调用方提供，不足以证明具体提示词作者。
3. **可恢复的申请流程**。跨客户端核对拒绝原因、原单查询、结果不确定和授权撤销的处理，避免重复申请或重复操作。
4. **交付边界**。优先验证制品一致性、审批证据和恢复结果。已有 GitOps 或 CI 流程的团队应明确每个环境由谁写入，沿用现有工具。

本页说明优先级。后续项目尚无固定发布日期。我们暂不扩展通用流水线、自动生产运维和多 Agent 编排。

[反馈试点问题](https://github.com/kubeberth/kubeberth/issues)时，请附版本、角色、脱敏步骤、预期与实际结果。请勿公开接入包、原始日志或敏感配置。
