import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Download,
  Globe,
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
  const [gwLoading, setGwLoading] = useState(!!targetClusterId);
  const [gatewayError, setGatewayError] = useState('');
  const routeDefinitions = gateways.find((gw) => gw.id === 'gateway-api');
  const selectedAdapter = gateways.find((gw) => gw.active);
  const [bootstrapping, setBootstrapping] = useState(false);
  const [gwHttpPort, setGwHttpPort] = useState<number>(targetCluster?.poolConfig?.gatewayHttpPort || 80);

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

  const gatewayRead=React.useRef(0);
  const loadGateways = async (cid: string) => {
    if (!cid) return;
    const generation=++gatewayRead.current;
    setGwLoading(true);
    setGatewayError('');
    try {
      const res = await api.clusterGateways(cid);
      if(generation!==gatewayRead.current)return;
      setGateways(res.adapters || []);
      setGatewayClasses(res.gatewayClasses || []);
      setClusterGateways(res.gateways || []);
    } catch (err: any) {
      if(generation!==gatewayRead.current)return;
      setGatewayError(err.message);
      setGateways([]);
      setGatewayClasses([]);
      setClusterGateways([]);
    } finally {
      if(generation===gatewayRead.current)setGwLoading(false);
    }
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
    if (targetClusterId) loadGateways(targetClusterId);
    return ()=>{gatewayRead.current++};
  }, [targetClusterId, cluster]);

  useEffect(() => {
    setGwHttpPort(targetCluster?.poolConfig?.gatewayHttpPort || 80);
  }, [targetCluster?.id, targetCluster?.poolConfig?.gatewayHttpPort]);

  const openInstallModal = (entry: PluginCatalogEntry) => {
    const defaults: Record<string, string> = {};
    for (const f of entry.configSchema || []) {
      if (f.default !== undefined && f.default !== null) {
        defaults[f.key] = String(f.default);
      }
    }
    setInstallTarget(entry);
    setInstallCfg(defaults);
    setInstallClusterId(targetClusterId);
    setInstallMirror(catalogSource.useChinaMirror);
    setErrMsg('');
  };

  const handleInstallCatalog = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!installTarget) return;
    setSaving(true);
    setErrMsg('');
    try {
      const res = await api.installCatalogPlugin({
        targetScope,
        pluginId: installTarget.id,
        source: installTarget.builtin ? 'builtin' : undefined,
        clusterId: isClusterMode ? (installClusterId || targetClusterId) : undefined,
        config: installCfg,
        useChinaMirror: installMirror,
      });
      setInstallTarget(null);
      const extra = res.autoRegisteredRegistry ? ` · ${zh ? '镜像仓库' : 'Registry'} ${res.autoRegisteredRegistry}` : '';
      setFlashMsg(zh
        ? `已安装 ${res.plugin.displayName} v${res.version}（${modeLabel(res.installMode)}，已应用 ${res.appliedResources?.length || 0} 项集群资源）${extra}`
        : `Installed ${res.plugin.displayName} v${res.version} (${res.installMode}, ${res.appliedResources?.length || 0} K8s resources)${extra}`
      );
      setTimeout(() => setFlashMsg(''), 6000);
      await onRefreshGlobal();
      await loadCatalog();
      if (targetClusterId) await loadGateways(targetClusterId);
    } catch (err: any) {
      setErrMsg(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleInstallTgz = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tgzFile) return;
    setSaving(true);
    setErrMsg('');
    try {
      const res = await api.installPluginTGZ(tgzFile, {
        targetScope,
        clusterId: isClusterMode ? (tgzClusterId || targetClusterId) : undefined,
        useChinaMirror: tgzMirror,
        config: isClusterMode && tgzStorage ? { storageSize: tgzStorage } : undefined,
      });
      setShowTgzModal(false);
      setTgzFile(null);
      const extra = res.autoRegisteredRegistry ? ` · ${zh ? '已自动注册镜像仓库' : 'Auto-registered registry'} ${res.autoRegisteredRegistry}` : '';
      setFlashMsg(zh
        ? `已离线安装 ${res.plugin.displayName} v${res.version}，已应用 ${res.appliedResources?.length || 0} 项集群资源。${extra}`
        : `Offline .tgz installed: ${res.plugin.displayName} v${res.version} (${res.appliedResources?.length || 0} K8s resources)${extra}`
      );
      setTimeout(() => setFlashMsg(''), 6000);
      await onRefreshGlobal();
      await loadCatalog();
      if (targetClusterId) await loadGateways(targetClusterId);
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
    setSaving(true);
    try {
      await api.updateClusterPoolConfig(targetCluster.id, {
        ...targetCluster.poolConfig,
        gatewayPlugin: adapterId,
        routeProvider: adapterId,
      });
      await onRefreshGlobal();
      await loadGateways(targetCluster.id);
    } catch (err: any) {
      alert(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleBootstrapGateway = async () => {
    if (!targetCluster) return;
    setBootstrapping(true);
    try {
      await api.bootstrapGateway(targetCluster.id, {
        gatewayPlugin: targetCluster.poolConfig?.gatewayPlugin || 'gateway-api',
        gatewayClassName: gatewayClasses[0] || '',
        gatewayName: targetCluster.poolConfig?.gatewayName || 'kubeberth-gateway',
        gatewayNamespace: targetCluster.poolConfig?.gatewayNamespace || 'kubeberth-system',
        gatewayHttpPort: gwHttpPort || 80,
      });
      setFlashMsg(
        lang === 'zh'
          ? `已提交默认网关配置，HTTP 端口为 ${gwHttpPort || 80}。请验证路由能否访问。`
          : `Submitted the default gateway configuration for HTTP port ${gwHttpPort || 80}. Verify route connectivity.`
      );
      setTimeout(() => setFlashMsg(''), 3500);
      await onRefreshGlobal();
      await loadGateways(targetCluster.id);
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

  return (
    <div className="space-y-5 min-w-0 max-w-full">
      <div className="flex flex-wrap lg:flex-nowrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight">
            {isClusterMode
              ? zh ? `集群组件 · ${targetCluster?.name}` : `Cluster Components · ${targetCluster?.name}`
              : t.clusters.pluginsTitle}
          </h1>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
            {isClusterMode
              ? zh
                ? '按需管理本集群的「可用组件」与「默认网关」（两项互相独立）；镜像仓库配置请在「平台设置 → 镜像仓库」维护。'
                : 'Manage Available Components and Default Gateway independently for this cluster. Maintain container registries under Platform Settings → Registries.'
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
          {flashMsg}
        </div>
      )}

      {/* Available Cluster Components (independent from Default Gateway) */}
      {isClusterMode && (
        <div className="kb-card p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                <Package className="w-4 h-4 text-indigo-500 shrink-0" />
                {zh ? '可用组件' : 'Available Components'}
                {catalogLoading ? ' · ' + t.common.loading : !catalogErr || scopedCatalog.length > 0 ? ' (' + scopedCatalog.length + ')' : ''}
              </h2>
              <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                {zh
                  ? '此处统一管理集群组件安装；若集群已有可用网关则无需重复安装。镜像仓库配置在「平台设置 → 镜像仓库」维护。'
                  : 'Install or reconfigure cluster components here. Skip installing a gateway if one is already available. Manage registries under Platform Settings → Registries.'}
              </p>
            </div>
            <button onClick={loadCatalog} className="kb-btn-secondary py-1 px-2.5 text-xs shrink-0">
              <RefreshCw className={`w-3.5 h-3.5 ${catalogLoading ? 'animate-spin' : ''}`} />
              {t.common.refresh}
            </button>
          </div>
          {catalogErr && (
            <div className="text-xs text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-400/25 rounded-xl p-3">
              {zh ? `在线目录暂时离线（内置离线组件仍可直接安装）：${catalogErr}` : `Online catalog offline (built-ins remain available): ${catalogErr}`}
            </div>
          )}
          {scopedCatalog.length > 0 && (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
              {scopedCatalog.map((entry) => {
                const inst = installedMap[entry.id] || installedMap[entry.name];
                const installedHere = inst && inst.config?.clusterId === targetClusterId;
                return (
                  <div
                    key={entry.id}
                    className="rounded-2xl border border-slate-200/80 dark:border-white/10 bg-white/80 dark:bg-zinc-900/70 p-4 flex flex-col justify-between gap-3"
                  >
                    <div className="space-y-1.5">
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="font-semibold text-sm text-slate-900 dark:text-white flex items-center gap-1.5 flex-wrap">
                            <span>{zh && entry.displayNameZh ? entry.displayNameZh : entry.displayName}</span>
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
                            {zh ? '已安装' : 'Installed'}
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-slate-600 dark:text-zinc-400 leading-relaxed">
                        {zh && entry.descriptionZh ? entry.descriptionZh : entry.description}
                      </p>
                    </div>
                    <div className="flex items-center justify-between pt-2.5 border-t border-slate-100 dark:border-white/10">
                      <span className="text-[10px] kb-mono px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300">
                        {tierLabel(entry.displayTier)}
                      </span>
                      <button onClick={() => openInstallModal(entry)} className="kb-btn-primary py-1 px-3 text-xs">
                        <Download className="w-3.5 h-3.5" />
                        {installedHere ? (zh ? '重装 / 配置' : 'Configure') : zh ? '安装' : 'Install'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Default Gateway (independent from Available Components) */}
      {isClusterMode && <div className="kb-card p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
              <Globe className="w-4 h-4 text-indigo-500 shrink-0" />
              {zh ? '默认网关' : 'Default Gateway'}
            </h2>
            <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
              {zh
                ? '独立查看本集群网关探测结果并选择默认网关；已检测到可用网关时直接选择即可，无需重复安装。'
                : 'Inspect detected gateways and choose the default gateway independently. Select an already detected gateway directly without reinstalling.'}
            </p>
          </div>
          {targetCluster && (
            <div className="flex flex-wrap items-center gap-2 text-xs max-w-full">
              <span className="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-300 font-medium kb-mono">
                {targetCluster.name}
              </span>
              <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-zinc-400">
                <span>{zh ? 'HTTP 端口' : 'HTTP port'}</span>
                <input
                  type="number"
                  min={1}
                  max={65535}
                  value={gwHttpPort}
                  onChange={(e) => setGwHttpPort(Number(e.target.value) || 80)}
                  title={lang === 'zh' ? 'HTTP 监听端口（国内云 80 未备案可设为 8081）' : 'Gateway HTTP listener port (e.g. 80 or 8081)'}
                  className="w-16 px-2 py-1 text-xs kb-mono rounded-lg bg-white dark:bg-zinc-900 border border-slate-200 dark:border-white/10 text-slate-800 dark:text-zinc-100"
                />
              </label>
              <button
                disabled={bootstrapping || !(gatewayClasses.length > 0 || Boolean(routeDefinitions?.httpRouteReady))}
                title={
                  !(gatewayClasses.length > 0 || Boolean(routeDefinitions?.httpRouteReady))
                    ? (zh ? '未检测到可用网关控制器，如需部署可从上方「可用组件」安装' : 'No gateway controller detected yet; install one from Available Components above if needed')
                    : undefined
                }
                onClick={handleBootstrapGateway}
                className="kb-btn-secondary py-1 px-2.5 text-xs disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Sparkles className={`w-3.5 h-3.5 text-indigo-500 ${bootstrapping ? 'animate-spin' : ''}`} />
                {t.clusters.bootstrapGw}
              </button>
              <button aria-label={t.common.refresh} onClick={() => loadGateways(targetCluster.id)} className="kb-btn-secondary py-1 px-2 text-xs">
                <RefreshCw className={`w-3.5 h-3.5 ${gwLoading ? 'animate-spin' : ''}`} />
              </button>
              {!gwLoading && !(gatewayClasses.length > 0 || Boolean(routeDefinitions?.httpRouteReady)) && (
                <span className="text-[11px] text-amber-700 dark:text-amber-300">
                  {zh ? '未检测到网关控制器' : 'No gateway controller detected'}
                </span>
              )}
            </div>
          )}
        </div>

        {!targetCluster ? (
          <p className="text-sm text-slate-500 dark:text-zinc-400">
            {zh ? '请先接入集群，再检查网关。' : 'Connect a cluster to inspect its gateway.'}
          </p>
        ) : gwLoading ? (
          <p className="text-sm text-slate-500 dark:text-zinc-400">{t.common.loading}</p>
        ) : gatewayError || !routeDefinitions ? (
          <div className="space-y-1 text-sm text-amber-700 dark:text-amber-300">
            <p>{zh ? '暂时无法获取网关状态，请刷新重试。' : 'Gateway status unavailable. Refresh to try again.'}</p>
            {gatewayError && <p className="break-words text-xs">{gatewayError}</p>}
          </div>
        ) : (
          <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/80 dark:bg-zinc-950/60 p-3 space-y-2 text-sm text-slate-700 dark:text-zinc-300">
            <p className="font-semibold">
              {selectedAdapter
                ? (zh
                  ? `已配置默认网关 · ${selectedAdapter.id === 'gateway-api' ? 'Kubernetes Gateway API（标准）' : selectedAdapter.name}`
                  : `Configured · ${selectedAdapter.name}`)
                : gateways.some((g) => g.detected)
                  ? (zh ? '已检测 · 未选择默认网关（无需重复安装，请在下方直接选择）' : 'Detected · Default not selected (no reinstall needed; select below)')
                  : (zh ? '未检测 · 默认网关未配置' : 'Not detected · Default not configured')}
            </p>
            <p>
              {routeDefinitions.httpRouteReady ? t.clusters.httpReady : t.clusters.httpMissing}
              {' · '}
              {routeDefinitions.tcpRouteReady ? t.clusters.tcpReady : t.clusters.tcpMissing}
            </p>
            <p className="text-amber-700 dark:text-amber-300">
              {zh ? '控制器待确认' : 'Controller status unverified'}
              {' · '}
              {clusterGateways.length > 0
                ? zh ? `检测到 ${clusterGateways.length} 个网关对象，路由可用性待验证。`
                  : `${clusterGateways.length} gateway object(s) detected. Route connectivity is unverified.`
                : zh ? '未检测到网关对象，无法确认路由可用。' : 'No gateway objects detected. Route availability is unknown.'}
            </p>
            <details className="text-xs text-slate-500 dark:text-zinc-400 space-y-1">
              <summary className="cursor-pointer">{zh ? '原始探测结果' : 'Raw detection results'}</summary>
              <p className="kb-mono break-words">GatewayClass · {gatewayClasses.join(', ') || '—'}</p>
              <p className="kb-mono break-words">Gateway · {clusterGateways.join(', ') || '—'}</p>
              {gateways.map((gw) => gw.detectedDetail && (
                <p className="kb-mono break-words" key={gw.id}>{gw.id} · {gw.detectedDetail}</p>
              ))}
            </details>
          </div>
        )}

        {targetCluster && !gwLoading && gateways.length > 0 && (
          <details className="space-y-3" open={gateways.some((g) => g.detected) && !selectedAdapter}>
            <summary className="cursor-pointer text-sm font-medium text-indigo-700 dark:text-indigo-300">
              {zh ? '查看和选择网关适配器' : 'View and select gateway adapter'} ({gateways.length})
            </summary>
            {!gateways.some((g) => g.detected) && (
              <p className="text-xs text-amber-800 dark:text-amber-200 bg-amber-50/80 dark:bg-amber-500/10 border border-amber-200/80 dark:border-amber-400/25 rounded-xl p-3">
                {zh
                  ? '当前未检测到可用网关控制器，下方「设为默认网关」暂不可选。如需部署网关控制器，可在上方「可用组件」中按需安装后刷新。'
                  : 'No gateway controller detected yet, so default selection below is disabled. Install one from Available Components above if needed, then refresh.'}
              </p>
            )}
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
              {gateways.map((gw) => (
                <div
                  key={gw.id}
                  className={`rounded-2xl border p-4 flex flex-col justify-between gap-3 transition-all ${
                    gw.active
                      ? 'border-indigo-400/80 dark:border-indigo-400/50 bg-indigo-50/40 dark:bg-indigo-500/10 shadow-sm'
                      : 'border-slate-200/80 dark:border-white/10 bg-white/80 dark:bg-zinc-900/70'
                  }`}
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-sm text-slate-900 dark:text-white">
                        {zh && gw.id === 'gateway-api' ? 'Kubernetes Gateway API（标准）' : gw.name}
                      </span>
                      {gw.active && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-semibold rounded-full bg-indigo-600 text-white whitespace-nowrap">
                          <CheckCircle2 className="w-3 h-3" />
                          {t.clusters.activeBadge}
                        </span>
                      )}
                    </div>

                    <p className="mt-2 text-xs text-slate-600 dark:text-zinc-400">
                      {gw.id === 'gateway-api'
                        ? gw.httpRouteReady ? t.clusters.httpReady : t.clusters.httpMissing
                        : gw.detected
                          ? zh ? '检测到相关网关类或资源定义' : 'Gateway class or resource definitions detected'
                          : zh ? '未检测到适配器依赖' : 'Adapter prerequisites not detected'}
                    </p>
                  </div>

                  <div className="flex justify-end pt-2.5 border-t border-slate-100 dark:border-white/10">
                    {gw.active ? (
                      <button disabled={saving} onClick={() => handleActivateGateway('')} className="kb-btn-secondary py-1 px-2.5 text-xs">
                        {t.clusters.deactivateGateway}
                      </button>
                    ) : (
                      <button
                        disabled={saving || !gw.detected}
                        title={!gw.detected ? (zh ? '未检测到适配器依赖' : 'Adapter prerequisites not detected') : ''}
                        onClick={() => handleActivateGateway(gw.id)}
                        className="kb-btn-primary py-1 px-2.5 text-xs disabled:opacity-40"
                      >
                        {t.clusters.activateGateway}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </details>
        )}
      </div>}

      {/* Tier 2 & Tier 3: Registered Extension Plugins */}
      {scopedPlugins.length>0 && <div className="kb-card p-5 space-y-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
            <Puzzle className="w-4 h-4 text-indigo-500" />
            {isClusterMode ? (zh ? '本集群已安装组件' : 'Installed Cluster Components') : t.clusters.extSectionTitle}
          </h2>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
            {isClusterMode
              ? (zh ? '已安装到本集群的组件清单，可在此启停或卸载。' : 'Components installed in this cluster; enable, disable, or uninstall here.')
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
                <div className="flex items-center gap-2">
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
            {(installTarget.configSchema || []).map((field) => (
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
              <button type="submit" disabled={saving} className="kb-btn-primary">{saving ? t.common.loading : (lang === 'zh' ? '确认安装' : 'Install Now')}</button>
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
