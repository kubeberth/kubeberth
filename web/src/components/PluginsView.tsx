import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  ExternalLink,
  Globe,
  Info,
  Package,
  Plus,
  Puzzle,
  RefreshCw,
  Send,
  Settings,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  api,
  Cluster,
  GatewayAdapterStatus,
  Plugin,
  PluginCatalogEntry,
  PluginCatalogSource,
} from '../api';
import { useI18n } from '../i18n';
import {
  dedupeAcceptedAdapters,
  deriveGatewaySetupStep,
  evaluateGatewayCompatibility,
  GatewayWatchMode,
  isTargetControllerAccepted,
  isTargetGatewayReady,
  partitionClusterCatalog,
  PostInstallWatchState,
  sanitizeCatalogError,
  shouldApplyClusterResponse,
} from './gatewaySetupFlow';
import {
  assessComponentUpgradeImpact,
  defaultHttpPortForGatewayClass,
  getBuiltinGatewayPackageMeta,
  getGatewayAdapterGuidance,
  getGatewayAdapterState,
  getLocalRegistryNotice,
  isCrdOnlyAdapter,
  isLocalRegistryPlugin,
  supportsChinaMirrorForPlugin,
  TRAEFIK_GATEWAY_CLASS,
  UpgradeImpactAssessment,
} from './upgradeGuidance';

interface Props {
  cluster?: Cluster;
  plugins: Plugin[];
  onRefreshGlobal: () => void;
}

