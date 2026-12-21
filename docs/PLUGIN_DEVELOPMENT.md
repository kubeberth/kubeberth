# KubeBerth 插件开发与去中心化分发指南

KubeBerth 采用**「产品底座与插件生态完全解耦」**的架构：

- **KubeBerth 产品本体**只提供集群/空间管理、权限隔离、Helm 部署引擎、外部 Helm 源订阅、以及安全沙箱反代挂载能力。
- **插件/应用**完全由开发者独立开发、独立打包、独立托管、独立发版——**不需要修改 KubeBerth 主程序一行代码，也不需要 KubeBerth 官方替所有人出钱托管存储资源。**

---

## 一、三类插件归属

| 类型 | 适用场景 | 打包形式 | 在 KubeBerth 中的入口 |
|---|---|---|---|
| **内置集群组件** | Envoy Gateway、Zot 等基础组件 | `go:embed` 随二进制内置离线包（0 外部下载超时） | 集群管理 → 集群组件 |
| **标准应用** | MySQL、Redis、企业内部业务服务 | 标准 Helm Chart (`.tgz`) | 应用市场 → 发现 / 我的应用 |
| **平台扩展插件** | 流水线、数据库控制台、日志/诊断工具 | 标准 Helm Chart + `kubeberth.yaml` | 应用市场安装后自动挂载到**侧边栏**或**项目空间标签页** |

---

## 二、10 分钟制作一个带界面的第三方插件

完整可运行样例位于 [examples/plugins/hello-extension/](../examples/plugins/hello-extension/)。

### 1. 目录结构

就是一个标准 Helm Chart，外加一份可选的 `kubeberth.yaml`（纯后台应用可以不写 `kubeberth.yaml`）：

```text
my-plugin/
├── Chart.yaml               # 标准 Helm：名称、SemVer 版本、简介
├── values.yaml              # 默认配置（必须包含可渲染的镜像地址）
├── values.schema.json       # 可选：JSON Schema 参数校验（禁止外部 $ref）
├── kubeberth.yaml           # 可选：声明挂载位置（sidebar / space-tab）与目标 Service
└── templates/
    ├── deployment.yaml      # 你的前后端工作负载
    └── service.yaml         # ClusterIP Service（无需暴露 NodePort / Ingress！）
```

### 2. 编写 `kubeberth.yaml`

```yaml
apiVersion: market.kubeberth.io/v1alpha1
kind: Extension
spec:
  scope: global               # space（仅空间内）或 global（支持侧边栏全局入口）
  displayName: Hello Extension
  pages:
    - slot: space-tab         # 挂载到目标项目空间工作台的标签页
      title: 空间面板
      service: "{{release}}"  # {{release}} 会在安装时自动替换为实际 Helm Release 名称
      port: 8080
      path: /
    - slot: sidebar           # 挂载到左侧主导航「扩展」区
      title: Hello 扩展
      service: "{{release}}"
      port: 8080
      path: /
  images:
    - valuesKey: image
      usage: workload
  readiness:
    deployment: "{{release}}"
    httpPath: /
  aiTools:                    # 可选：声明供 AI Agent 发现的 OpenAPI 路径
    openapiPath: /openapi.json
    description: Example plugin API
```

### 3. 插件页面如何安全运行与获取上下文？

- **零额外网络暴露**：插件只需提供集群内 `ClusterIP` Service，KubeBerth 后端通过目标集群的 Kubernetes API Server Service Proxy 转发请求。
- **沙箱隔离**：前端以 `<iframe sandbox="allow-scripts allow-forms allow-downloads">`（无 `allow-same-origin`）加载，插件无法读取 KubeBerth 控制台 `localStorage` 或管理员会话。
- **凭据剥离**：反代自动剥离 `Cookie` / `Authorization` / 上游 `Set-Cookie`，并注入只读上下文 Header：
  - `X-KubeBerth-User`、`X-KubeBerth-User-ID`、`X-KubeBerth-Role`
  - `X-KubeBerth-Team-ID`、`X-KubeBerth-Space-ID`、`X-KubeBerth-Cluster-ID`、`X-KubeBerth-Namespace`
  - `X-KubeBerth-Release`、`X-KubeBerth-Base-Path`
- 前端资源请尽量使用相对路径（如 `./app.js`、`./api/items`），以便在任意反代前缀下正常工作。

---

## 三、本地打包与测试

```bash
# 1. 打包为标准 Helm Chart
helm package ./examples/plugins/hello-extension

# 2. 打开 KubeBerth → 应用市场
#    - 个人开发者可在「发布管理」顶部勾选「个人 / 单管理员直发模式」
#    - 点击「上传 / 制作应用」上传 hello-extension-0.1.0.tgz
#    - 上架后点击「安装到空间」，勾选「立即启用插件扩展页面」
#    - 左侧导航与项目空间工作台即刻出现插件页面！
```

---

## 四、$0 成本公开分发（去中心化 Helm 源）

开发者完全不需要把 `.tgz` 上传到 KubeBerth 官方服务器：

```bash
# 1. 在自己的仓库（如 GitHub Pages / 腾讯 CNB / Gitee / 内网 Nginx）生成索引
mkdir -p docs/charts
helm package ./my-plugin -d docs/charts
helm repo index docs/charts --url https://<your-name>.github.io/<your-repo>/charts

# 2. 推送到 GitHub Pages 后，用户只需在 KubeBerth：
#    「应用市场 → 外部源 → 添加第三方源」填入：
#    https://<your-name>.github.io/<your-repo>/charts
#    即可自动拉取目录、核对 SHA-256 并一键导入安装！
```

如果希望被收录到 KubeBerth 官方推荐目录，只需向官方索引仓库提交 PR（仅登记元数据、外部仓库地址与 SHA-256），官方审核合并后即可在默认源中可见，存储与流量由作者自有仓库或 GitHub/CNB 免费托管承担。
