import type { GatewayAdapterStatus, PluginCatalogEntry } from '../api';
import { getGatewayAdapterState, isLocalRegistryPlugin } from './upgradeGuidance';

export interface ParsedGatewayApiVersion {
  raw: string;
  major: number;
  minor: number;
  patch: number;
}

export type ControllerCompatibilityStatus = 'allowed' | 'blocked' | 'unknown';

export interface ControllerCompatibility {
  status: ControllerCompatibilityStatus;
  recommended: boolean;
  badgeLabel: string;
  reason: string;
}

export type GatewaySetupStepId =
  | 'no-cluster'
  | 'loading'
  | 'status-error'
  | 'ready'
  | 'waiting-entrypoint'
  | 'entrypoint-timeout'
  | 'entrypoint-not-ready'
  | 'controller-ready-need-entrypoint'
  | 'controller-ready-need-select'
  | 'waiting-controller'
  | 'wait-timeout'
  | 'api-only-no-controller'
  | 'not-installed';

export interface GatewaySetupStep {
  id: GatewaySetupStepId;
  tone: 'emerald' | 'indigo' | 'amber' | 'rose' | 'slate';
  title: string;
  summary: string;
  nextActionLabel?: string;
}

export type GatewayWatchMode = 'controller' | 'entrypoint';

export interface PostInstallWatchState {
  clusterId: string;
  pluginId: string;
  mode?: GatewayWatchMode;
  targetGatewayKey?: string;
  startedAt: number;
  attempts: number;
  maxAttempts: number;
  status: 'waiting' | 'timeout' | 'accepted';
}

export interface CompatibilityCheckOptions {
  /** True only when gateway detection succeeded (not loading, no fetch error). */
  httpRouteReadyKnown?: boolean;
  httpRouteReady?: boolean;
}

export interface PartitionedClusterCatalog {
  gatewayControllers: PluginCatalogEntry[];
  registryTrials: PluginCatalogEntry[];
  others: PluginCatalogEntry[];
}

export function isGatewayControllerCatalogEntry(entry: Pick<PluginCatalogEntry, 'id' | 'name' | 'category' | 'gatewayKind'>): boolean {
  const key = (entry.id || entry.name || '').toLowerCase();
  return (
    key === 'traefik' ||
    key === 'envoy-gateway' ||
    entry.category === 'gateway' ||
    !!entry.gatewayKind
  );
}

/**
 * Separates cluster catalog entries into:
 * - gatewayControllers: Traefik, Envoy Gateway, or other gateway controllers (Traefik first)
 * - registryTrials: Zot / local-registry (trial section, never mixed with gateways)
 * - others: any remaining cluster-scoped packages
 */
export function partitionClusterCatalog(entries: PluginCatalogEntry[]): PartitionedClusterCatalog {
  const gatewayControllers: PluginCatalogEntry[] = [];
  const registryTrials: PluginCatalogEntry[] = [];
  const others: PluginCatalogEntry[] = [];

  for (const entry of entries) {
    if (isLocalRegistryPlugin(entry)) {
      registryTrials.push(entry);
    } else if (isGatewayControllerCatalogEntry(entry)) {
      gatewayControllers.push(entry);
    } else {
      others.push(entry);
    }
  }

  gatewayControllers.sort((a, b) => {
    const rank = (e: PluginCatalogEntry) => {
      const id = (e.id || e.name || '').toLowerCase();
      if (id === 'traefik') return 0;
      if (id === 'envoy-gateway') return 1;
      return 2;
    };
    return rank(a) - rank(b);
  });

  return { gatewayControllers, registryTrials, others };
}

/**
 * Parses a Gateway API version string such as "v1.7.0", "1.7.1", or "v1.6.1-rc1".
 * Returns null when missing, empty, or malformed so callers never fabricate compatibility.
 */
export function parseGatewayApiVersion(version?: string | null): ParsedGatewayApiVersion | null {
  if (typeof version !== 'string') return null;
  const trimmed = version.trim();
  if (!trimmed) return null;
  const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:[-+][0-9A-Za-z.-]+)?$/.exec(trimmed);
  if (!match) return null;
  return {
    raw: trimmed.startsWith('v') ? trimmed : `v${trimmed}`,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: match[3] ? Number(match[3]) : 0,
  };
}

