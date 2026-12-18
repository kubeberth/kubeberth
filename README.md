# KubeBerth

**让 AI 部署 Kubernetes 应用，权限由团队掌控。**

KubeBerth 是开源的 Kubernetes 交付与治理平台。开发者用 Cursor、Claude Code 等 AI 助手在指定的项目空间里部署应用。管理员配置权限、配额和审批条件，决定哪些资源可以自动分配、哪些发布需要人工确认。

[官网](https://kubeberth.github.io/) · [English docs](https://kubeberth.github.io/en/) · [快速开始](https://kubeberth.github.io/guide/quickstart) · [下载发行版](https://github.com/kubeberth/kubeberth/releases/latest) · [插件仓库](https://github.com/kubeberth/plugins)

## v1.1.0-rc.1 开发预览（未发布）

目标版本正在开发与验收，当前安装路径不代表已包含新能力。新增工作负载 Secret、ServiceAccount、出口网络策略、任务关联、资源用量和闲置排查的范围与证据统一记录在[管控范围与验证清单](https://kubeberth.github.io/guide/control-scope)（[English](https://kubeberth.github.io/en/guide/control-scope)）。清单区分待运行场景与单机隔离实例已完成的有限范围补验，不将其推广为全环境保证；最新资源接口仍待补测。

资源治理按团队、空间与负责人查看；真实 CPU/内存采样与配置的请求量/限制分开说明，缺失采样不能当零，PVC 申请容量不代表应用数据量或已使用容量。闲置线索需人工核查，不自动回收。

安装前核对[更新日志](https://kubeberth.github.io/guide/changelog)和[兼容性](https://kubeberth.github.io/guide/compatibility)；国内受限网络参照[专项安装指南](https://kubeberth.github.io/guide/china-install)。已有 Gateway 的集群优先直接接入，变更集群级 CRD 前核查控制器与共享路由，不能把开发中的初始化保护当作旧版保证。[既有实测案例](https://kubeberth.github.io/guide/field-test)保留其原版本边界，官网浏览器体验仅为模拟。

## 以 PostgreSQL 申请存储为例

开发空间开启了存储护栏，单次自动批准上限为 10 GiB。假设配额足够，存储服务可用。

1. AI 直接创建存储卷时，代理返回 403 和申请指引。
2. AI 可以通过 MCP 的 `request_storage` 或 OpenAPI 提交申请。5 GiB 可自动批准，20 GiB 交给管理员审核。
3. AI 用 `get_request_status` 查询结果。审批通过后，按返回的 `request.claimName` 挂载存储卷，检查 Pod 是否就绪。若申请被驳回，先确认原因。

[模拟一次审批](https://kubeberth.github.io/#demo) · [查看接口示例](https://kubeberth.github.io/guide/guardrail-proxy)

## 开始使用

KubeBerth 以单个 Go 二进制文件交付，内嵌中英文控制台，默认使用 SQLite，也支持 PostgreSQL 和 MySQL。发行版覆盖 Linux 和 macOS 的 AMD64、ARM64 架构。

**已有团队邀请**的成员可以直接[领取接入包并验证权限](https://kubeberth.github.io/guide/ai-workflow)。网页入口为 `/#/portal`，MCP 配置需另行复制。命令行 `kubeberth login` 会在本地生成 kubeconfig、技能说明和 MCP 配置。接入文件请保存在版本控制之外。

### 管理员在本机试用

下载[预编译文件](https://github.com/kubeberth/kubeberth/releases/latest)并核对校验值，或使用安装脚本。

```bash
curl -fsSL https://kubeberth.github.io/install.sh | sudo sh
kubeberth version
```

先确认当前 kubeconfig 指向**开发集群**。自动接入的宿主集群会被标记为 `dev`。

```bash
kubectl config current-context
kubeberth serve --addr 127.0.0.1:8080 --public-url http://127.0.0.1:8080 \
  --kubeconfig ~/.kube/config --db-dsn ./data/kubeberth.db
```

打开[本机控制台](http://127.0.0.1:8080)创建管理员。在同一目录另开终端，运行 `kubeberth doctor --kubeconfig ~/.kube/config --db-dsn ./data/kubeberth.db` 验证数据库和集群连接。

向成员发放接入包前，请将 `--public-url` 配置为团队可访问的 HTTPS 地址，并在[管理员指南](https://kubeberth.github.io/guide/admin-handbook)中查看团队、空间模板和邀请设置。

### 其他部署方式

- [空白 Linux 主机与离线安装](https://kubeberth.github.io/guide/quickstart)提供 k3s、Gateway API、Envoy Gateway 和 systemd 引导，可先使用 `--dry-run` 预览。支持通过 `GH_PROXY` 选用第三方下载代理。
- [CLI 参考](https://kubeberth.github.io/reference/cli)涵盖自定义端口、TLS、外部数据库和 SQLite 备份。备份压缩包可能包含主密钥文件，请加密保存。
- 本地容器试用可执行下列命令，启动后通过控制台接入集群。

```bash
docker build -t kubeberth:local .
docker run -d --name kubeberth -p 127.0.0.1:8080:8080 -v kubeberth-data:/var/lib/kubeberth \
  kubeberth:local serve --addr :8080 --db-dsn /var/lib/kubeberth/kubeberth.db --public-url http://127.0.0.1:8080
```

## 交付和治理能力

| 团队任务 | 实现方式 |
| --- | --- |
| 限定 AI 的操作范围 | [护栏代理](https://kubeberth.github.io/guide/guardrail-proxy)结合 Kubernetes Impersonation、RBAC 和空间策略检查操作，记录代理审计。独立的集群凭据需要单独管理。 |
| 安排团队接入 | 管理多个集群、团队配额和成员，支持空间模板、SSO、授权撤销与空间休眠。 |
| 让应用使用密钥 | [密钥保险箱](https://kubeberth.github.io/guide/secret-vault)提供名称和字段名供应用引用，按权限对代理日志和诊断中的匹配值脱敏。 |
| 管理存储和访问入口 | [分级审批](https://kubeberth.github.io/guide/tri-color-approvals)支持自动批准、限时预览和人工审核，基于 Gateway API 创建 HTTPRoute 或 TCPRoute。 |
| 接入 AI 和自动化脚本 | [OpenAPI v1 与 MCP](https://kubeberth.github.io/reference/openapi-mcp)提供空间信息、资源诊断、申请和构建等能力。MCP 按权限列出最多 11 个工具。 |
| 测试和生产交付 | [发布通道](https://kubeberth.github.io/guide/releases)支持清单差异、环境覆盖、生产审批、生产锁和快照回滚。请核对镜像摘要，单独安排数据库和卷数据恢复。 |
| 给客户交付应用 | 导出 Helm v3 Chart。离线环境还要准备镜像、目标配置和密钥。 |
| 按需扩展 | [插件目录](https://kubeberth.github.io/guide/plugins)提供 Envoy Gateway、Zot、Kaniko、通知和 Helm 交付能力，支持在线和本地包安装。 |

## License

[Apache License 2.0](./LICENSE)


### 接入包证书验证与审批记录（未发布）

新签发的 HTTPS kubeconfig 默认验证公开入口的证书与域名。公开可信证书使用系统信任库；原生 `--tls-self-signed` 自动嵌入公开证书作为信任锚，`--public-url` 必须与证书 SAN 匹配。已有证书不会自动补充新域名，更换公开域名时需配置匹配证书并重新签发接入包。

企业 CA 或自签名反向代理可用 `--access-pack-ca /path/to/public-ca.pem` 指定公开入口的 PEM 证书链。只接受公开证书，禁止包含私钥。不要使用上游 Kubernetes 集群 CA。如果同时启用原生自签名 TLS、公开入口却由可信反向代理终止 TLS，使用 `--access-pack-ca system` 避免嵌入原生证书。嵌入 CA 仅作用于 kubectl；OpenAPI/MCP 客户端需另行配置对应公开 CA，勿关闭证书验证。

旧接入包不自动更新，仍保留原有行为；重新签发以启用验证，若旧包可能泄露应吊销旧凭据。HTTP 兼容路由保持可用，但凭据和带凭据的代理 URL 明文传输，只用于可信隔离网络，迁移 HTTPS 后重新签发。不要分享接入包、代理 URL 或客户端配置。

审批中心的历史页展示已记录的申请人、空间、申请时间、审核人及时间、批准或拒绝和已有资源结果。可查询同一空间最近最多 200 条 AI 审计记录并按时间升序查看，沿用审计接口权限范围。这些记录没有申请关联 ID，不能据此推断由某次审批触发；缺失时间或结果明确标为未记录，批准也不代表工作负载健康。

未发布的 CLI 补充：`kubeberth login --ca-file /path/to/public-ca.pem` 用公开 CA 信任 HTTPS 自助注册入口，仍校验证书和域名；该信任只作用于本次 CLI，不会自动安装到 MCP 客户端信任库。自签名 CA 应通过可信独立渠道分发，浏览器不能仅凭下载包自动获得信任。

`init-cluster --install-systemd` 新默认监听 `127.0.0.1:8080`，先通过本机或 SSH 隧道完成首次管理员注册，再配置 HTTPS 与远程访问；显式 `--addr :8080` 仍可用但会监听所有网卡。`--public-host` 仅指定输出 URL 主机，不能打开本机监听端口。完整监听地址和 IPv6 会正确提取端口。安装器下载增加连接及低速超时，失败会提示显式可信代理或离线安装，不自动切换第三方代理。

初始化不会覆盖已有 Gateway API CRD：已有任意该组 CRD 时，检查平台要求的 HTTPRoute v1、TCPRoute v1alpha2 等 served 版本；完整则复用，否则列明缺项并停止，由管理员核查控制器兼容性后手动补齐。只有完全不存在该组 CRD 时才新建实验 CRD。Envoy 官方捆绑清单也先排除 Gateway API CRD，避免第二次覆盖。此检查不等于已验证旧控制器与新 CRD 兼容。无需 Gateway 的普通使用可先直接启动 `serve`、注册管理员并接入现有集群，后续按需安装路由能力。

安装器在替换旧文件前下载同一 Release 的 `sha256sums.txt`，按精确附件名验证唯一 SHA256，并检查 ELF/Mach-O 文件头。缺少校验值、下载错误页或校验不符都会停止并保留旧程序。CLI 输出不会打印配置正文，接入包三个文件权限均收紧为 0600；HTTP kubeconfig 还附带敏感 URL 警示。外部反向代理、终端与自定义客户端日志仍需由部署方避免记录带凭据的请求路径。

未发布的管理员恢复方式：`reset-password --password-stdin` 从标准输入读取新密码至 EOF，支持末尾 LF/CRLF；推荐由安全提示程序或凭据管理器通过进程管道传入，不要把密码放进命令行、历史或文件。旧 `--password` 参数继续可用，但不能与 `--password-stdin` 同时传，空输入会拒绝。成功重置后撤销目标用户此前的控制台登录会话，其他用户及其会话不受影响。新命令仍使用现有数据库打开逻辑；对正式旧版本恢复应先在隔离备份验证兼容性，不能将本地开发构建直接启动为正式服务或自动升级原数据库。

未发布的 AI 上下文隔离修复：新生成的 SKILL.md、SKILL.en.md 和“复制给 AI 的提示”不再携带实际授权值或入口 URL，只引用 KUBECONFIG、KB_API、KB_TOKEN 等环境变量。管理员应在 AI 可读文件之外安全配置这些变量；AI 禁止读取、打印或上传 kubeconfig.yaml、mcp.json、环境变量实际值及整个接入包。真实客户端 kubeconfig/MCP 配置仍包含运行所需凭据，仅供客户端读取。旧 SKILL 不会自动改写；应重新生成，并按暴露情况撤销旧凭据及清理已共享上下文。
