import type { GatewayAdapterStatus } from '../api';

export const TRAEFIK_GATEWAY_CLASS = 'kubeberth-traefik';
export const TRAEFIK_HTTP_LISTENER_PORT = 8000;

export interface BuiltinGatewayPackageMeta {
  id: 'traefik' | 'envoy-gateway';
  packageVersion: string;
  expectedControllerVersion: string;
  gatewayClassName: string;
  compatibilityNote: string;
  costWarning?: string;
  nonSwitchNote: string;
  listenerNote?: string;
}

export interface UpgradeImpactAssessment {
  id: string;
  roleLabel: string;
  hasKnownData: boolean;
  isStandardApiOnly?: boolean;
  trafficImpact: string;
  maintenanceWindow: string;
  rollbackCondition: string;
  notes: string;
  packageVersion?: string;
  expectedControllerVersion?: string;
  controllerVersion?: string;
  officialReleaseUrl?: string;
}

export interface GatewayAdapterGuidance {
  id: string;
  isStandardApiOnly: boolean;
  strengths: string;
  tradeoffs: string;
  reuseNote: string;
}

export interface GatewayAdapterStructuredState {
  apiDetected: boolean;
  controllerReady: boolean | null;
  entrypointReady: boolean | null;
  acceptedClasses: string[] | null;
  readyGateways: string[] | null;
  canSelectDefault: boolean;
  canCreateEntrypoint: boolean;
  isUsable: boolean;
}

const KNOWN_GATEWAY_IDS = new Set(['gateway-api', 'envoy-gateway', 'kong', 'istio', 'traefik']);

export function defaultHttpPortForGatewayClass(className: string, fallbackPort = 80): number {
  if ((className || '').trim() === TRAEFIK_GATEWAY_CLASS) {
    return TRAEFIK_HTTP_LISTENER_PORT;
  }
  return fallbackPort > 0 ? fallbackPort : 80;
}

export function supportsChinaMirrorForPlugin(plugin: {
  id?: string;
  name?: string;
  gatewayKind?: string;
}): boolean {
  const key = (plugin.gatewayKind || plugin.id || plugin.name || '').toLowerCase();
  if (key === 'traefik' || key === 'envoy-gateway') {
    return false;
  }
  return true;
}

export function getBuiltinGatewayPackageMeta(
  plugin: { id?: string; name?: string; gatewayKind?: string },
  zh: boolean
): BuiltinGatewayPackageMeta | null {
  const key = (plugin.gatewayKind || plugin.id || plugin.name || '').toLowerCase();
  if (key === 'traefik') {
    return {
      id: 'traefik',
      packageVersion: '0.1.0',
      expectedControllerVersion: 'v3.8.3',
      gatewayClassName: TRAEFIK_GATEWAY_CLASS,
      compatibilityNote: zh
        ? '内置包 0.1.0（预期控制器 Traefik v3.8.3），固定 GatewayClass `kubeberth-traefik`；要求集群已有标准 Gateway API 1.7 定义。'
        : 'Bundled package 0.1.0 (expected Traefik v3.8.3), fixed GatewayClass `kubeberth-traefik`; requires existing Gateway API 1.7 CRDs.',
      listenerNote: zh
        ? 'Service 80/443 → Gateway 监听 8000/8443（对外仍为 80/443）。创建入口选择 `kubeberth-traefik` 时默认 HTTP 监听端口为 8000。'
        : 'Service 80/443 maps to Gateway listeners 8000/8443 (external ports remain 80/443). Default HTTP listener port for `kubeberth-traefik` is 8000.',
      costWarning: zh
        ? '注意：Service 类型为 LoadBalancer 时，云厂商环境可能自动创建负载均衡实例并产生费用。'
        : 'Notice: LoadBalancer Services may provision a cloud load balancer and incur billing charges.',
      nonSwitchNote: zh
        ? '安装完成后不会自动切换当前默认网关。'
        : 'Installing does not switch the current default gateway.',
    };
  }
  if (key === 'envoy-gateway') {
    return {
      id: 'envoy-gateway',
      packageVersion: '0.1.2',
      expectedControllerVersion: 'v1.10.1',
      gatewayClassName: 'eg',
      compatibilityNote: zh
        ? '内置包 0.1.2（预期控制器 Envoy Gateway v1.10.1），配套共享定义 v1.6.1，暂不兼容共享定义 1.7+。'
        : 'Bundled package 0.1.2 (expected Envoy Gateway v1.10.1), matched with Gateway API v1.6.1; not yet compatible with shared definitions v1.7+.',
      nonSwitchNote: zh
        ? '安装完成后不会自动切换当前默认网关。'
        : 'Installing does not switch the current default gateway.',
    };
  }
  return null;
}