/**
 * Evaluates install compatibility of a built-in gateway controller against the
 * cluster's reported Gateway API version.
 *
 * Rules:
 * - Known v1.7+: Envoy Gateway (bundled v1.6.1) is blocked with a clear reason;
 *   Traefik v3.8.3 is recommended because its 1.7+ CRD prerequisite is met.
 * - Known v1.6.x (or < 1.7): Envoy Gateway is allowed; Traefik is blocked until 1.7+ exists.
 * - Unknown / missing / unparseable: neither controller is blocked or falsely recommended.
 */
export function evaluateGatewayCompatibility(
  pluginId: string,
  gatewayApiVersion: string | undefined | null,
  zh: boolean,
  options?: CompatibilityCheckOptions
): ControllerCompatibility {
  const id = (pluginId || '').toLowerCase();
  const parsed = parseGatewayApiVersion(gatewayApiVersion);

  if (id === 'envoy-gateway') {
    if (!parsed) {
      return {
        status: 'unknown',
        recommended: false,
        badgeLabel: zh ? 'API 版本未知' : 'API version unknown',
        reason: zh
          ? '未探测到集群 Gateway API 版本。内置 Envoy Gateway（v1.10.1）配套 API v1.6.1；若集群已是 v1.7+，服务端预检会阻止安装。'
          : 'Cluster Gateway API version was not reported. Bundled Envoy Gateway (v1.10.1) matches API v1.6.1; server preflight will block installation if the cluster already runs v1.7+.',
      };
    }
    if (parsed.major > 1 || (parsed.major === 1 && parsed.minor >= 7)) {
      return {
        status: 'blocked',
        recommended: false,
        badgeLabel: zh ? `与 ${parsed.raw} 不兼容` : `Incompatible with ${parsed.raw}`,
        reason: zh
          ? `当前集群 Gateway API 为 ${parsed.raw}（v1.7+），内置 Envoy Gateway v1.10.1 仅验证到 v1.6.1，已禁用安装以避免降级或冲突。请选用 Traefik 或复用已有网关。`
          : `Cluster Gateway API is ${parsed.raw} (v1.7+). Bundled Envoy Gateway v1.10.1 is only validated up to v1.6.1, so installation is disabled to prevent downgrades or conflicts. Choose Traefik or reuse an existing gateway.`,
      };
    }
    return {
      status: 'allowed',
      recommended: false,
      badgeLabel: zh ? `兼容 ${parsed.raw}` : `Compatible with ${parsed.raw}`,
      reason: zh
        ? `当前集群 Gateway API 为 ${parsed.raw}，在 Envoy Gateway v1.10.1 兼容范围内（配套 v1.6.1）。`
        : `Cluster Gateway API is ${parsed.raw}, within Envoy Gateway v1.10.1 compatibility range (paired with v1.6.1).`,
    };
  }

  if (id === 'traefik') {
    // Only block for missing HTTPRoute CRD when detection definitively succeeded.
    if (options?.httpRouteReadyKnown === true && options.httpRouteReady === false) {
      return {
        status: 'blocked',
        recommended: false,
        badgeLabel: zh ? '缺少 HTTPRoute CRD' : 'Missing HTTPRoute CRD',
        reason: zh
          ? '未检测到 HTTPRoute CRD。Traefik（v3.8.3）不附带 CRD，请先安装 Gateway API 1.7+ 标准共享定义后再安装。'
          : 'HTTPRoute CRD was not detected. Traefik (v3.8.3) ships no CRDs; install Gateway API 1.7+ standard CRDs first.',
      };
    }
    if (!parsed) {
      return {
        status: 'unknown',
        recommended: false,
        badgeLabel: zh ? '需先确认 API 1.7+' : 'Requires API 1.7+',
        reason: zh
          ? '未探测到集群 Gateway API 版本。Traefik（v3.8.3）不自带 CRD，要求集群已安装 Gateway API 1.7+ 标准共享定义。'
          : 'Cluster Gateway API version was not reported. Traefik (v3.8.3) ships no CRDs and requires Gateway API 1.7+ standard CRDs already installed.',
      };
    }
    if (parsed.major > 1 || (parsed.major === 1 && parsed.minor >= 7)) {
      return {
        status: 'allowed',
        recommended: true,
        badgeLabel: zh ? `推荐 · 匹配 ${parsed.raw}` : `Recommended · Matches ${parsed.raw}`,
        reason: zh
          ? `集群已提供 Gateway API ${parsed.raw}（满足 1.7+ 前置条件），推荐安装 Traefik v3.8.3。`
          : `Cluster already provides Gateway API ${parsed.raw} (meets 1.7+ prerequisite). Traefik v3.8.3 is recommended.`,
      };
    }
    return {
      status: 'blocked',
      recommended: false,
      badgeLabel: zh ? `需要 API 1.7+（当前 ${parsed.raw}）` : `Needs API 1.7+ (found ${parsed.raw})`,
      reason: zh
        ? `Traefik（v3.8.3）不附带 CRD，需要集群提供 Gateway API 1.7+；当前为 ${parsed.raw}，请先升级共享定义或改用兼容控制器。`
        : `Traefik (v3.8.3) ships no CRDs and requires Gateway API 1.7+, but the cluster reports ${parsed.raw}. Upgrade shared CRDs first or choose a compatible controller.`,
    };
  }

  return {
    status: 'unknown',
    recommended: false,
    badgeLabel: parsed ? parsed.raw : (zh ? '版本未知' : 'Version unknown'),
    reason: zh
      ? '请以服务端安装预检结果为准。'
      : 'Compatibility is enforced by server-side preflight checks.',
  };
}