export const PluginsView: React.FC<Props> = ({
  cluster,
  plugins,
  onRefreshGlobal,
}) => {
  const { lang, t } = useI18n();
  const zh = lang === 'zh';
  const isClusterMode = !!cluster;
  const targetScope: 'cluster' | 'platform' = isClusterMode ? 'cluster' : 'platform';
  const installModes: Record<string, string> = {
    'k8s-manifest': '安装到集群', 'builtin-capability': '内置功能', 'webhook-config': '配置回调地址',
  };
  const pluginTypes: Record<string, string> = {
    'approval-notifier': '审批通知', 'proxy-guardrail': '代理访问限制', 'pipeline-provider': '流水线服务', 'ui-page': '扩展页面',
  };
  const modeLabel = (mode: string) => zh ? installModes[mode] || mode : mode;
  const typeLabel = (type: string) => zh ? pluginTypes[type] || type : type;
  const targetClusterId = cluster?.id || '';
  const targetCluster = cluster;

  const [gateways, setGateways] = useState<GatewayAdapterStatus[]>([]);
  const [gatewayClasses, setGatewayClasses] = useState<string[]>([]);
  const [clusterGateways, setClusterGateways] = useState<string[]>([]);
  const [gatewayApiVersion, setGatewayApiVersion] = useState<string | undefined>(undefined);
  const [gwLoading, setGwLoading] = useState(!!targetClusterId);
  const [gatewayError, setGatewayError] = useState('');
  const [postInstallWatch, setPostInstallWatch] = useState<PostInstallWatchState | null>(null);
  const routeDefinitions = gateways.find((gw) => gw.id === 'gateway-api');
  const selectedAdapter = gateways.find((gw) => gw.active);
  const selectedState = getGatewayAdapterState(selectedAdapter || routeDefinitions);
  const anyControllerReady = gateways.some((gw) => getGatewayAdapterState(gw).controllerReady === true);
  const acceptedAdapters = dedupeAcceptedAdapters(gateways);
  const acceptedClassesForBootstrap =
    (selectedAdapter && getGatewayAdapterState(selectedAdapter).acceptedClasses) ||
    gateways.find((gw) => (getGatewayAdapterState(gw).acceptedClasses?.length || 0) > 0)?.acceptedClasses ||
    [];
  const [bootstrapping, setBootstrapping] = useState(false);
  const [selectedGwClass, setSelectedGwClass] = useState('');
  const [gwHttpPort, setGwHttpPort] = useState<number>(targetCluster?.poolConfig?.gatewayHttpPort || 80);
  const effectiveGwClass =
    selectedGwClass && acceptedClassesForBootstrap.includes(selectedGwClass)
      ? selectedGwClass
      : acceptedClassesForBootstrap[0] || '';

  // v0.4.0 Official Plugin Marketplace & Offline .tgz Installer
  const [catalog, setCatalog] = useState<PluginCatalogEntry[]>([]);
  const [catalogSource, setCatalogSource] = useState<PluginCatalogSource>({
    indexUrl: 'https://kubeberth.github.io/plugins/index.json',
    hasAuthToken: false,
    useChinaMirror: true,
  });
  const [catalogErr, setCatalogErr] = useState('');
  const [installedMap, setInstalledMap] = useState<Record<string, Plugin>>({});
  const [catalogLoading, setCatalogLoading] = useState(true);

  const [showSourceModal, setShowSourceModal] = useState(false);
  const [srcForm, setSrcForm] = useState({ indexUrl: '', authToken: '', useChinaMirror: true });

  const [installTarget, setInstallTarget] = useState<PluginCatalogEntry | null>(null);
  const [installCfg, setInstallCfg] = useState<Record<string, string>>({});
  const [installClusterId, setInstallClusterId] = useState('');
  const [installMirror, setInstallMirror] = useState(true);

  const [showTgzModal, setShowTgzModal] = useState(false);
  const [tgzFile, setTgzFile] = useState<File | null>(null);
  const [tgzClusterId, setTgzClusterId] = useState('');
  const [tgzMirror, setTgzMirror] = useState(true);
  const [tgzStorage, setTgzStorage] = useState('20Gi');

  // v1.0 Real Plugin Uninstall Modal
  const [uninstallTarget, setUninstallTarget] = useState<Plugin | null>(null);
  const [uninstallCleanupK8s, setUninstallCleanupK8s] = useState(true);
  const [uninstallDeletePvc, setUninstallDeletePvc] = useState(false);

  // Read-only Upgrade Notes / Impact Assessment Modal (never executes upgrades)
  const [impactTarget, setImpactTarget] = useState<{
    title: string;
    assessment: UpgradeImpactAssessment;
  } | null>(null);

  const [showAddPlugin, setShowAddPlugin] = useState(false);
  const [plForm, setPlForm] = useState({
    name: '',
    displayName: '',
    type: 'ui-page',
    displayTier: 'global',
    description: '',
    endpoint: '',
    enabled: true,
  });

  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState('');
  const [flashMsg, setFlashMsg] = useState('');
  const [errMsg, setErrMsg] = useState('');

  const gatewayRead = React.useRef(0);
  const activeClusterIdRef = React.useRef(targetClusterId);
  const watchTimerRef = React.useRef<number | null>(null);
  const watchStateRef = React.useRef<PostInstallWatchState | null>(null);
  const watchGenerationRef = React.useRef(0);
  const controllerSectionRef = React.useRef<HTMLDivElement | null>(null);
  activeClusterIdRef.current = targetClusterId;

  const setWatch = (next: PostInstallWatchState | null | ((prev: PostInstallWatchState | null) => PostInstallWatchState | null)) => {
    const resolved = typeof next === 'function' ? next(watchStateRef.current) : next;
    watchStateRef.current = resolved;
    setPostInstallWatch(resolved);
  };

  const stopPostInstallWatch = () => {
    watchGenerationRef.current++;
    if (watchTimerRef.current !== null) {
      window.clearTimeout(watchTimerRef.current);
      watchTimerRef.current = null;
    }
  };

  const loadGateways = async (
    cid: string
  ): Promise<{ adapters: GatewayAdapterStatus[]; gateways: string[]; targetGatewayKey: string } | null> => {
    if (!cid) return null;
    const generation = ++gatewayRead.current;
    setGwLoading(true);
    setGatewayError('');
    try {
      const res = await api.clusterGateways(cid);
      if (!shouldApplyClusterResponse(generation, gatewayRead.current, cid, activeClusterIdRef.current)) {
        return null;
      }
      const nextAdapters = res.adapters || [];
      const nextGateways = res.gateways || [];
      const gwNs = res.gatewayNamespace || targetCluster?.poolConfig?.gatewayNamespace || 'kubeberth-system';
      const gwName = res.gatewayName || targetCluster?.poolConfig?.gatewayName || 'kubeberth-gateway';
      const nextTargetKey = `${gwNs}/${gwName}`;
      setGateways(nextAdapters);
      setGatewayClasses(res.gatewayClasses || []);
      setClusterGateways(nextGateways);
      const reportedVersion = (res as { gatewayApiVersion?: string }).gatewayApiVersion;
      setGatewayApiVersion(typeof reportedVersion === 'string' && reportedVersion.trim() ? reportedVersion.trim() : undefined);

      const currentWatch = watchStateRef.current;
      if (currentWatch && currentWatch.clusterId === cid) {
        const mode: GatewayWatchMode = currentWatch.mode || 'controller';
        const satisfied =
          mode === 'entrypoint'
            ? isTargetGatewayReady(nextAdapters, currentWatch.pluginId, currentWatch.targetGatewayKey || nextTargetKey)
            : isTargetControllerAccepted(nextAdapters, currentWatch.pluginId);
        if (satisfied) {
          stopPostInstallWatch();
          setWatch(null);
        }
      }
      return { adapters: nextAdapters, gateways: nextGateways, targetGatewayKey: nextTargetKey };
    } catch (err: any) {
      if (!shouldApplyClusterResponse(generation, gatewayRead.current, cid, activeClusterIdRef.current)) {
        return null;
      }
      setGatewayError(err.message);
      setGateways([]);
      setGatewayClasses([]);
      setClusterGateways([]);
      setGatewayApiVersion(undefined);
      return null;
    } finally {
      if (shouldApplyClusterResponse(generation, gatewayRead.current, cid, activeClusterIdRef.current)) {
        setGwLoading(false);
      }
    }
  };

  const startGatewayWatch = (opts: {
    cid: string;
    pluginId: string;
    mode: GatewayWatchMode;
    targetGatewayKey?: string;
    maxAttempts?: number;
    intervalMs?: number;
  }) => {
    const { cid, pluginId, mode, targetGatewayKey } = opts;
    const maxAttempts = opts.maxAttempts ?? (mode === 'entrypoint' ? 24 : 18);
    const intervalMs = opts.intervalMs ?? 3500;
    stopPostInstallWatch();
    const watchGen = watchGenerationRef.current;
    const initial: PostInstallWatchState = {
      clusterId: cid,
      pluginId,
      mode,
      targetGatewayKey,
      startedAt: Date.now(),
      attempts: 0,
      maxAttempts,
      status: 'waiting',
    };
    setWatch(initial);

    const poll = async (attempt: number) => {
      if (watchGen !== watchGenerationRef.current || activeClusterIdRef.current !== cid) return;
      if (!watchStateRef.current || watchStateRef.current.clusterId !== cid || watchStateRef.current.mode !== mode) {
        return;
      }
      setWatch((prev) =>
        prev && prev.clusterId === cid && prev.mode === mode
          ? { ...prev, attempts: attempt, status: 'waiting' }
          : prev
      );
      const snapshot = await loadGateways(cid);
      if (watchGen !== watchGenerationRef.current || activeClusterIdRef.current !== cid) return;
      const effectiveKey = targetGatewayKey || snapshot?.targetGatewayKey;
      const satisfied =
        !!snapshot &&
        (mode === 'entrypoint'
          ? isTargetGatewayReady(snapshot.adapters, pluginId, effectiveKey)
          : isTargetControllerAccepted(snapshot.adapters, pluginId));
      if (satisfied) {
        stopPostInstallWatch();
        setWatch(null);
        return;
      }
      if (attempt >= maxAttempts) {
        stopPostInstallWatch();
        setWatch((prev) =>
          prev && prev.clusterId === cid && prev.mode === mode
            ? { ...prev, attempts: attempt, status: 'timeout' }
            : prev
        );
        return;
      }
      watchTimerRef.current = window.setTimeout(() => {
        if (watchGen !== watchGenerationRef.current || activeClusterIdRef.current !== cid) return;
        void poll(attempt + 1);
      }, intervalMs);
    };

    void poll(1);
  };

  const startPostInstallWatch = (cid: string, pluginId: string) => {
    startGatewayWatch({ cid, pluginId, mode: 'controller', maxAttempts: 18, intervalMs: 3500 });
  };

  const loadCatalog = async () => {
    setCatalogLoading(true);
    try {
      const res = await api.getPluginCatalog();
      setCatalog(res.index?.plugins || []);
      setCatalogSource(res.source);
      setCatalogErr(res.fetchError || '');
      setInstalledMap(res.installedByName || {});
    } catch (e: any) {
      setCatalogErr(e.message);
    } finally {
      setCatalogLoading(false);
    }
  };

  useEffect(() => {
    loadCatalog();
  }, []);

  useEffect(() => {
    stopPostInstallWatch();
    gatewayRead.current++;
    setGateways([]);
    setGatewayClasses([]);
    setClusterGateways([]);
    setGatewayApiVersion(undefined);
    setGatewayError('');
    setSelectedGwClass('');
    setWatch(null);
    setInstallTarget(null);
    setInstallClusterId('');
    setTgzClusterId('');
    setFlashMsg('');
    setErrMsg('');
    if (targetClusterId) {
      void loadGateways(targetClusterId);
    } else {
      setGwLoading(false);
    }
    return () => {
      stopPostInstallWatch();
      gatewayRead.current++;
    };
  }, [targetClusterId]);

  useEffect(() => {
    const fallback = targetCluster?.poolConfig?.gatewayHttpPort || 80;
    setGwHttpPort(defaultHttpPortForGatewayClass(effectiveGwClass, fallback));
  }, [targetCluster?.id, targetCluster?.poolConfig?.gatewayHttpPort, effectiveGwClass]);

  const openInstallModal = (entry: PluginCatalogEntry) => {
    const allowMirror = supportsChinaMirrorForPlugin(entry);
    const defaults: Record<string, string> = {};
    for (const f of entry.configSchema || []) {
      if (f.key === 'useChinaMirror' && !allowMirror) continue;
      if (f.default !== undefined && f.default !== null) {
        defaults[f.key] = String(f.default);
      }
    }
    setInstallTarget(entry);
    setInstallCfg(defaults);
    setInstallClusterId(targetClusterId);
    setInstallMirror(allowMirror ? catalogSource.useChinaMirror : false);
    setErrMsg('');
  };

  const handleInstallCatalog = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!installTarget) return;
    const lockedClusterId = isClusterMode ? (installClusterId || targetClusterId) : '';
    const installedId = (installTarget.id || installTarget.name || '').toLowerCase();
    const isGatewayPkg =
      installedId === 'traefik' ||
      installedId === 'envoy-gateway' ||
      installTarget.category === 'gateway' ||
      !!installTarget.gatewayKind;
    if (isClusterMode && !lockedClusterId) {
      setErrMsg(zh ? '未锁定目标集群，已取消安装。' : 'Target cluster is not locked; install cancelled.');
      return;
    }
    setSaving(true);
    setErrMsg('');
    try {
      const res = await api.installCatalogPlugin({
        targetScope,
        pluginId: installTarget.id,
        source: installTarget.builtin ? 'builtin' : undefined,
        clusterId: isClusterMode ? lockedClusterId : undefined,
        config: installCfg,
        useChinaMirror: installMirror,
      });
      setInstallTarget(null);
      await onRefreshGlobal();
      await loadCatalog();
      if (isClusterMode && activeClusterIdRef.current !== lockedClusterId) {
        return;
      }
      const extra = res.autoRegisteredRegistry ? ` · ${zh ? '镜像仓库' : 'Registry'} ${res.autoRegisteredRegistry}` : '';
      if (isGatewayPkg) {
        // Post-install watch banner shows live progress instead of a sticky waiting flash message.
        setFlashMsg('');
        if (isClusterMode && lockedClusterId) {
          startPostInstallWatch(lockedClusterId, installTarget.id);
        }
      } else {
        setFlashMsg(zh
          ? `已安装 ${res.plugin.displayName} v${res.version}（已应用 ${res.appliedResources?.length || 0} 项集群资源）。${extra}`
          : `Installed ${res.plugin.displayName} v${res.version} (${res.appliedResources?.length || 0} K8s resources).${extra}`
        );
        setTimeout(() => setFlashMsg(''), 6000);
        if (isClusterMode && lockedClusterId) {
          await loadGateways(lockedClusterId);
        }
      }
    } catch (err: any) {
      setErrMsg(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleInstallTgz = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tgzFile) return;
    const lockedClusterId = isClusterMode ? (tgzClusterId || targetClusterId) : '';
    setSaving(true);
    setErrMsg('');
    try {
      const res = await api.installPluginTGZ(tgzFile, {
        targetScope,
        clusterId: isClusterMode ? lockedClusterId : undefined,
        useChinaMirror: tgzMirror,
        config: isClusterMode && tgzStorage ? { storageSize: tgzStorage } : undefined,
      });
      setShowTgzModal(false);
      setTgzFile(null);
      await onRefreshGlobal();
      await loadCatalog();
      if (isClusterMode && activeClusterIdRef.current !== lockedClusterId) {
        return;
      }
      const extra = res.autoRegisteredRegistry ? ` · ${zh ? '已自动注册镜像仓库' : 'Auto-registered registry'} ${res.autoRegisteredRegistry}` : '';
      setFlashMsg(zh
        ? `已离线安装 ${res.plugin.displayName} v${res.version}，已应用 ${res.appliedResources?.length || 0} 项集群资源。${extra}`
        : `Offline .tgz installed: ${res.plugin.displayName} v${res.version} (${res.appliedResources?.length || 0} K8s resources)${extra}`
      );
      setTimeout(() => setFlashMsg(''), 6000);
      if (isClusterMode && lockedClusterId) {
        await loadGateways(lockedClusterId);
      }
    } catch (err: any) {
      setErrMsg(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleSaveCatalogSource = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await api.updatePluginCatalogSource({
        indexUrl: srcForm.indexUrl,
        authToken: srcForm.authToken || undefined,
        useChinaMirror: srcForm.useChinaMirror,
      });
      setShowSourceModal(false);
      await loadCatalog();
    } catch (err: any) {
      alert(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleActivateGateway = async (adapterId: string) => {
    if (!targetCluster) return;
    const lockedClusterId = targetCluster.id;
    const targetGatewayKey = `${targetCluster.poolConfig?.gatewayNamespace || 'kubeberth-system'}/${targetCluster.poolConfig?.gatewayName || 'kubeberth-gateway'}`;
    setSaving(true);
    try {
      await api.updateClusterPoolConfig(lockedClusterId, {
        ...targetCluster.poolConfig,
        gatewayPlugin: adapterId,
        routeProvider: adapterId,
      });
      await onRefreshGlobal();
      if (activeClusterIdRef.current !== lockedClusterId) return;
      if (adapterId) {
        startGatewayWatch({
          cid: lockedClusterId,
          pluginId: adapterId,
          mode: 'entrypoint',
          targetGatewayKey,
          maxAttempts: 24,
          intervalMs: 3500,
        });
      } else {
        stopPostInstallWatch();
        setWatch(null);
        await loadGateways(lockedClusterId);
      }
    } catch (err: any) {
      alert(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleBootstrapGateway = async () => {
    if (!targetCluster) return;
    const lockedClusterId = targetCluster.id;
    const gwName = targetCluster.poolConfig?.gatewayName || 'kubeberth-gateway';
    const gwNamespace = targetCluster.poolConfig?.gatewayNamespace || 'kubeberth-system';
    const gwPlugin = selectedAdapter?.id || targetCluster.poolConfig?.gatewayPlugin || 'gateway-api';
    const targetGatewayKey = `${gwNamespace}/${gwName}`;
    setBootstrapping(true);
    try {
      await api.bootstrapGateway(lockedClusterId, {
        gatewayPlugin: gwPlugin,
        gatewayClassName: effectiveGwClass,
        gatewayName: gwName,
        gatewayNamespace: gwNamespace,
        gatewayHttpPort: gwHttpPort || defaultHttpPortForGatewayClass(effectiveGwClass, 80),
      });
      setFlashMsg('');
      await onRefreshGlobal();
      if (activeClusterIdRef.current !== lockedClusterId) return;
      startGatewayWatch({
        cid: lockedClusterId,
        pluginId: gwPlugin,
        mode: 'entrypoint',
        targetGatewayKey,
        maxAttempts: 24,
        intervalMs: 3500,
      });
    } catch (err: any) {
      alert(err.message);
    } finally {
      setBootstrapping(false);
    }
  };

  const handleAddPlugin = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setErrMsg('');
    try {
      const uiSlots =
        plForm.displayTier === 'global'
          ? ['sidebar']
          : plForm.displayTier === 'space'
          ? ['space-tab']
          : [];
      await api.createPlugin({
        ...plForm,
        uiSlots,
      });
      setShowAddPlugin(false);
      setPlForm({
        name: '',
        displayName: '',
        type: 'ui-page',
        displayTier: 'global',
        description: '',
        endpoint: '',
        enabled: true,
      });
      onRefreshGlobal();
    } catch (err: any) {
      setErrMsg(err.message);
    } finally {
      setSaving(false);
    }
  };

  const tierLabel = (tier: string) => {
    if (tier === 'global') return t.clusters.tierGlobal;
    if (tier === 'space') return t.clusters.tierSpace;
    return isClusterMode ? (zh ? '集群组件' : 'Cluster Component') : t.clusters.tierInfra;
  };

  const scopedPlugins = plugins.filter((pl) =>
    isClusterMode
      ? pl.config?.installMode === 'k8s-manifest' && (!pl.config?.clusterId || pl.config.clusterId === targetClusterId)
      : pl.config?.installMode !== 'k8s-manifest' && pl.type !== 'approval-notifier'
  );
  const scopedCatalog = catalog.filter((entry) =>
    isClusterMode ? entry.installMode === 'k8s-manifest' : entry.installMode !== 'k8s-manifest'
  );
  const { gatewayControllers, registryTrials, others: otherClusterComponents } =
    partitionClusterCatalog(scopedCatalog);
  const configuredGatewayKey = `${targetCluster?.poolConfig?.gatewayNamespace || 'kubeberth-system'}/${targetCluster?.poolConfig?.gatewayName || 'kubeberth-gateway'}`;
  const httpRouteReadyKnown = !gwLoading && !gatewayError && !!routeDefinitions;
  const setupStep = deriveGatewaySetupStep({
    hasCluster: !!targetCluster,
    loading: gwLoading,
    error: gatewayError,
    adapters: gateways,
    clusterGateways,
    targetGatewayKey: configuredGatewayKey,
    watch: postInstallWatch,
    activeClusterId: targetClusterId,
    zh,
  });
  const activeWatch = postInstallWatch && postInstallWatch.clusterId === targetClusterId ? postInstallWatch : null;
  const setupToneClass = {
    emerald: 'border-emerald-200 dark:border-emerald-400/30 bg-emerald-50/70 dark:bg-emerald-500/10 text-emerald-900 dark:text-emerald-100',
    indigo: 'border-indigo-200 dark:border-indigo-400/30 bg-indigo-50/70 dark:bg-indigo-500/10 text-indigo-900 dark:text-indigo-100',
    amber: 'border-amber-200 dark:border-amber-400/30 bg-amber-50/80 dark:bg-amber-500/10 text-amber-900 dark:text-amber-100',
    rose: 'border-rose-200 dark:border-rose-400/30 bg-rose-50/80 dark:bg-rose-500/10 text-rose-900 dark:text-rose-100',
    slate: 'border-slate-200 dark:border-white/10 bg-slate-50/80 dark:bg-zinc-950/60 text-slate-800 dark:text-zinc-200',
  }[setupStep.tone];

  const renderGatewayControllerCards = () => (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
      {gatewayControllers.map((entry) => {
        const inst = installedMap[entry.id] || installedMap[entry.name];
        const installedHere = inst && inst.config?.clusterId === targetClusterId;
        const pkgMeta = getBuiltinGatewayPackageMeta(entry, zh);
        const compat = evaluateGatewayCompatibility(entry.id || entry.name, gatewayApiVersion, zh, {
          httpRouteReadyKnown,
          httpRouteReady: routeDefinitions?.httpRouteReady,
        });
        const isEnvoy = (entry.id || entry.name || '').toLowerCase() === 'envoy-gateway';
        const isBlocked = !installedHere && compat.status === 'blocked';
        const isInstalledOrAccepted = !!installedHere || anyControllerReady;
        const showRecommended = compat.recommended && !isInstalledOrAccepted;
        const useCaseText = isEnvoy
          ? (zh
              ? '适合已有 Gateway API v1.6.x 的环境，或需要 Envoy 策略与 TCP 路由能力。'
              : 'For Gateway API v1.6.x clusters or Envoy policy / TCP routing needs.')
          : (zh
              ? '适合 Gateway API 1.7+ 共享定义环境，轻量部署 HTTP/HTTPS 入口。'
              : 'Lightweight HTTP/HTTPS entrypoint for Gateway API 1.7+ shared CRDs.');

        return (
          <div
            key={entry.id}
            className={`rounded-2xl border p-4 flex flex-col justify-between gap-3 ${
              showRecommended
                ? 'border-indigo-300 dark:border-indigo-400/50 bg-indigo-50/30 dark:bg-indigo-500/5'
                : 'border-slate-200/80 dark:border-white/10 bg-white/80 dark:bg-zinc-900/70'
            }`}
          >
            <div className="space-y-2">
              <div className="flex items-start justify-between gap-2 flex-wrap">
                <div className="min-w-0">
                  <div className="font-semibold text-sm text-slate-900 dark:text-white flex items-center gap-1.5 flex-wrap">
                    <span>{zh && entry.displayNameZh ? entry.displayNameZh : entry.displayName}</span>
                    {installedHere && (
                      <span className="px-2 py-0.5 text-[10px] font-semibold rounded-full bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-400/25">
                        {zh ? '已安装' : 'Installed'}
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] kb-mono text-slate-500 dark:text-zinc-400 mt-0.5">
                    {zh
                      ? `插件包 v${entry.version}${pkgMeta?.expectedControllerVersion ? ` · 预期控制器 ${pkgMeta.expectedControllerVersion}` : ''}`
                      : `Package v${entry.version}${pkgMeta?.expectedControllerVersion ? ` · Controller ${pkgMeta.expectedControllerVersion}` : ''}`}
                  </div>
                </div>
                {!(installedHere && compat.recommended) && (
                  <span
                    className={`px-2 py-0.5 text-[10px] font-semibold rounded-full border shrink-0 ${
                      compat.status === 'blocked'
                        ? 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-400/30'
                        : showRecommended
                          ? 'bg-indigo-600 text-white border-indigo-600'
                          : compat.status === 'allowed'
                            ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-400/25'
                            : 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 border-slate-200 dark:border-white/10'
                    }`}
                  >
                    {showRecommended ? compat.badgeLabel : (compat.recommended ? (zh ? '兼容当前 API' : 'Compatible') : compat.badgeLabel)}
                  </span>
                )}
              </div>

              <p className="text-xs text-slate-600 dark:text-zinc-300 leading-relaxed">{useCaseText}</p>

              {isBlocked && (
                <div
                  role="alert"
                  className="text-xs text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-400/30 rounded-xl p-2.5 leading-relaxed"
                >
                  {compat.reason}
                </div>
              )}

              {pkgMeta && (
                <details className="text-[11px] text-slate-500 dark:text-zinc-400 space-y-1">
                  <summary className="cursor-pointer font-medium text-slate-600 dark:text-zinc-300">
                    {zh ? '技术参数与风险说明' : 'Technical details & risks'}
                  </summary>
                  <div className="pt-1 space-y-1 leading-relaxed">
                    {pkgMeta.gatewayClassName && (
                      <p className="kb-mono">GatewayClass: {pkgMeta.gatewayClassName}</p>
                    )}
                    <p>{pkgMeta.compatibilityNote}</p>
                    {pkgMeta.listenerNote && <p>{pkgMeta.listenerNote}</p>}
                    {pkgMeta.costWarning && <p className="text-amber-700 dark:text-amber-300 font-medium">{pkgMeta.costWarning}</p>}
                    <p>{pkgMeta.nonSwitchNote}</p>
                  </div>
                </details>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t border-slate-100 dark:border-white/10">
              <span className="text-[10px] kb-mono text-slate-400">
                {entry.builtin ? (zh ? '内置离线包' : 'Built-in') : modeLabel(entry.installMode)}
              </span>
              {installedHere ? (
                <button
                  type="button"
                  onClick={() =>
                    setImpactTarget({
                      title: zh && entry.displayNameZh ? entry.displayNameZh : entry.displayName,
                      assessment: assessComponentUpgradeImpact(
                        {
                          id: inst.name || entry.id,
                          name: inst.name || entry.name,
                          displayName: inst.displayName || entry.displayName,
                          gatewayKind: inst.gatewayKind || entry.gatewayKind,
                          packageVersion: inst.config?.version,
                          expectedControllerVersion: inst.config?.expectedControllerVersion,
                          controllerVersion: inst.config?.controllerVersion,
                        },
                        zh
                      ),
                    })
                  }
                  className="kb-btn-secondary py-1 px-3 text-xs"
                >
                  <Info className="w-3.5 h-3.5" />
                  {zh ? '升级说明 / 影响评估' : 'Upgrade Notes'}
                </button>
              ) : (
                <button
                  type="button"
                  disabled={isBlocked}
                  onClick={() => openInstallModal(entry)}
                  className="kb-btn-primary py-1 px-3 text-xs disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Download className="w-3.5 h-3.5" />
                  {isBlocked
                    ? (zh ? '当前版本不兼容' : 'Incompatible')
                    : (zh ? `安装 ${entry.id === 'traefik' ? 'Traefik' : entry.id === 'envoy-gateway' ? 'Envoy' : ''}` : `Install ${entry.id === 'traefik' ? 'Traefik' : entry.id === 'envoy-gateway' ? 'Envoy' : ''}`).trim()}
                </button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );

  return (
    <div className="space-y-5 min-w-0 max-w-full">
      <div className="flex flex-wrap lg:flex-nowrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight">
            {isClusterMode
              ? zh ? `网关与集群组件 · ${targetCluster?.name}` : `Gateway & Components · ${targetCluster?.name}`
              : t.clusters.pluginsTitle}
          </h1>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
            {isClusterMode
              ? zh
                ? '按当前集群状态完成网关配置；仅内网访问可跳过，需要对外访问再选择复用或安装控制器。'
                : 'Follow the guided gateway status below. Internal-only clusters may skip; external access requires a gateway.'
              : zh
                ? '安装可独立扩展的平台插件及外部 Webhook 集成；审批通知机器人请在「审批中心 → 通知渠道」统一管理。'
                : 'Install standalone platform extensions and external webhooks. Manage approval bots under Approvals → Notification Channels.'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto max-w-full">
          <button
            onClick={() => {
              setErrMsg('');
              setTgzClusterId(targetClusterId);
              setShowTgzModal(true);
            }}
            className="kb-btn-secondary"
          >
            <Upload className="w-4 h-4 text-cyan-500" />
            {lang === 'zh' ? '离线导入 .tgz' : 'Import .tgz'}
          </button>
          <button
            onClick={() => {
              setSrcForm({ indexUrl: catalogSource.indexUrl, authToken: '', useChinaMirror: catalogSource.useChinaMirror });
              setShowSourceModal(true);
            }}
            className="kb-btn-secondary"
          >
            <Settings className="w-4 h-4 text-slate-500" />
            {isClusterMode
              ? (zh ? '组件源设置' : 'Component Source')
              : (zh ? '目录源设置' : 'Catalog Source')}
          </button>
          {!isClusterMode && (
            <button onClick={() => { setErrMsg(''); setShowAddPlugin(true); }} className="kb-btn-primary">
              <Plus className="w-4 h-4" />
              {t.clusters.addPlugin}
            </button>
          )}
        </div>
      </div>

      {flashMsg && (
        <div className="text-xs text-emerald-700 dark:text-emerald-300 bg-emerald-50/80 dark:bg-emerald-500/10 border border-emerald-200/80 dark:border-emerald-400/20 rounded-xl p-3 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span className="break-words">{flashMsg}</span>
        </div>
      )}

      {/* Cluster Mode: Guided Gateway Setup Workflow */}
      {isClusterMode && (
        <div className="kb-card p-5 space-y-5">
          {/* Current Status + Single Next Step */}
          <div className={`rounded-2xl border p-4 space-y-3 ${setupToneClass}`}>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <Globe className="w-4 h-4 shrink-0" />
                  <h2 className="text-sm font-semibold">{setupStep.title}</h2>
                  {gatewayApiVersion && (
                    <span className="px-2 py-0.5 text-[10px] font-semibold kb-mono rounded-full bg-white/80 dark:bg-zinc-900/70 border border-current/15">
                      Gateway API {gatewayApiVersion}
                    </span>
                  )}
                </div>
                <p className="text-xs opacity-90 leading-relaxed break-words">{setupStep.summary}</p>
                {setupStep.id === 'status-error' && gatewayError && (
                  <details className="text-[11px] opacity-80">
                    <summary className="cursor-pointer">{zh ? '查看原因' : 'Show details'}</summary>
                    <p className="kb-mono break-words pt-1">{sanitizeCatalogError(gatewayError)}</p>
                  </details>
                )}
                {routeDefinitions && (
                  <p className="text-[11px] opacity-75">
                    {routeDefinitions.httpRouteReady ? t.clusters.httpReady : t.clusters.httpMissing}
                    {' · '}
                    {routeDefinitions.tcpRouteReady ? t.clusters.tcpReady : t.clusters.tcpMissing}
                  </p>
                )}
              </div>
              {targetCluster && (
                <button
                  type="button"
                  onClick={() => {
                    void loadGateways(targetCluster.id);
                    void loadCatalog();
                  }}
                  className="kb-btn-secondary py-1 px-2.5 text-xs shrink-0"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${gwLoading ? 'animate-spin' : ''}`} />
                  {zh ? '重新检测' : 'Re-check'}
                </button>
              )}
            </div>

            {/* Single Contextual Primary Action */}
            {targetCluster && setupStep.id === 'controller-ready-need-select' && acceptedAdapters.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                {acceptedAdapters.map((gw) => (
                  <button
                    key={gw.id}
                    type="button"
                    disabled={saving}
                    onClick={() => handleActivateGateway(gw.id)}
                    className="kb-btn-primary py-1.5 px-3 text-xs"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    {zh ? `选用 ${gw.id === 'gateway-api' ? '标准 Gateway API' : gw.name}` : `Use ${gw.name}`}
                  </button>
                ))}
                <span className="text-[11px] opacity-80">
                  {zh
                    ? '选用后可能自动初始化默认网关入口并转为 Ready。'
                    : 'Selecting may initialize the default gateway entrypoint and become Ready.'}
                </span>
              </div>
            )}

            {targetCluster && setupStep.id === 'controller-ready-need-entrypoint' && (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  disabled={bootstrapping || !anyControllerReady}
                  onClick={handleBootstrapGateway}
                  className="kb-btn-primary py-1.5 px-3 text-xs disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Sparkles className={`w-3.5 h-3.5 ${bootstrapping ? 'animate-spin' : ''}`} />
                  {zh ? '创建默认网关入口' : 'Create default gateway'}
                </button>
                <span className="text-[11px] opacity-80">
                  {effectiveGwClass
                    ? `GatewayClass: ${effectiveGwClass} · ${zh ? '端口' : 'Port'} ${gwHttpPort || 80}`
                    : (zh ? '可在下方高级设置调整端口与 GatewayClass' : 'Adjust port & GatewayClass in advanced settings below')}
                </span>
              </div>
            )}

            {targetCluster && (setupStep.id === 'waiting-controller' || setupStep.id === 'waiting-entrypoint') && activeWatch && (
              <div className="text-[11px] flex flex-wrap items-center gap-2 pt-1">
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <RefreshCw className="w-3 h-3 animate-spin" />
                  {setupStep.id === 'waiting-entrypoint'
                    ? (zh
                        ? `自动检测入口中（${activeWatch.attempts}/${activeWatch.maxAttempts}）…`
                        : `Checking entrypoint (${activeWatch.attempts}/${activeWatch.maxAttempts})…`)
                    : (zh
                        ? `自动探测中（${activeWatch.attempts}/${activeWatch.maxAttempts}），等待 GatewayClass Accepted…`
                        : `Auto-checking (${activeWatch.attempts}/${activeWatch.maxAttempts}) for Accepted GatewayClass…`)}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    stopPostInstallWatch();
                    setWatch(null);
                  }}
                  className="underline opacity-80 hover:opacity-100 cursor-pointer"
                >
                  {zh ? '停止自动刷新' : 'Stop polling'}
                </button>
              </div>
            )}
          </div>

          {catalogErr && (
            <div className="text-xs text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-400/25 rounded-xl p-3 space-y-1">
              <p>{zh ? '在线目录暂时离线（内置离线控制器仍可使用）。' : 'Online catalog is temporarily offline (built-in controllers remain available).'}</p>
              <details className="text-[11px] opacity-80">
                <summary className="cursor-pointer">{zh ? '查看原因' : 'Show details'}</summary>
                <p className="kb-mono break-words pt-1">{sanitizeCatalogError(catalogErr)}</p>
              </details>
            </div>
          )}

          {/* Side-by-side installable controllers */}
          {gatewayControllers.length > 0 && (
            (setupStep.id === 'ready' ||
              setupStep.id === 'waiting-entrypoint' ||
              setupStep.id === 'entrypoint-timeout' ||
              setupStep.id === 'entrypoint-not-ready' ||
              setupStep.id === 'controller-ready-need-select' ||
              setupStep.id === 'controller-ready-need-entrypoint') ? (
              <details ref={controllerSectionRef as React.RefObject<HTMLDetailsElement>} className="space-y-3">
                <summary className="cursor-pointer text-xs font-medium text-slate-600 dark:text-zinc-300">
                  {setupStep.id === 'ready'
                    ? (zh ? '查看其他内置网关控制器（当前已有就绪网关，通常无需安装）' : 'View built-in controllers (reinstall normally not needed)')
                    : (zh ? '查看内置网关控制器（已检测到可用控制器，通常无需重复安装）' : 'View built-in controllers (controller already detected)')}
                </summary>
                <div className="pt-2">{renderGatewayControllerCards()}</div>
              </details>
            ) : (
              <div ref={controllerSectionRef} className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-zinc-400">
                    {zh ? '选择内置网关控制器' : 'Built-in Gateway Controllers'}
                  </h3>
                  <span className="text-[11px] text-slate-500 dark:text-zinc-400">
                    {zh ? '安装完成后不会自动切换现有默认网关' : 'Installing never switches the default gateway automatically'}
                  </span>
                </div>
                {renderGatewayControllerCards()}
              </div>
            )
          )}

          {/* Collapsed Advanced Settings & Raw Detection */}
          {targetCluster && (
            <details className="rounded-xl border border-slate-200/80 dark:border-white/10 bg-slate-50/50 dark:bg-zinc-950/40 p-3.5 space-y-3">
              <summary className="cursor-pointer text-xs font-semibold text-slate-700 dark:text-zinc-200">
                {zh ? '高级设置与原始探测详情' : 'Advanced settings & raw detection'}
              </summary>
              <div className="pt-2 space-y-4">
                <div className="flex flex-wrap items-center gap-2.5 text-xs">
                  {acceptedClassesForBootstrap.length > 0 && (
                    <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-600 dark:text-zinc-300">
                      <span>GatewayClass</span>
                      <select
                        value={effectiveGwClass}
                        onChange={(e) => {
                          const nextClass = e.target.value;
                          setSelectedGwClass(nextClass);
                          setGwHttpPort(defaultHttpPortForGatewayClass(nextClass, targetCluster.poolConfig?.gatewayHttpPort || 80));
                        }}
                        className="px-2 py-1 text-xs kb-mono rounded-lg bg-white dark:bg-zinc-900 border border-slate-200 dark:border-white/10 text-slate-800 dark:text-zinc-100"
                      >
                        {acceptedClassesForBootstrap.map((cls) => (
                          <option key={cls} value={cls}>{cls}</option>
                        ))}
                      </select>
                    </label>
                  )}
                  <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-600 dark:text-zinc-300">
                    <span>{zh ? 'HTTP 端口' : 'HTTP port'}</span>
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      value={gwHttpPort}
                      onChange={(e) => setGwHttpPort(Number(e.target.value) || defaultHttpPortForGatewayClass(effectiveGwClass, 80))}
                      className="w-20 px-2 py-1 text-xs kb-mono rounded-lg bg-white dark:bg-zinc-900 border border-slate-200 dark:border-white/10 text-slate-800 dark:text-zinc-100"
                    />
                  </label>
                  <button
                    type="button"
                    disabled={bootstrapping || !anyControllerReady}
                    onClick={handleBootstrapGateway}
                    className="kb-btn-secondary py-1 px-2.5 text-xs disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <Sparkles className={`w-3.5 h-3.5 text-indigo-500 ${bootstrapping ? 'animate-spin' : ''}`} />
                    {t.clusters.bootstrapGw}
                  </button>
                  {!anyControllerReady && (
                    <span className="text-[11px] text-amber-700 dark:text-amber-300">
                      {zh ? '需先有已接受的控制器（Accepted GatewayClass）才能初始化入口。' : 'Requires an Accepted GatewayClass before bootstrapping.'}
                    </span>
                  )}
                </div>

                {effectiveGwClass === TRAEFIK_GATEWAY_CLASS && (
                  <p className="text-[11px] text-slate-500 dark:text-zinc-400">
                    {zh ? 'Service 80 对外 → 监听 8000（HTTPS 443 → 8443）' : 'Service 80 external → listener 8000 (HTTPS 443 → 8443)'}
                  </p>
                )}

                <div className="text-[11px] kb-mono text-slate-500 dark:text-zinc-400 space-y-1">
                  <p className="break-words">Gateway API · {gatewayApiVersion || (zh ? '未上报' : 'not reported')}</p>
                  <p className="break-words">GatewayClass · {gatewayClasses.join(', ') || '—'}</p>
                  <p className="break-words">Accepted GatewayClass · {selectedState.acceptedClasses ? (selectedState.acceptedClasses.join(', ') || '—') : (zh ? '未知' : 'unknown')}</p>
                  <p className="break-words">Gateway · {clusterGateways.join(', ') || '—'}</p>
                  <p className="break-words">Ready Gateway · {selectedState.readyGateways ? (selectedState.readyGateways.join(', ') || '—') : (zh ? '未知' : 'unknown')}</p>
                  {gateways.map((gw) => gw.detectedDetail && (
                    <p className="break-words" key={gw.id}>{gw.id} · {gw.detectedDetail}</p>
                  ))}
                </div>

                {gateways.length > 0 && (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {gateways.map((gw) => {
                      const guidance = getGatewayAdapterGuidance(gw.id, zh);
                      const gwState = getGatewayAdapterState(gw);
                      const crdOnly = isCrdOnlyAdapter(gw);
                      const canActivate = gwState.canSelectDefault;
                      const disableReason = gwState.controllerReady === null
                        ? (zh ? '控制器状态未知，不可选作默认网关。' : 'Controller status unknown; cannot select.')
                        : crdOnly
                          ? (zh ? '仅检测到 CRD，无已接受控制器。' : 'CRD-only without accepted controller.')
                          : !canActivate
                            ? (zh ? '未检测到 Accepted GatewayClass。' : 'No Accepted GatewayClass detected.')
                            : '';
                      return (
                        <div
                          key={gw.id}
                          className={`rounded-xl border p-3.5 flex flex-col justify-between gap-2.5 ${
                            gw.active
                              ? 'border-indigo-400/80 dark:border-indigo-400/50 bg-indigo-50/40 dark:bg-indigo-500/10'
                              : 'border-slate-200/80 dark:border-white/10 bg-white/80 dark:bg-zinc-900/70'
                          }`}
                        >
                          <div className="space-y-1">
                            <div className="flex items-center justify-between gap-2 flex-wrap">
                              <span className="font-semibold text-xs text-slate-900 dark:text-white">
                                {zh && gw.id === 'gateway-api' ? 'Kubernetes Gateway API（标准）' : gw.name}
                              </span>
                              {gw.active && (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-semibold rounded-full bg-indigo-600 text-white">
                                  <CheckCircle2 className="w-3 h-3" />
                                  {t.clusters.activeBadge}
                                </span>
                              )}
                            </div>
                            <p className="text-[11px] text-slate-500 dark:text-zinc-400 leading-relaxed">{guidance.strengths}</p>
                            {!gw.active && disableReason && (
                              <p className="text-[11px] text-amber-700 dark:text-amber-300">{disableReason}</p>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 dark:border-white/10">
                            <button
                              type="button"
                              onClick={() =>
                                setImpactTarget({
                                  title: zh && gw.id === 'gateway-api' ? 'Kubernetes Gateway API（标准）' : gw.name,
                                  assessment: assessComponentUpgradeImpact(
                                    { id: gw.id, name: gw.name, gatewayKind: gw.id },
                                    zh
                                  ),
                                })
                              }
                              className="kb-btn-secondary py-1 px-2 text-[11px]"
                            >
                              <Info className="w-3 h-3" />
                              {zh ? '升级影响' : 'Impact'}
                            </button>
                            {gw.active ? (
                              <button disabled={saving} onClick={() => handleActivateGateway('')} className="kb-btn-secondary py-1 px-2.5 text-[11px]">
                                {t.clusters.deactivateGateway}
                              </button>
                            ) : (
                              <button
                                disabled={saving || !canActivate}
                                onClick={() => handleActivateGateway(gw.id)}
                                className="kb-btn-primary py-1 px-2.5 text-[11px] disabled:opacity-40 disabled:cursor-not-allowed"
                              >
                                {t.clusters.activateGateway}
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </details>
          )}
        </div>
      )}

      {/* Separate Image Registry Trial Section (Zot) */}
      {isClusterMode && registryTrials.length > 0 && (
        <div className="kb-card p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2 flex-wrap">
                <Package className="w-4 h-4 text-amber-500 shrink-0" />
                {zh ? '镜像仓库（试用）' : 'Image Registry (Trial)'}
                <span className="px-2 py-0.5 text-[10px] font-semibold rounded-full bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-400/25">
                  {zh ? '非开箱即用' : 'Not out-of-the-box'}
                </span>
              </h2>
              <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                {zh
                  ? '与网关配置相互独立，用于实验性集群内镜像仓库；生产环境请在「平台设置 → 镜像仓库」接入已有外部仓库。'
                  : 'Separate from gateway setup for experimental in-cluster storage. For production, configure an external registry under Platform Settings → Registries.'}
              </p>
            </div>
          </div>
          <div className="grid grid-cols-1 gap-3">
            {registryTrials.map((entry) => {
              const inst = installedMap[entry.id] || installedMap[entry.name];
              const installedHere = inst && inst.config?.clusterId === targetClusterId;
              const zotNotice = getLocalRegistryNotice(targetCluster?.arch, zh);
              return (
                <div
                  key={entry.id}
                  className="rounded-2xl border border-amber-200/80 dark:border-amber-400/25 bg-amber-50/40 dark:bg-amber-500/5 p-4 space-y-2.5"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-semibold text-sm text-slate-900 dark:text-white flex items-center gap-2 flex-wrap">
                        <span>{zh && entry.displayNameZh ? entry.displayNameZh : entry.displayName}</span>
                        <span className="text-[11px] kb-mono font-normal text-slate-500 dark:text-zinc-400">
                          {entry.id} · v{entry.version}
                        </span>
                      </div>
                      <p className="text-xs text-slate-700 dark:text-zinc-300 mt-1">{zotNotice.summary}</p>
                    </div>
                    {installedHere && (
                      <span className="px-2 py-0.5 text-[10px] font-semibold rounded-full bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-400/25 shrink-0">
                        {zh ? '已安装' : 'Installed'}
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-slate-600 dark:text-zinc-400 leading-relaxed">{zotNotice.constraints}</p>
                  <p className={`text-[11px] leading-relaxed ${zotNotice.installBlocked ? 'text-rose-700 dark:text-rose-300 font-semibold' : 'text-amber-800 dark:text-amber-200'}`}>
                    {zotNotice.archNote}
                  </p>
                  <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-amber-200/60 dark:border-amber-400/15">
                    <button
                      type="button"
                      disabled={!installedHere && zotNotice.installBlocked}
                      onClick={() => openInstallModal(entry)}
                      className="kb-btn-secondary py-1 px-3 text-xs disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      <Download className="w-3.5 h-3.5" />
                      {installedHere
                        ? (zh ? '重装 / 配置' : 'Configure')
                        : zotNotice.installBlocked
                          ? (zh ? '架构不兼容' : 'Arch blocked')
                          : (zh ? '试用安装' : 'Install trial')}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Any other non-gateway, non-registry cluster components */}
      {isClusterMode && otherClusterComponents.length > 0 && (
        <div className="kb-card p-5 space-y-3">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
            <Package className="w-4 h-4 text-indigo-500 shrink-0" />
            {zh ? '其他集群组件' : 'Other Cluster Components'}
          </h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {otherClusterComponents.map((entry) => {
              const inst = installedMap[entry.id] || installedMap[entry.name];
              const installedHere = inst && inst.config?.clusterId === targetClusterId;
              return (
                <div key={entry.id} className="rounded-xl border border-slate-200/80 dark:border-white/10 p-3.5 flex flex-col justify-between gap-2.5">
                  <div>
                    <div className="font-semibold text-sm text-slate-900 dark:text-white">
                      {zh && entry.displayNameZh ? entry.displayNameZh : entry.displayName}
                    </div>
                    <div className="text-[11px] kb-mono text-slate-400">{entry.id} · v{entry.version}</div>
                    <p className="text-xs text-slate-600 dark:text-zinc-400 mt-1">
                      {zh && entry.descriptionZh ? entry.descriptionZh : entry.description}
                    </p>
                  </div>
                  <div className="flex justify-end">
                    <button onClick={() => openInstallModal(entry)} className="kb-btn-secondary py-1 px-3 text-xs">
                      <Download className="w-3.5 h-3.5" />
                      {installedHere ? (zh ? '配置' : 'Configure') : (zh ? '安装' : 'Install')}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Tier 2 & Tier 3: Registered Extension Plugins */}
      {scopedPlugins.length>0 && <div className="kb-card p-5 space-y-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
            <Puzzle className="w-4 h-4 text-indigo-500" />
            {isClusterMode ? (zh ? '本集群已安装组件' : 'Installed Cluster Components') : t.clusters.extSectionTitle}
          </h2>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
            {isClusterMode
              ? (zh
                  ? '已安装到本集群的组件清单；升级前请查看影响评估与回退条件。升级平台不会同时升级集群组件。'
                  : 'Components installed in this cluster; review impact assessment and rollback conditions before upgrading. Platform upgrades do not upgrade cluster components.')
              : t.clusters.extSectionDesc}
          </p>
        </div>

          <div className="divide-y divide-slate-100 dark:divide-white/5">
            {scopedPlugins.map((pl) => (
              <div key={pl.id} className="py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-semibold text-sm text-slate-900 dark:text-white">{pl.displayName}</span>
                    <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-300 kb-mono" title={pl.type}>{typeLabel(pl.type)}</span>
                    <span className="px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 font-medium">
                      {tierLabel(pl.displayTier || 'infrastructure')}
                    </span>
                    <span className={`px-2 py-0.5 rounded font-medium border ${
                      pl.enabled
                        ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-400/25'
                        : 'bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400 border-slate-200 dark:border-white/10'
                    }`}>
                      {pl.enabled ? t.common.enabled : t.common.disabled}
                    </span>
                  </div>
                  <div className="text-slate-500 dark:text-zinc-400 mt-1">{pl.description || pl.endpoint}</div>
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  {isClusterMode && (
                    <button
                      type="button"
                      onClick={() =>
                        setImpactTarget({
                          title: pl.displayName,
                          assessment: assessComponentUpgradeImpact(
                            {
                              id: pl.name || pl.id,
                              name: pl.name,
                              displayName: pl.displayName,
                              gatewayKind: pl.gatewayKind,
                              packageVersion: pl.config?.version,
                              expectedControllerVersion: pl.config?.expectedControllerVersion,
                              controllerVersion: pl.config?.controllerVersion,
                            },
                            zh
                          ),
                        })
                      }
                      className="kb-btn-secondary py-1 px-2.5 text-xs"
                    >
                      <Info className="w-3 h-3" />
                      {zh ? '升级说明 / 影响评估' : 'Upgrade Notes / Impact'}
                    </button>
                  )}
                  {pl.type === 'approval-notifier' && (
                    <button
                      disabled={testingId === pl.id}
                      onClick={async () => {
                        setTestingId(pl.id);
                        try {
                          const r = await api.testPlugin(pl.id);
                          setFlashMsg(r.ok
                            ? `${pl.displayName} · ${zh ? '测试成功' : 'Test passed'} (HTTP ${r.statusCode})`
                            : `${pl.displayName} · ${zh ? '测试失败' : 'Test failed'} (${r.error || r.statusCode})`);
                          setTimeout(() => setFlashMsg(''), 4000);
                        } catch (err: any) {
                          setFlashMsg(`${pl.displayName} · ${zh ? '测试失败' : 'Test failed'} (${err?.message || 'network error'})`);
                          setTimeout(() => setFlashMsg(''), 5000);
                        } finally {
                          setTestingId('');
                        }
                      }}
                      className="kb-btn-secondary py-1 px-2 text-xs"
                    >
                      <Send className="w-3 h-3 text-cyan-500" />
                      {t.approvals.testWebhook}
                    </button>
                  )}
                  <button
                    onClick={async () => {
                      try {
                        await api.updatePlugin(pl.id, { enabled: !pl.enabled });
                        onRefreshGlobal();
                      } catch (err: any) {
                        setFlashMsg(err?.message || (zh ? '切换状态失败' : 'Toggle failed'));
                        setTimeout(() => setFlashMsg(''), 4000);
                      }
                    }}
                    className="kb-btn-secondary py-1 px-2.5 text-xs"
                  >
                    {pl.enabled ? (zh ? '停用' : 'Disable') : (zh ? '启用' : 'Enable')}
                  </button>
                  <button
                    aria-label={t.common.delete}
                    onClick={() => {
                      setUninstallTarget(pl);
                      setUninstallCleanupK8s(pl.config?.installMode === 'k8s-manifest');
                      setUninstallDeletePvc(false);
                    }}
                    className="p-1 text-slate-400 hover:text-rose-500 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
      </div>}

      {/* Official Catalog (Platform Mode Only — Cluster Mode renders Available Components above) */}
      {!isClusterMode && (
      <div className="kb-card p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
              <Package className="w-4 h-4 text-indigo-500" />
              {zh ? '可开启的平台能力与集成' : 'Platform Capability Catalog'}
              {catalogLoading ? ' · '+t.common.loading : !catalogErr || scopedCatalog.length>0 ? ' ('+scopedCatalog.length+')' : ''}
            </h2>
            <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
              {zh
                ? '按需开启平台级能力（如白盒 Helm 导出、免本地 Docker 源码构建）。审批群通知也可以直接在「审批中心 → 审批通知渠道」管理。'
                : 'Enable platform capabilities here. Approval bots can also be managed directly under Approvals → Notification Channels.'}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <a href="#/approvals" className="kb-text-link text-xs">
              {zh ? '前往审批通知渠道 →' : 'Approval notifications →'}
            </a>
            <button onClick={loadCatalog} className="kb-btn-secondary py-1 px-2.5 text-xs">
              <RefreshCw className={`w-3.5 h-3.5 ${catalogLoading ? 'animate-spin' : ''}`} />
              {t.common.refresh}
            </button>
          </div>
        </div>

        {!scopedPlugins.length && !catalogLoading && !catalogErr && <p className="kb-no-extension">
          {zh?'当前尚未开启任何扩展能力。你可以从下方一键启用，或点右上角「注册外部扩展」接入已有服务。':'No extensions enabled yet. Enable one below or register an external service.'}
        </p>}
        {catalogErr && (
          <div className="text-xs text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-400/25 rounded-xl p-3">
            {lang === 'zh'
              ? `在线目录暂时离线（内置离线能力仍可直接启用）：${catalogErr}`
              : `Online catalog fetch failed (built-in packages remain available): ${catalogErr}`}
          </div>
        )}

        {scopedCatalog.length === 0 && !catalogErr && (
          <p className="text-sm text-slate-500 dark:text-zinc-400">
            {catalogLoading ? t.common.loading : zh ? '当前范围没有可安装的扩展。' : 'No extensions available for this scope.'}
          </p>
        )}
        {scopedCatalog.length > 0 && (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
            {scopedCatalog.map((entry) => {
              const inst = installedMap[entry.id] || installedMap[entry.name];
              const installedHere = !!inst;
              return (
                <div
                  key={entry.id}
                  className="rounded-2xl border border-slate-200/80 dark:border-white/10 bg-white/80 dark:bg-zinc-900/70 p-4 flex flex-col justify-between gap-3"
                >
                  <div className="space-y-1.5">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="font-semibold text-sm text-slate-900 dark:text-white flex items-center gap-1.5 flex-wrap">
                          <span>{lang === 'zh' && entry.displayNameZh ? entry.displayNameZh : entry.displayName}</span>
                          {entry.builtin && (
                            <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded bg-cyan-50 dark:bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border border-cyan-200/80 dark:border-cyan-400/25">
                              {zh ? '内置离线包' : 'Built-in'}
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] kb-mono text-slate-400">
                          {`${entry.id} · v${entry.version} · ${modeLabel(entry.installMode)}`}
                        </div>
                      </div>
                      {installedHere && (
                        <span className="px-2 py-0.5 text-[10px] font-semibold rounded-full bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-400/25 shrink-0">
                          {lang === 'zh' ? '已启用' : 'Enabled'}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-slate-600 dark:text-zinc-400 leading-relaxed">
                      {lang === 'zh' && entry.descriptionZh ? entry.descriptionZh : entry.description}
                    </p>
                  </div>
                  <div className="flex items-center justify-between pt-2.5 border-t border-slate-100 dark:border-white/10">
                    <span className="text-[10px] kb-mono px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300">
                      {tierLabel(entry.displayTier)}
                    </span>
                    <button onClick={() => openInstallModal(entry)} className="kb-btn-primary py-1 px-3 text-xs">
                      <Download className="w-3.5 h-3.5" />
                      {installedHere ? (lang === 'zh' ? '重装 / 配置' : 'Configure') : lang === 'zh' ? '启用' : 'Enable'}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
      )}

      {/* Dynamic ConfigSchema Install Modal (Online Catalog) */}
      {installTarget && (
        <div className="fixed inset-0 bg-slate-950/50 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form onSubmit={handleInstallCatalog} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-lg p-5 space-y-3.5 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">
                {lang === 'zh' && installTarget.displayNameZh ? installTarget.displayNameZh : installTarget.displayName} (v{installTarget.version})
              </h3>
              <button type="button" onClick={() => setInstallTarget(null)} className="p-1 text-slate-400 cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            {errMsg && <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 p-2.5 rounded-xl">{errMsg}</div>}
            <p className="text-sm text-slate-600 dark:text-zinc-300">
              {modeLabel(installTarget.installMode)} · {tierLabel(installTarget.displayTier)}
              {installTarget.targetNamespace && ` · ${t.common.namespace} ${installTarget.targetNamespace}`}
            </p>
            {installTarget.installMode === 'k8s-manifest' && targetCluster && (
              <div>
                <label className="kb-label">{zh ? '目标集群' : 'Target cluster'}</label>
                <div className="kb-input kb-mono text-xs bg-slate-50 dark:bg-zinc-950/60">
                  {targetCluster.name} ({targetCluster.id})
                </div>
              </div>
            )}
            {(() => {
              const gwMeta = getBuiltinGatewayPackageMeta(installTarget, zh);
              if (gwMeta) {
                return (
                  <div className="rounded-xl border border-amber-200/80 dark:border-amber-400/25 bg-amber-50/80 dark:bg-amber-500/10 p-3 space-y-1.5 text-xs text-amber-900 dark:text-amber-100 leading-relaxed">
                    <p>{gwMeta.compatibilityNote}</p>
                    {gwMeta.listenerNote && <p>{gwMeta.listenerNote}</p>}
                    {gwMeta.costWarning && <p className="font-medium">{gwMeta.costWarning}</p>}
                    <p className="font-medium">{gwMeta.nonSwitchNote}</p>
                  </div>
                );
              }
              if (isLocalRegistryPlugin(installTarget)) {
                const zotNotice = getLocalRegistryNotice(targetCluster?.arch, zh);
                return (
                  <div
                    role="alert"
                    className={`rounded-xl border p-3 space-y-1.5 text-xs leading-relaxed ${
                      zotNotice.installBlocked
                        ? 'border-rose-200 dark:border-rose-400/30 bg-rose-50 dark:bg-rose-500/10 text-rose-800 dark:text-rose-200'
                        : 'border-amber-200/80 dark:border-amber-400/25 bg-amber-50/80 dark:bg-amber-500/10 text-amber-900 dark:text-amber-100'
                    }`}
                  >
                    <p className="font-medium">{zotNotice.summary}</p>
                    <p>{zotNotice.constraints}</p>
                    <p className={zotNotice.installBlocked ? 'font-semibold' : ''}>{zotNotice.archNote}</p>
                  </div>
                );
              }
              return null;
            })()}
            {(installTarget.configSchema || [])
              .filter((field) => field.key !== 'useChinaMirror' || supportsChinaMirrorForPlugin(installTarget))
              .map((field) => (
              <div key={field.key}>
                <label className="kb-label">{lang === 'zh' && field.labelZh ? field.labelZh : field.label}</label>
                {field.type === 'select' ? (
                  <select
                    value={installCfg[field.key] || ''}
                    onChange={(e) => setInstallCfg({ ...installCfg, [field.key]: e.target.value })}
                    className="kb-input"
                  >
                    {(field.options || []).map((opt) => <option key={opt} value={opt}>{opt}</option>)}
                  </select>
                ) : field.type === 'boolean' ? (
                  <label className="flex items-center gap-2 text-xs cursor-pointer">
                    <input
                      type="checkbox"
                      checked={installCfg[field.key] === 'true'}
                      onChange={(e) => {
                        setInstallCfg({ ...installCfg, [field.key]: e.target.checked ? 'true' : 'false' });
                        if (field.key === 'useChinaMirror') setInstallMirror(e.target.checked);
                      }}
                    />
                    {lang === 'zh' ? '启用' : 'Enabled'}
                  </label>
                ) : (
                  <input
                    required={field.required}
                    type={field.type === 'secret' ? 'password' : field.type === 'number' ? 'number' : 'text'}
                    value={installCfg[field.key] || ''}
                    onChange={(e) => setInstallCfg({ ...installCfg, [field.key]: e.target.value })}
                    className="kb-input kb-mono text-xs"
                  />
                )}
              </div>
            ))}
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setInstallTarget(null)} className="kb-btn-secondary">{t.common.cancel}</button>
              <button
                type="submit"
                disabled={saving || (isLocalRegistryPlugin(installTarget) && getLocalRegistryNotice(targetCluster?.arch, zh).installBlocked)}
                className="kb-btn-primary disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {saving ? t.common.loading : (lang === 'zh' ? '确认安装' : 'Install Now')}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Offline .tgz Package Upload Modal */}
      {showTgzModal && (
        <div className="fixed inset-0 bg-slate-950/50 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form onSubmit={handleInstallTgz} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-md p-5 space-y-3.5 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">
                {lang === 'zh' ? '离线导入插件包 (.tgz)' : 'Install Offline Plugin Package (.tgz)'}
              </h3>
              <button type="button" onClick={() => setShowTgzModal(false)} className="p-1 text-slate-400 cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            {errMsg && <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 p-2.5 rounded-xl">{errMsg}</div>}
            <div>
              <label className="kb-label">{zh ? '插件包（.tgz）*' : 'Plugin package (.tgz) *'}</label>
              <input
                type="file"
                accept=".tgz,.tar.gz"
                required
                onChange={(e) => setTgzFile(e.target.files?.[0] || null)}
                className="kb-input text-xs"
              />
            </div>
            {isClusterMode && targetCluster && (
              <>
                <div>
                  <label className="kb-label">{zh ? '目标集群' : 'Target cluster'}</label>
                  <div className="kb-input kb-mono text-xs bg-slate-50 dark:bg-zinc-950/60">
                    {targetCluster.name} ({targetCluster.id})
                  </div>
                </div>
                <div>
                  <label className="kb-label">{zh ? '自定义存储容量（如本地镜像仓库存储卷）' : 'Storage size override (e.g. local registry PVC)'}</label>
                  <input value={tgzStorage} onChange={(e) => setTgzStorage(e.target.value)} className="kb-input kb-mono text-xs" />
                </div>
              </>
            )}
            <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-zinc-300 cursor-pointer">
              <input type="checkbox" checked={tgzMirror} onChange={(e) => setTgzMirror(e.target.checked)} />
              {lang === 'zh' ? '启用国内镜像加速（自动重写 manifests 内镜像地址）' : 'Use China Image Mirrors (auto-rewrite manifest images)'}
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowTgzModal(false)} className="kb-btn-secondary">{t.common.cancel}</button>
              <button type="submit" disabled={saving || !tgzFile} className="kb-btn-primary">
                <Upload className="w-3.5 h-3.5" />
                {saving ? t.common.loading : (lang === 'zh' ? '上传并安装' : 'Upload & Install')}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Catalog Source Settings Modal */}
      {showSourceModal && (
        <div className="fixed inset-0 bg-slate-950/50 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form onSubmit={handleSaveCatalogSource} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-md p-5 space-y-3.5 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">
                {isClusterMode
                  ? (zh ? '组件源设置' : 'Component Catalog Source')
                  : (zh ? '目录源设置' : 'Catalog Index Source')}
              </h3>
              <button type="button" onClick={() => setShowSourceModal(false)} className="p-1 text-slate-400 cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            <div>
              <label className="kb-label">{zh ? '索引地址（HTTP、HTTPS 或 file://）' : 'Index URL (HTTP/HTTPS or file://)'}</label>
              <input required value={srcForm.indexUrl} onChange={(e) => setSrcForm({ ...srcForm, indexUrl: e.target.value })} className="kb-input kb-mono text-xs" />
            </div>
            <div>
              <label className="kb-label">
                {isClusterMode
                  ? (zh ? '私有组件源访问凭据（选填）' : 'Optional bearer token for private sources')
                  : (zh ? '私有目录源访问凭据（选填）' : 'Optional bearer token for private sources')}
              </label>
              <input type="password" value={srcForm.authToken} onChange={(e) => setSrcForm({ ...srcForm, authToken: e.target.value })} placeholder={catalogSource.hasAuthToken ? (zh ? '已保存，留空不修改' : 'Saved, leave blank to keep') : ''} className="kb-input kb-mono text-xs" />
            </div>
            <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-zinc-300 cursor-pointer">
              <input type="checkbox" checked={srcForm.useChinaMirror} onChange={(e) => setSrcForm({ ...srcForm, useChinaMirror: e.target.checked })} />
              {lang === 'zh' ? '默认启用国内镜像加速' : 'Enable China Image Mirrors by default'}
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowSourceModal(false)} className="kb-btn-secondary">{t.common.cancel}</button>
              <button type="submit" disabled={saving} className="kb-btn-primary">{t.common.save}</button>
            </div>
          </form>
        </div>
      )}

      {/* Real Plugin Uninstall Modal (v1.0) */}
      {uninstallTarget && (
        <div className="fixed inset-0 bg-slate-950/50 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-md p-5 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">
                {isClusterMode
                  ? (zh ? `卸载组件 · ${uninstallTarget.displayName}` : `Uninstall Component · ${uninstallTarget.displayName}`)
                  : (zh ? `卸载插件 · ${uninstallTarget.displayName}` : `Uninstall Plugin · ${uninstallTarget.displayName}`)}
              </h3>
              <button type="button" onClick={() => setUninstallTarget(null)} className="p-1 text-slate-400 cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            <div className="space-y-2.5 text-xs text-slate-700 dark:text-zinc-300">
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={uninstallCleanupK8s} onChange={(e) => setUninstallCleanupK8s(e.target.checked)} />
                {lang === 'zh'
                  ? '同步清理集群中该插件部署的 K8s 工作负载与 Service（按 kubeberth.io/plugin-id 标签）'
                  : 'Also delete K8s Deployments/Services/ConfigMaps installed by this plugin'}
              </label>
              {uninstallCleanupK8s && (
                <label className="flex items-center gap-2 cursor-pointer text-rose-600 dark:text-rose-400">
                  <input type="checkbox" checked={uninstallDeletePvc} onChange={(e) => setUninstallDeletePvc(e.target.checked)} />
                  {lang === 'zh'
                    ? '同时删除持久化存储卷 PVC（危险：镜像/数据将清空）'
                    : 'Also delete PersistentVolumeClaims (DANGER: wipes stored data)'}
                </label>
              )}
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setUninstallTarget(null)} className="kb-btn-secondary">{t.common.cancel}</button>
              <button
                type="button"
                disabled={saving}
                onClick={async () => {
                  setSaving(true);
                  try {
                    const res = await api.deletePlugin(uninstallTarget.id, {
                      cleanupK8s: uninstallCleanupK8s,
                      deletePvc: uninstallDeletePvc,
                    });
                    setUninstallTarget(null);
                    setFlashMsg(
                      res.cleanedResources?.length
                        ? `${zh ? '已卸载并清理' : 'Uninstalled and cleaned'} · ${res.cleanedResources.join(', ')}`
                        : zh ? '已卸载插件。' : 'Plugin uninstalled.'
                    );
                    setTimeout(() => setFlashMsg(''), 5000);
                    await onRefreshGlobal();
                    await loadCatalog();
                  } catch (err: any) {
                    setFlashMsg(err?.message || (zh ? '卸载失败' : 'Uninstall failed'));
                    setTimeout(() => setFlashMsg(''), 5000);
                  } finally {
                    setSaving(false);
                  }
                }}
                className="kb-btn-danger"
              >
                {lang === 'zh' ? '确认卸载' : 'Confirm Uninstall'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Read-only Upgrade Notes / Impact Assessment Modal */}
      {impactTarget && (
        <div className="fixed inset-0 bg-slate-950/50 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-lg p-5 space-y-4 shadow-2xl" role="dialog" aria-modal="true" aria-label={impactTarget.title}>
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <h3 className="text-base font-semibold text-slate-900 dark:text-white truncate">
                  {zh ? `升级说明与影响评估 · ${impactTarget.title}` : `Upgrade Notes & Impact · ${impactTarget.title}`}
                </h3>
                <p className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5">
                  {impactTarget.assessment.roleLabel}
                </p>
              </div>
              <button
                type="button"
                aria-label={t.common.close}
                onClick={() => setImpactTarget(null)}
                className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-3 text-xs text-slate-700 dark:text-zinc-300 leading-relaxed">
              {impactTarget.assessment.hasKnownData && (
                <div className="rounded-xl border border-rose-200 dark:border-rose-400/30 bg-rose-50 dark:bg-rose-500/10 p-3 flex items-start gap-2.5 text-rose-800 dark:text-rose-200" role="alert">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600 dark:text-rose-400" />
                  <div className="space-y-0.5">
                    <div className="font-semibold">
                      {zh ? '高风险 · 升级可能中断业务访问' : 'High risk · Upgrading may interrupt traffic'}
                    </div>
                    <p className="text-[11px] leading-relaxed">
                      {zh
                        ? '已有连接可能断开，部分请求可能失败。影响范围未核实，请在维护窗口内操作。'
                        : 'Existing connections may drop and some requests may fail. Scope is unverified; operate within a maintenance window.'}
                    </p>
                  </div>
                </div>
              )}
              {(() => {
                const a = impactTarget.assessment;
                const versionItems: Array<{ label: string; value: string }> = [];
                if (a.packageVersion) {
                  versionItems.push({ label: zh ? '插件包版本' : 'Package version', value: a.packageVersion });
                }
                if (!a.isStandardApiOnly && a.expectedControllerVersion) {
                  versionItems.push({ label: zh ? '包内预期版本' : 'Expected bundled', value: a.expectedControllerVersion });
                }
                if (!a.isStandardApiOnly && a.controllerVersion) {
                  versionItems.push({ label: zh ? '实时控制器版本' : 'Live controller', value: a.controllerVersion });
                }
                if (versionItems.length === 0) {
                  return (
                    <p className="text-[11px] text-slate-500 dark:text-zinc-400">
                      {a.isStandardApiOnly
                        ? (zh ? '未取得版本信息（标准 API 仅含共享 CRD，无独立控制器）。' : 'Version unavailable (shared CRDs only; no standalone controller).')
                        : (zh ? '未取得版本信息。' : 'Version information unavailable.')}
                    </p>
                  );
                }
                return (
                  <div className={`grid gap-2 text-[11px] ${versionItems.length === 1 ? 'grid-cols-1' : versionItems.length === 2 ? 'grid-cols-2' : 'grid-cols-1 sm:grid-cols-3'}`}>
                    {versionItems.map((item) => (
                      <div key={item.label} className="rounded-lg border border-slate-200 dark:border-white/10 bg-slate-50/80 dark:bg-zinc-950/60 px-3 py-2">
                        <div className="text-slate-500 dark:text-zinc-400">{item.label}</div>
                        <div className="font-semibold kb-mono text-slate-900 dark:text-zinc-100 mt-0.5">{item.value}</div>
                      </div>
                    ))}
                  </div>
                );
              })()}
              <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/80 dark:bg-zinc-950/60 p-3 space-y-1">
                <div className="font-semibold text-slate-900 dark:text-zinc-100">
                  {zh ? '生产流量与长连接影响' : 'Production Traffic & Long-lived Connections'}
                </div>
                <p>{impactTarget.assessment.trafficImpact}</p>
              </div>
              <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/80 dark:bg-zinc-950/60 p-3 space-y-1">
                <div className="font-semibold text-slate-900 dark:text-zinc-100">
                  {zh ? '维护窗口要求' : 'Maintenance Window'}
                </div>
                <p>{impactTarget.assessment.maintenanceWindow}</p>
              </div>
              <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/80 dark:bg-zinc-950/60 p-3 space-y-1">
                <div className="font-semibold text-slate-900 dark:text-zinc-100">
                  {zh ? '回退条件' : 'Rollback Conditions'}
                </div>
                <p>{impactTarget.assessment.rollbackCondition}</p>
              </div>
              <p className="text-[11px] text-slate-500 dark:text-zinc-400">
                {impactTarget.assessment.notes}
              </p>
            </div>

            <div className="flex items-center justify-between gap-2">
              {impactTarget.assessment.officialReleaseUrl ? (
                <a
                  href={impactTarget.assessment.officialReleaseUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="kb-btn-secondary py-1 px-2.5 text-xs"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  {zh ? '官方发行说明' : 'Official release notes'}
                </a>
              ) : (
                <span />
              )}
              <button type="button" onClick={() => setImpactTarget(null)} className="kb-btn-secondary">
                {t.common.close}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Register Extension Plugin Modal */}
      {showAddPlugin && (
        <div className="fixed inset-0 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form onSubmit={handleAddPlugin} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-md p-5 space-y-3.5 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">{t.clusters.addPlugin}</h3>
              <button aria-label={t.common.close} type="button" onClick={() => setShowAddPlugin(false)} className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            {errMsg && <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 rounded-xl p-2.5">{errMsg}</div>}
            <p className="text-xs text-slate-500 dark:text-zinc-400">
              {zh ? '审批通知机器人请前往 ' : 'Manage approval bots in '}
              <a href="#/approvals?tab=notifiers" onClick={() => setShowAddPlugin(false)} className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium">
                {zh ? '审批中心 → 通知渠道' : 'Approvals → Notification Channels'}
              </a>
              {zh ? ' 统一配置。' : '.'}
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label className="kb-label">{zh ? '插件标识' : 'Plugin ID'}</label>
                <input required value={plForm.name} onChange={(e) => setPlForm({ ...plForm, name: e.target.value })} className="kb-input kb-mono" placeholder="external-tool" />
              </div>
              <div>
                <label className="kb-label">{zh ? '显示名称' : 'Display name'}</label>
                <input required value={plForm.displayName} onChange={(e) => setPlForm({ ...plForm, displayName: e.target.value })} className="kb-input" placeholder={zh ? '外部扩展工具' : 'External extension'} />
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label className="kb-label">{zh ? '插件类型' : 'Plugin type'}</label>
                <select value={plForm.type} onChange={(e) => setPlForm({ ...plForm, type: e.target.value })} className="kb-input">
                  <option value="ui-page">{typeLabel('ui-page')}</option>
                  <option value="proxy-guardrail">{typeLabel('proxy-guardrail')}</option>
                  <option value="pipeline-provider">{typeLabel('pipeline-provider')}</option>
                </select>
              </div>
              <div>
                <label className="kb-label">{zh ? '适用范围' : 'Scope'}</label>
                <select value={plForm.displayTier} onChange={(e) => setPlForm({ ...plForm, displayTier: e.target.value })} className="kb-input">
                  <option value="infrastructure">{t.clusters.tierInfra}</option>
                  <option value="space">{t.clusters.tierSpace}</option>
                  <option value="global">{t.clusters.tierGlobal}</option>
                </select>
              </div>
            </div>
            <div>
              <label className="kb-label">{zh ? '服务地址' : 'Endpoint URL'}</label>
              <input required value={plForm.endpoint} onChange={(e) => setPlForm({ ...plForm, endpoint: e.target.value })} className="kb-input kb-mono" placeholder="https://..." />
            </div>
            <div>
              <label className="kb-label">{t.spaces.fieldDesc}</label>
              <input value={plForm.description} onChange={(e) => setPlForm({ ...plForm, description: e.target.value })} className="kb-input" />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowAddPlugin(false)} className="kb-btn-secondary">{t.common.cancel}</button>
              <button type="submit" disabled={saving} className="kb-btn-primary">{t.common.create}</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