export function getGatewayAdapterState(adapter?: GatewayAdapterStatus | null): GatewayAdapterStructuredState {
  if (!adapter) {
    return {
      apiDetected: false,
      controllerReady: null,
      entrypointReady: null,
      acceptedClasses: null,
      readyGateways: null,
      canSelectDefault: false,
      canCreateEntrypoint: false,
      isUsable: false,
    };
  }
  const apiDetected = typeof adapter.apiDetected === 'boolean' ? adapter.apiDetected : Boolean(adapter.httpRouteReady);
  const controllerReady = typeof adapter.controllerReady === 'boolean' ? adapter.controllerReady : null;
  const entrypointReady = typeof adapter.entrypointReady === 'boolean' ? adapter.entrypointReady : null;
  const acceptedClasses = Array.isArray(adapter.acceptedClasses) ? adapter.acceptedClasses : null;
  const readyGateways = Array.isArray(adapter.readyGateways) ? adapter.readyGateways : null;

  return {
    apiDetected,
    controllerReady,
    entrypointReady,
    acceptedClasses,
    readyGateways,
    canSelectDefault: controllerReady === true,
    canCreateEntrypoint: controllerReady === true && entrypointReady !== true,
    isUsable: controllerReady === true && entrypointReady === true,
  };
}

export function isCrdOnlyAdapter(adapter: GatewayAdapterStatus): boolean {
  const state = getGatewayAdapterState(adapter);
  return state.apiDetected && state.controllerReady === false;
}

export function getGatewayAdapterGuidance(adapterId: string, zh: boolean): GatewayAdapterGuidance {
  switch (adapterId) {
    case 'gateway-api':
      return {
        id: adapterId,
        isStandardApiOnly: true,
        strengths: zh
          ? 'Kubernetes 官方标准接口（GatewayClass / Gateway / HTTPRoute / TCPRoute），解耦业务路由与具体实现，可跨控制器复用。'
          : 'Standard Kubernetes API (GatewayClass / Gateway / HTTPRoute / TCPRoute) that decouples routing from controller implementations.',
        tradeoffs: zh
          ? '标准 API 不是控制器，仅安装 CRD 不提供流量转发能力；必须配合已运行的网关控制器使用。'
          : 'The standard API is not a controller. Installing CRDs alone cannot route traffic; a running controller is required.',
        reuseNote: zh
          ? '仅当集群内已有 Accepted 的 GatewayClass 与运行中控制器时才可复用；仅有 CRD 不可当作可用。'
          : 'Only reusable when an Accepted GatewayClass and running controller exist. CRD-only is not usable.',
      };
    case 'envoy-gateway':
      return {
        id: adapterId,
        isStandardApiOnly: false,
        strengths: zh
          ? '原生实现 Gateway API，内置包 0.1.2 对应预期控制器 v1.10.1，HTTP/TCP 路由能力均衡。'
          : 'Native Gateway API controller; bundled 0.1.2 targets v1.10.1 with balanced HTTP/TCP routing.',
        tradeoffs: zh
          ? '配套共享定义 v1.6.1，暂不兼容 1.7+；需额外维护控制器与代理数据面工作负载。'
          : 'Matched with Gateway API v1.6.1 and not yet compatible with v1.7+; adds controller and proxy workloads.',
        reuseNote: zh
          ? '若集群已运行 Envoy Gateway，可直接复用，无需重复安装。'
          : 'Reuse the existing Envoy Gateway if already deployed; do not reinstall.',
      };
    case 'kong':
      return {
        id: adapterId,
        isStandardApiOnly: false,
        strengths: zh
          ? 'API 网关插件生态成熟，适合需要鉴权、限流等网关级治理的场景。'
          : 'Mature API gateway plugin ecosystem suited for auth, rate-limiting, and API governance.',
        tradeoffs: zh
          ? '配置模型与 CRD 数量相对较重，若仅需基础 HTTP/TCP 路由，运维复杂度偏高。'
          : 'Heavier configuration model and CRD footprint; higher operational overhead if only basic routing is needed.',
        reuseNote: zh
          ? '已有 Kong 控制器时可直接复用现有网关实例。'
          : 'Reuse an existing Kong controller and gateway instance when available.',
      };
    case 'istio':
      return {
        id: adapterId,
        isStandardApiOnly: false,
        strengths: zh
          ? '可与服务网格统一治理东西向与南北向流量，适合已使用 Istio 的集群。'
          : 'Unifies east-west and north-south traffic governance for clusters already running Istio.',
        tradeoffs: zh
          ? '控制面/数据面资源开销与升级耦合度最高，不建议仅为单集群入口新建网格。'
          : 'Highest resource overhead and upgrade coupling; not recommended solely for simple cluster ingress.',
        reuseNote: zh
          ? '仅在集群已部署 Istio 时建议复用。'
          : 'Recommended to reuse only when Istio is already deployed in the cluster.',
      };
    case 'traefik':
      return {
        id: adapterId,
        isStandardApiOnly: false,
        strengths: zh
          ? '部署轻量、固定 GatewayClass `kubeberth-traefik`，内置包 0.1.0 对应预期控制器 v3.8.3。'
          : 'Lightweight with fixed GatewayClass `kubeberth-traefik`; bundled 0.1.0 targets v3.8.3.',
        tradeoffs: zh
          ? '要求已有标准 Gateway API 1.7 定义；Service 80/443 → 监听 8000/8443，LoadBalancer 可能产生费用。'
          : 'Requires existing Gateway API 1.7 CRDs; Service 80/443 maps to 8000/8443 and LoadBalancer may incur charges.',
        reuseNote: zh
          ? '已有可用的 Traefik GatewayClass 时可直接复用。'
          : 'Reuse an existing Traefik GatewayClass when available.',
      };
    default:
      return {
        id: adapterId,
        isStandardApiOnly: false,
        strengths: zh ? '影响与能力未知，请参考该网关的官方文档。' : 'Capabilities unknown; refer to the gateway documentation.',
        tradeoffs: zh ? '适用代价未知，需结合控制器资源占用与版本兼容性人工评估。' : 'Trade-offs unknown; assess resource usage and compatibility manually.',
        reuseNote: zh ? '确认存在已接受的 GatewayClass 与运行中控制器后再复用。' : 'Confirm an Accepted GatewayClass and running controller before reusing.',
      };
  }
}