export interface GatewaySetupInput {
  hasCluster: boolean;
  loading: boolean;
  error: string;
  adapters: GatewayAdapterStatus[];
  clusterGateways?: string[];
  targetGatewayKey?: string;
  watch: PostInstallWatchState | null;
  activeClusterId: string;
  zh: boolean;
}

/**
 * Returns true only when the specific target controller adapter is Accepted.
 * Never returns true merely because another unrelated controller is ready.
 */
export function isTargetControllerAccepted(
  adapters: GatewayAdapterStatus[],
  targetAdapterId?: string
): boolean {
  if (targetAdapterId) {
    const target = adapters.find((gw) => gw.id === targetAdapterId);
    return !!target && getGatewayAdapterState(target).controllerReady === true;
  }
  return adapters.some((gw) => getGatewayAdapterState(gw).controllerReady === true);
}

/**
 * Returns true only when the exact target adapter reports entrypointReady=true
 * and its readyGateways list contains targetGatewayKey (when specified).
 */
export function isTargetGatewayReady(
  adapters: GatewayAdapterStatus[],
  targetAdapterId?: string,
  targetGatewayKey?: string
): boolean {
  const adapter = targetAdapterId
    ? adapters.find((gw) => gw.id === targetAdapterId)
    : adapters.find((gw) => gw.active);
  if (!adapter) return false;
  const st = getGatewayAdapterState(adapter);
  if (st.controllerReady !== true || st.entrypointReady !== true) return false;
  const ready = st.readyGateways || [];
  if (targetGatewayKey) return ready.includes(targetGatewayKey);
  return ready.length > 0;
}

/**
 * Returns true when the specific target Gateway object (namespace/name) is
 * already present in the cluster even if it is not yet Ready.
 */
export function isTargetGatewayPresent(
  clusterGateways?: string[],
  targetGatewayKey?: string
): boolean {
  if (!targetGatewayKey || !Array.isArray(clusterGateways)) return false;
  return clusterGateways.includes(targetGatewayKey);
}

/**
 * Computes the single primary status and next step displayed at the top of the
 * cluster gateway workflow. Never equates "installed" with "usable".
 */
export function deriveGatewaySetupStep(input: GatewaySetupInput): GatewaySetupStep {
  const {
    hasCluster,
    loading,
    error,
    adapters,
    clusterGateways,
    targetGatewayKey,
    watch,
    activeClusterId,
    zh,
  } = input;

  if (!hasCluster) {
    return {
      id: 'no-cluster',
      tone: 'slate',
      title: zh ? '请先接入集群' : 'Connect a cluster first',
      summary: zh
        ? '接入目标集群后，这里会探测现有网关并引导完成配置。'
        : 'After connecting a cluster, this screen detects existing gateways and guides setup.',
    };
  }

  const watchForCluster = watch && watch.clusterId === activeClusterId ? watch : null;
  const routeDefinitions = adapters.find((gw) => gw.id === 'gateway-api');
  const selectedAdapter = adapters.find((gw) => gw.active);
  const selectedState = getGatewayAdapterState(selectedAdapter || routeDefinitions);
  const anyControllerReady = adapters.some((gw) => getGatewayAdapterState(gw).controllerReady === true);
  const anyControllerUnknown = adapters.some((gw) => getGatewayAdapterState(gw).controllerReady === null);
  const anyApiDetected = adapters.some((gw) => getGatewayAdapterState(gw).apiDetected);
  const effectiveTargetKey = watchForCluster?.targetGatewayKey || targetGatewayKey || '';
  const targetPresent = isTargetGatewayPresent(clusterGateways, effectiveTargetKey);
  const targetReady = !!selectedAdapter && isTargetGatewayReady(adapters, selectedAdapter.id, effectiveTargetKey || undefined);

  if (loading && adapters.length === 0 && !watchForCluster) {
    return {
      id: 'loading',
      tone: 'slate',
      title: zh ? '正在探测集群网关…' : 'Detecting cluster gateways…',
      summary: zh
        ? '正在检查 Gateway API 定义、已接受控制器和可用入口。'
        : 'Checking Gateway API definitions, accepted controllers, and ready entrypoints.',
    };
  }

  if (error || (adapters.length === 0 && !loading && !watchForCluster)) {
    return {
      id: 'status-error',
      tone: 'amber',
      title: zh ? '暂时无法确认网关状态' : 'Unable to verify gateway status',
      summary: zh
        ? '网关状态探测暂时失败，请稍后重新检测。'
        : 'Gateway detection failed temporarily. Re-check in a moment.',
      nextActionLabel: zh ? '重新检测' : 'Re-check',
    };
  }

  if (selectedAdapter && targetReady) {
    const label = selectedAdapter.id === 'gateway-api'
      ? (zh ? 'Kubernetes Gateway API（标准）' : selectedAdapter.name)
      : selectedAdapter.name;
    const readyLabel = effectiveTargetKey || `${selectedState.readyGateways?.length || 0} Gateway`;
    return {
      id: 'ready',
      tone: 'emerald',
      title: zh ? `默认网关已就绪 · ${label}` : `Default gateway ready · ${label}`,
      summary: zh
        ? `控制器已接受且入口已就绪（${readyLabel}）。无需重复安装；如需调整端口或切换网关可在下方高级设置中操作。`
        : `Controller accepted and entrypoint ready (${readyLabel}). No reinstall needed. Adjust ports or switch gateways under advanced settings below.`,
    };
  }

  if (watchForCluster && watchForCluster.mode === 'entrypoint' && watchForCluster.status === 'waiting') {
    return {
      id: 'waiting-entrypoint',
      tone: 'indigo',
      title: zh ? '等待默认网关入口就绪' : 'Waiting for default gateway entrypoint',
      summary: zh
        ? `正在自动探测目标入口 ${effectiveTargetKey || '—'}（第 ${watchForCluster.attempts}/${watchForCluster.maxAttempts} 次）。数据面启动较慢时请稍候，无需重复创建；如长时间未就绪可检查数据面镜像拉取与负载均衡地址。`
        : `Checking target entrypoint ${effectiveTargetKey || '—'} (${watchForCluster.attempts}/${watchForCluster.maxAttempts}). Data-plane startup may take a moment—do not recreate; check image pull and LoadBalancer address if delayed.`,
    };
  }

  if (watchForCluster && watchForCluster.mode === 'entrypoint' && watchForCluster.status === 'timeout') {
    return {
      id: 'entrypoint-timeout',
      tone: 'amber',
      title: zh ? '入口等待就绪超时 · 需诊断' : 'Entrypoint readiness timed out',
      summary: zh
        ? `目标入口 ${effectiveTargetKey || '—'} 尚未达到 Ready 状态，请检查数据面 Pod 镜像拉取、运行日志及负载均衡地址分配情况后重新检测；${targetPresent ? '入口已存在，请勿重复创建。' : '确认无入口后再显式创建。'}`
        : `Target entrypoint ${effectiveTargetKey || '—'} is not Ready yet. Check data-plane Pod image pull, logs, and LoadBalancer address assignment, then re-check. ${targetPresent ? 'Gateway already exists—do not recreate.' : 'Create it only if missing.'}`,
      nextActionLabel: zh ? '重新检测' : 'Re-check',
    };
  }

  if (selectedAdapter && selectedState.controllerReady === true && !targetReady) {
    if (targetPresent) {
      return {
        id: 'entrypoint-not-ready',
        tone: 'amber',
        title: zh ? '入口已存在 · 尚未就绪' : 'Entrypoint exists · Not Ready yet',
        summary: zh
          ? `检测到目标入口 ${effectiveTargetKey} 已创建但尚未就绪，请勿重复创建。请检查数据面镜像拉取与负载均衡地址分配，完成后点击重新检测。`
          : `Target entrypoint ${effectiveTargetKey} already exists but is not Ready—do not recreate it. Check data-plane image pull and LoadBalancer address, then re-check.`,
        nextActionLabel: zh ? '重新检测' : 'Re-check',
      };
    }
    return {
      id: 'controller-ready-need-entrypoint',
      tone: 'indigo',
      title: zh ? '控制器已接受 · 缺少默认入口' : 'Controller accepted · Entrypoint missing',
      summary: selectedState.entrypointReady === false
        ? (zh
            ? `控制器已就绪，但尚无目标 Gateway 入口${effectiveTargetKey ? `（${effectiveTargetKey}）` : ''}。请显式点击下方按钮创建默认网关，等待 Ready 后才算可用。`
            : `Controller is accepted, but target Gateway${effectiveTargetKey ? ` (${effectiveTargetKey})` : ''} is missing. Explicitly create the default gateway below and wait until Ready.`)
        : (zh
            ? '控制器已接受，但入口状态未知，暂不能宣称可用。请重新检测或确认入口配置。'
            : 'Controller is accepted, but entrypoint status is unknown. Re-check or verify the entrypoint configuration.'),
      nextActionLabel: zh ? '创建默认网关入口' : 'Create default gateway',
    };
  }

  if (anyControllerReady && !selectedAdapter) {
    return {
      id: 'controller-ready-need-select',
      tone: 'indigo',
      title: zh ? '已检测到可用控制器 · 请选择默认网关' : 'Controller detected · Select default gateway',
      summary: zh
        ? '集群中已有已接受的网关控制器，无需重复安装。请在下方向导中显式选择要使用的默认网关；平台不会自动切换流量。'
        : 'An accepted gateway controller is already present—no reinstall needed. Explicitly select the default gateway below; KubeBerth never switches traffic automatically.',
      nextActionLabel: zh ? '选用已有网关' : 'Use existing gateway',
    };
  }

  if (watchForCluster && (watchForCluster.mode ?? 'controller') === 'controller' && watchForCluster.status === 'waiting') {
    return {
      id: 'waiting-controller',
      tone: 'indigo',
      title: zh
        ? `已安装 ${watchForCluster.pluginId} · 等待控制器就绪`
        : `Installed ${watchForCluster.pluginId} · Waiting for controller`,
      summary: zh
        ? `正在自动刷新探测（第 ${watchForCluster.attempts}/${watchForCluster.maxAttempts} 次）。仅完成安装不代表网关可用；需等待 GatewayClass Accepted 后再显式选择或创建默认网关。`
        : `Auto-refreshing detection (${watchForCluster.attempts}/${watchForCluster.maxAttempts}). Installed does not mean usable yet; wait for an Accepted GatewayClass, then explicitly select or create the default gateway.`,
    };
  }

  if (watchForCluster && (watchForCluster.mode ?? 'controller') === 'controller' && watchForCluster.status === 'timeout') {
    return {
      id: 'wait-timeout',
      tone: 'amber',
      title: zh
        ? `等待 ${watchForCluster.pluginId} 控制器就绪超时`
        : `Timed out waiting for ${watchForCluster.pluginId}`,
      summary: zh
        ? '安装已提交，但暂时未探测到已接受的 GatewayClass。这可能是镜像拉取较慢或启动失败。请检查 Pod 状态后重试探测，勿将已安装视为可用。'
        : 'Installation completed, but no accepted GatewayClass was detected yet. Image pull may be slow or the controller may have failed to start. Check Pod status and retry detection.',
      nextActionLabel: zh ? '重新检测' : 'Re-check',
    };
  }

  if (anyApiDetected && !anyControllerUnknown) {
    return {
      id: 'api-only-no-controller',
      tone: 'amber',
      title: zh ? '仅有 Gateway API 定义 · 尚无可用控制器' : 'Gateway API CRDs only · No controller ready',
      summary: zh
        ? '仅安装 CRD 不能提供对外流量入口。请先确认是否复用集群已有网关；仅内网访问可跳过，需要对外访问请选择下方控制器安装。'
        : 'CRDs alone do not serve external traffic. Check whether an existing gateway can be reused. Internal-only clusters may skip; external access requires installing a controller below.',
      nextActionLabel: zh ? '选择安装控制器' : 'Choose a controller',
    };
  }

  return {
    id: 'not-installed',
    tone: 'slate',
    title: zh ? '尚未配置可用网关' : 'No usable gateway configured',
    summary: zh
      ? '仅内网访问可跳过网关安装；如需对外访问应用，请先确认是否复用已有网关，或安装下方内置控制器之一。'
      : 'Internal-only clusters can skip gateway setup. For external app access, either reuse an existing gateway or install one of the built-in controllers below.',
    nextActionLabel: zh ? '选择复用或安装' : 'Reuse or install',
  };
}