const GATEWAY_RELEASE_URLS = new Map<string, string>([
  ['gateway-api', 'https://github.com/kubernetes-sigs/gateway-api/releases'],
  ['envoy-gateway', 'https://github.com/envoyproxy/gateway/releases'],
  ['kong', 'https://github.com/Kong/kubernetes-ingress-controller/releases'],
  ['istio', 'https://github.com/istio/istio/releases'],
  ['traefik', 'https://github.com/traefik/traefik/releases'],
]);

export function assessComponentUpgradeImpact(
  input: {
    id: string;
    name?: string;
    displayName?: string;
    gatewayKind?: string;
    version?: string;
    packageVersion?: string;
    expectedControllerVersion?: string;
    controllerVersion?: string;
  },
  zh: boolean
): UpgradeImpactAssessment {
  const key = (input.gatewayKind || input.id || input.name || '').toLowerCase();
  const packageVersion = (input.packageVersion ?? input.version)?.trim() || undefined;
  const expectedControllerVersion = input.expectedControllerVersion?.trim() || undefined;
  const controllerVersion = input.controllerVersion?.trim() || undefined;
  const matchedGateway =
    KNOWN_GATEWAY_IDS.has(key)
      ? key
      : key.includes('gateway-api')
        ? 'gateway-api'
        : key.includes('envoy-gateway')
          ? 'envoy-gateway'
          : key.includes('kong')
            ? 'kong'
            : key.includes('istio')
              ? 'istio'
              : key.includes('traefik')
                ? 'traefik'
                : '';

  if (matchedGateway === 'gateway-api') {
    return {
      id: input.id,
      roleLabel: zh ? '共享 CRD（标准 API，无独立控制器）' : 'Shared CRDs (Standard API, no standalone controller)',
      hasKnownData: true,
      isStandardApiOnly: true,
      trafficImpact: zh
        ? '变更会影响所有依赖该 CRD 的控制器与路由校验；版本不兼容可导致控制器停止调谐。'
        : 'Changes affect every controller and route validation relying on these CRDs; skew may stop reconciliation.',
      maintenanceWindow: zh
        ? '需在低峰期维护窗口内操作，先在测试集群验证与目标控制器的兼容性。'
        : 'Operate within a low-traffic maintenance window after verifying compatibility in a test cluster.',
      rollbackCondition: zh
        ? '保留旧版 CRD 清单与路由对象备份；若已写入新 schema 字段或 API 版本，降级可能失败。'
        : 'Back up prior CRD manifests and route objects; downgrade may fail if new schema fields are in use.',
      notes: zh
        ? '标准 API 仅包含共享 CRD，无独立控制器；升级平台不会同时升级共享 CRD。'
        : 'Standard API contains shared CRDs only (no standalone controller); platform upgrades do not upgrade shared CRDs.',
      packageVersion,
      officialReleaseUrl: GATEWAY_RELEASE_URLS.get('gateway-api'),
    };
  }

  if (matchedGateway) {
    return {
      id: input.id,
      roleLabel: zh ? '网关控制器 + 数据面 + 共享 CRD' : 'Gateway controller + data plane + shared CRDs',
      hasKnownData: true,
      isStandardApiOnly: false,
      trafficImpact: zh
        ? '控制器、数据面或共享 CRD 变更可能中断长连接（WebSocket、gRPC、TCP、SSE）并造成短时错误。'
        : 'Changes to the controller, data plane, or shared CRDs may drop long-lived connections (WebSocket, gRPC, TCP, SSE) and cause brief errors.',
      maintenanceWindow: zh
        ? '需在维护窗口内操作，提前确认连接排空（drain）、副本数与健康检查。'
        : 'Operate within a maintenance window; verify connection draining, replicas, and health probes first.',
      rollbackCondition: zh
        ? '保留当前控制器镜像/Chart、配置与 CRD 快照；若 CRD schema 已变更，回退前须核对兼容性。'
        : 'Retain current image/chart, config, and CRD snapshots; verify compatibility before rolling back across CRD schema changes.',
      notes: zh
        ? '升级平台不会同时升级该组件；已记录的包版本或预期版本不代表实时控制器版本。'
        : 'Platform upgrades do not upgrade this component; recorded package or expected versions do not represent the live controller version.',
      packageVersion,
      expectedControllerVersion,
      controllerVersion,
      officialReleaseUrl: GATEWAY_RELEASE_URLS.get(matchedGateway),
    };
  }

  return {
    id: input.id,
    roleLabel: zh ? '影响未知（缺少组件角色与版本数据）' : 'Unknown (missing component role and version data)',
    hasKnownData: false,
    trafficImpact: zh
      ? '影响未知：当前没有该组件的控制器/数据面/共享 CRD 变更数据，无法判断是否影响生产流量或长连接。'
      : 'Unknown impact: no controller/data-plane/shared-CRD data is available to determine impact on production traffic or long-lived connections.',
    maintenanceWindow: zh
      ? '影响未知：请先人工确认组件类型、运行副本及依赖关系，再决定是否安排维护窗口。'
      : 'Unknown: confirm component type, replicas, and dependencies manually before scheduling a maintenance window.',
    rollbackCondition: zh
      ? '影响未知：执行任何手动升级前，请先备份当前清单、配置与持久化数据（如 PVC）。'
      : 'Unknown: back up current manifests, configuration, and persistent data (e.g. PVCs) before any manual upgrade.',
    notes: zh
      ? '影响未知：缺少官方升级影响数据，请人工核对。'
      : 'Unknown impact: missing official upgrade impact data; verify manually.',
    packageVersion,
    controllerVersion,
  };
}