/**
 * Guards async gateway responses so switching clusters never leaks stale state.
 */
export function shouldApplyClusterResponse(
  requestGeneration: number,
  currentGeneration: number,
  requestClusterId: string,
  activeClusterId: string
): boolean {
  return (
    requestGeneration === currentGeneration &&
    !!requestClusterId &&
    requestClusterId === activeClusterId
  );
}

/**
 * Deduplicates accepted gateway adapters for the selection CTA so that when a
 * concrete controller (e.g. Traefik covering `kubeberth-traefik`) is already
 * accepted, the generic `gateway-api` wrapper is not shown as a duplicate choice.
 * Keeps `gateway-api` only when it covers accepted classes not claimed by any
 * concrete controller (or when no concrete controller is accepted).
 */
export function dedupeAcceptedAdapters(adapters: GatewayAdapterStatus[]): GatewayAdapterStatus[] {
  const selectable = adapters.filter((gw) => getGatewayAdapterState(gw).canSelectDefault);
  const concrete = selectable.filter((gw) => gw.id !== 'gateway-api');
  if (concrete.length === 0) return selectable;

  const coveredClasses = new Set<string>();
  for (const gw of concrete) {
    for (const cls of getGatewayAdapterState(gw).acceptedClasses || []) {
      if (cls) coveredClasses.add(cls);
    }
  }

  const generic = selectable.find((gw) => gw.id === 'gateway-api');
  if (!generic) return concrete;

  const genericClasses = getGatewayAdapterState(generic).acceptedClasses || [];
  const hasUncovered = genericClasses.some((cls) => cls && !coveredClasses.has(cls));
  return hasUncovered ? [...concrete, generic] : concrete;
}

/**
 * Summarizes an offline catalog fetch error without exposing raw DNS resolver
 * addresses, internal endpoints, or credentials on the primary screen.
 */
export function sanitizeCatalogError(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]')
    .replace(/(token|secret|password|auth)=[^&\s"']+/gi, '$1=[redacted]')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, '[dns]')
    .replace(/https?:\/\/[^\s"'<>]+/gi, (match) => {
      try {
        return new URL(match).hostname;
      } catch {
        return '[url]';
      }
    })
    .trim();
}

/**
 * Formats TCPRoute CRD detection status using the actual served version when
 * reported (v1 preferred, v1alpha2 fallback), without hardcoding v1alpha2 or
 * claiming controller TCP traffic readiness.
 */
export function formatTcpRouteStatus(
  adapter: Pick<GatewayAdapterStatus, 'tcpRouteReady' | 'tcpRouteVersion'> | null | undefined,
  zh: boolean
): string {
  if (!adapter?.tcpRouteReady) {
    return zh ? '未检测到 TCPRoute CRD（可选）' : 'No TCPRoute CRD detected (optional)';
  }
  const ver = (adapter.tcpRouteVersion || '').trim();
  const label = ver ? `TCPRoute ${ver}` : 'TCPRoute';
  return zh
    ? `已检测到 ${label} 定义（可选，不代表控制器支持 TCP 流量）`
    : `${label} definition detected (optional; does not guarantee TCP traffic support)`;
}