export type ClusterArchState = 'amd64' | 'arm64' | 'unknown';

export interface LocalRegistryNotice {
  archState: ClusterArchState;
  installBlocked: boolean;
  summary: string;
  archNote: string;
  constraints: string;
}

export function isLocalRegistryPlugin(plugin: { id?: string; name?: string } | null | undefined): boolean {
  const key = (plugin?.id || plugin?.name || '').trim().toLowerCase();
  return key === 'local-registry';
}

export function getClusterArchState(arch?: string): ClusterArchState {
  const norm = (arch || '').trim().toLowerCase();
  if (norm === 'amd64' || norm === 'x86_64' || norm === 'x64' || norm.endsWith('/amd64')) {
    return 'amd64';
  }
  if (norm === 'arm64' || norm === 'aarch64' || norm.endsWith('/arm64')) {
    return 'arm64';
  }
  return 'unknown';
}

export function getLocalRegistryNotice(arch: string | undefined, zh: boolean): LocalRegistryNotice {
  const archState = getClusterArchState(arch);
  const installBlocked = archState === 'arm64';
  const summary = zh
    ? '内置 Zot 仅适合受控单租户测试；默认未启认证且使用 HTTP。'
    : 'Built-in Zot is for controlled single-tenant testing only; auth is disabled by default and it serves HTTP.';
  const constraints = zh
    ? '仅依赖集群内部 DNS，节点需能解析并拉取；需要默认 StorageClass / PVC。'
    : 'Depends on internal cluster DNS (nodes must resolve and pull) and requires a default StorageClass / PVC.';
  const archNote =
    archState === 'arm64'
      ? zh
        ? '当前集群为 ARM64，内置 Zot 仅支持 AMD64，已禁用默认安装，请接入外部镜像仓库。'
        : 'This cluster is ARM64. Built-in Zot is AMD64-only, so default install is disabled. Connect an external registry instead.'
      : archState === 'amd64'
        ? zh
          ? '内置 Zot 仅支持 AMD64（当前集群为 AMD64）。'
          : 'Built-in Zot is AMD64-only (current cluster is AMD64).'
        : zh
          ? '内置 Zot 仅支持 AMD64；当前节点架构未知，安装前请先核实。'
          : 'Built-in Zot is AMD64-only; current cluster architecture is unknown — verify node arch before installing.';
  return { archState, installBlocked, summary, archNote, constraints };
}
