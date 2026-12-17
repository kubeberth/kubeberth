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
  selectedClusterId: string;
  clusters: Cluster[];
  plugins: Plugin[];
  onRefreshGlobal: () => void;
}

export const PluginsView: React.FC<Props> = ({
  selectedClusterId,
  clusters,
  plugins,
  onRefreshGlobal,
}) => {
  const { lang, t } = useI18n();
  const targetClusterId = selectedClusterId || clusters[0]?.id || '';
  const targetCluster = clusters.find((c) => c.id === targetClusterId);

  const [gateways, setGateways] = useState<GatewayAdapterStatus[]>([]);
  const [gatewayClasses, setGatewayClasses] = useState<string[]>([]);
  const [clusterGateways, setClusterGateways] = useState<string[]>([]);
  const [gwLoading, setGwLoading] = useState(false);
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
  const [catalogLoading, setCatalogLoading] = useState(false);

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
    type: 'approval-notifier',
    displayTier: 'infrastructure',
    description: '',
    endpoint: '',
    enabled: true,
  });

  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState('');
  const [flashMsg, setFlashMsg] = useState('');
  const [errMsg, setErrMsg] = useState('');

  const loadGateways = async (cid: string) => {
    if (!cid) return;
    setGwLoading(true);
    try {
      const res = await api.clusterGateways(cid);
      setGateways(res.adapters || []);
      setGatewayClasses(res.gatewayClasses || []);
      setClusterGateways(res.gateways || []);
    } catch {
      setGateways([]);
      setGatewayClasses([]);
      setClusterGateways([]);
    } finally {
      setGwLoading(false);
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
  }, [targetClusterId, clusters]);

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
    setInstallClusterId(targetClusterId || clusters[0]?.id || '');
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
        pluginId: installTarget.id,
        clusterId: installClusterId,
        config: installCfg,
        useChinaMirror: installMirror,
      });
      setInstallTarget(null);
      const extra = res.autoRegisteredRegistry ? ` · Registry: ${res.autoRegisteredRegistry}` : '';
      setFlashMsg(
        `Installed ${res.plugin.displayName} v${res.version} (${res.installMode}, ${res.appliedResources?.length || 0} K8s resources)${extra}`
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
        clusterId: tgzClusterId || targetClusterId || clusters[0]?.id || '',
        useChinaMirror: tgzMirror,
        config: tgzStorage ? { storageSize: tgzStorage } : undefined,
      });
      setShowTgzModal(false);
      setTgzFile(null);
      const extra = res.autoRegisteredRegistry ? ` · Auto-registered Registry: ${res.autoRegisteredRegistry}` : '';
      setFlashMsg(
        `Offline .tgz installed: ${res.plugin.displayName} v${res.version} (${res.appliedResources?.length || 0} K8s resources)${extra}`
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
          ? `默认 Gateway 已初始化并监听 HTTP :${gwHttpPort || 80}`
          : `Gateway API default Gateway ensured on HTTP :${gwHttpPort || 80}!`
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
        type: 'approval-notifier',
        displayTier: 'infrastructure',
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
    return t.clusters.tierInfra;
  };

  return (
    <div className="space-y-5 min-w-0 max-w-full">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight">{t.clusters.pluginsTitle}</h1>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">{t.clusters.pluginsSubtitle}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={() => {
              setErrMsg('');
              setTgzClusterId(targetClusterId || clusters[0]?.id || '');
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
            {lang === 'zh' ? '插件源设置' : 'Catalog Source'}
          </button>
          <button onClick={() => { setErrMsg(''); setShowAddPlugin(true); }} className="kb-btn-primary">
            <Plus className="w-4 h-4" />
            {t.clusters.addPlugin}
          </button>
        </div>
      </div>

      {/* Official Plugin Marketplace (kubeberth/plugins v1alpha1) */}
      <div className="kb-card p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
              <Package className="w-4 h-4 text-indigo-500" />
              {lang === 'zh' ? '官方插件市场 (kubeberth/plugins · 支持在线与离线 .tgz)' : 'Official Plugin Marketplace (Online & Air-Gapped .tgz)'}
            </h2>
            <p className="text-xs text-slate-500 dark:text-zinc-400 kb-mono mt-0.5 truncate">
              Index: {catalogSource.indexUrl} {catalogSource.useChinaMirror ? '· China Mirror ON' : ''}
            </p>
          </div>
          <button onClick={loadCatalog} className="kb-btn-secondary py-1 px-2.5 text-xs">
            <RefreshCw className={`w-3.5 h-3.5 ${catalogLoading ? 'animate-spin' : ''}`} />
            {t.common.refresh}
          </button>
        </div>

        {catalogErr && (
          <div className="text-xs text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-400/25 rounded-xl p-3">
            {lang === 'zh'
              ? `在线目录拉取失败（可直接点击右上角「离线导入 .tgz」或配置插件源 Token/本地路径）：${catalogErr}`
              : `Online catalog fetch failed (use "Import .tgz" for offline packages or configure Catalog Source): ${catalogErr}`}
          </div>
        )}

        {catalog.length > 0 && (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
            {catalog.map((entry) => {
              const inst = installedMap[entry.id] || installedMap[entry.name];
              return (
                <div
                  key={entry.id}
                  className="rounded-2xl border border-slate-200/80 dark:border-white/10 bg-white/80 dark:bg-zinc-900/70 p-4 flex flex-col justify-between gap-3"
                >
                  <div className="space-y-1.5">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="font-semibold text-sm text-slate-900 dark:text-white">
                          {lang === 'zh' && entry.displayNameZh ? entry.displayNameZh : entry.displayName}
                        </div>
                        <div className="text-[11px] kb-mono text-slate-400">
                          {entry.id} · v{entry.version} · {entry.installMode}
                        </div>
                      </div>
                      {inst && (
                        <span className="px-2 py-0.5 text-[10px] font-semibold rounded-full bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-400/25 shrink-0">
                          {lang === 'zh' ? '已安装' : 'Installed'}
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
                      {inst ? (lang === 'zh' ? '重装 / 配置' : 'Configure') : lang === 'zh' ? '一键安装' : 'Install'}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {flashMsg && (
        <div className="text-xs text-emerald-700 dark:text-emerald-300 bg-emerald-50/80 dark:bg-emerald-500/10 border border-emerald-200/80 dark:border-emerald-400/20 rounded-xl p-3 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          {flashMsg}
        </div>
      )}

      {/* Tier 1: Pure Kubernetes Gateway API Adapters */}
      <div className="kb-card p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
              <Globe className="w-4 h-4 text-indigo-500" />
              {t.clusters.gatewaySectionTitle}
            </h2>
            <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">{t.clusters.gatewaySectionDesc}</p>
          </div>
          {targetCluster && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-300 font-medium kb-mono">
                {targetCluster.name}
              </span>
              <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-zinc-400">
                <span>HTTP:</span>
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
              <button disabled={bootstrapping} onClick={handleBootstrapGateway} className="kb-btn-secondary py-1 px-2.5 text-xs">
                <Sparkles className={`w-3.5 h-3.5 text-indigo-500 ${bootstrapping ? 'animate-spin' : ''}`} />
                {t.clusters.bootstrapGw}
              </button>
              <button aria-label={t.common.refresh} onClick={() => loadGateways(targetCluster.id)} className="kb-btn-secondary py-1 px-2 text-xs">
                <RefreshCw className={`w-3.5 h-3.5 ${gwLoading ? 'animate-spin' : ''}`} />
              </button>
            </div>
          )}
        </div>

        {(gatewayClasses.length > 0 || clusterGateways.length > 0) && (
          <div className="flex flex-wrap items-center gap-2 text-[11px] kb-mono bg-slate-50/80 dark:bg-zinc-950/60 border border-slate-200/80 dark:border-white/10 rounded-xl px-3 py-2">
            <span className="text-slate-500 dark:text-zinc-400 font-sans font-medium">GatewayClass:</span>
            {gatewayClasses.length > 0 ? (
              gatewayClasses.map((gc) => (
                <span key={gc} className="px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300">
                  {gc}
                </span>
              ))
            ) : (
              <span className="text-slate-400">none</span>
            )}
            <span className="text-slate-300 dark:text-zinc-700 mx-1">|</span>
            <span className="text-slate-500 dark:text-zinc-400 font-sans font-medium">Gateways:</span>
            {clusterGateways.length > 0 ? (
              clusterGateways.map((g) => (
                <span key={g} className="px-2 py-0.5 rounded bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                  {g}
                </span>
              ))
            ) : (
              <span className="text-amber-600 dark:text-amber-400">none</span>
            )}
          </div>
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
                  <span className="font-semibold text-sm text-slate-900 dark:text-white">{gw.name}</span>
                  {gw.active && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-semibold rounded-full bg-indigo-600 text-white whitespace-nowrap">
                      <CheckCircle2 className="w-3 h-3" />
                      {t.clusters.activeBadge}
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap gap-1.5 mt-2.5 text-[10px] kb-mono">
                  <span
                    className={`px-2 py-0.5 rounded-full font-medium border ${
                      gw.httpRouteReady
                        ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-200/80 dark:border-emerald-400/25'
                        : 'bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400 border-slate-200/60 dark:border-white/10'
                    }`}
                  >
                    {gw.httpRouteReady ? `✓ ${t.clusters.httpReady}` : `○ ${t.clusters.httpMissing}`}
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded-full font-medium border ${
                      gw.tcpRouteReady
                        ? 'bg-cyan-50 dark:bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border-cyan-200/80 dark:border-cyan-400/25'
                        : 'bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400 border-slate-200/60 dark:border-white/10'
                    }`}
                  >
                    {gw.tcpRouteReady ? `✓ ${t.clusters.tcpReady}` : `○ ${t.clusters.tcpMissing}`}
                  </span>
                </div>

                {gw.detectedDetail && (
                  <div className="text-[11px] text-slate-500 dark:text-zinc-400 kb-mono mt-2 break-words">
                    {gw.detectedDetail}
                  </div>
                )}
              </div>

              <div className="flex justify-end pt-2.5 border-t border-slate-100 dark:border-white/10">
                {gw.active ? (
                  <button disabled={saving} onClick={() => handleActivateGateway('')} className="kb-btn-secondary py-1 px-2.5 text-xs">
                    {t.clusters.deactivateGateway}
                  </button>
                ) : (
                  <button
                    disabled={saving || !gw.detected}
                    title={!gw.detected ? 'Controller / GatewayClass not detected in this cluster' : ''}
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
      </div>

      {/* Tier 2 & Tier 3: Registered Extension Plugins */}
      <div className="kb-card p-5 space-y-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
            <Puzzle className="w-4 h-4 text-indigo-500" />
            {t.clusters.extSectionTitle}
          </h2>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">{t.clusters.extSectionDesc}</p>
        </div>

        {plugins.length === 0 ? (
          <div className="text-xs text-slate-400 py-6 text-center border border-dashed border-slate-200 dark:border-white/10 rounded-xl">
            {t.common.empty}
          </div>
        ) : (
          <div className="divide-y divide-slate-100 dark:divide-white/5">
            {plugins.map((pl) => (
              <div key={pl.id} className="py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-semibold text-sm text-slate-900 dark:text-white">{pl.displayName}</span>
                    <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-300 kb-mono">{pl.type}</span>
                    <span className="px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 font-medium">
                      {tierLabel(pl.displayTier || 'infrastructure')}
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
                          setFlashMsg(r.ok ? `${pl.displayName}: HTTP ${r.statusCode} OK` : `${pl.displayName}: failed (${r.error || r.statusCode})`);
                          setTimeout(() => setFlashMsg(''), 4000);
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
                      await api.updatePlugin(pl.id, { enabled: !pl.enabled });
                      onRefreshGlobal();
                    }}
                    className={`px-2.5 py-1 rounded-lg font-medium cursor-pointer border ${
                      pl.enabled
                        ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-400/25'
                        : 'bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400 border-slate-200 dark:border-white/10'
                    }`}
                  >
                    {pl.enabled ? t.common.enabled : t.common.disabled}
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
        )}
      </div>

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
            {installTarget.installMode === 'k8s-manifest' && (
              <div>
                <label className="kb-label">Target Cluster</label>
                <select value={installClusterId} onChange={(e) => setInstallClusterId(e.target.value)} className="kb-input">
                  {clusters.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.env})</option>)}
                </select>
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
                      checked={(installCfg[field.key] ?? 'true') !== 'false'}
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
              <label className="kb-label">Plugin Package (.tgz) *</label>
              <input
                type="file"
                accept=".tgz,.tar.gz"
                required
                onChange={(e) => setTgzFile(e.target.files?.[0] || null)}
                className="kb-input text-xs"
              />
            </div>
            <div>
              <label className="kb-label">Target Cluster (for k8s-manifest plugins)</label>
              <select value={tgzClusterId} onChange={(e) => setTgzClusterId(e.target.value)} className="kb-input">
                {clusters.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.env})</option>)}
              </select>
            </div>
            <div>
              <label className="kb-label">Storage Size Override (e.g. local-registry PVC)</label>
              <input value={tgzStorage} onChange={(e) => setTgzStorage(e.target.value)} className="kb-input kb-mono text-xs" />
            </div>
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
                {lang === 'zh' ? '插件源 Index 配置' : 'Plugin Catalog Index Source'}
              </h3>
              <button type="button" onClick={() => setShowSourceModal(false)} className="p-1 text-slate-400 cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            <div>
              <label className="kb-label">Index URL (HTTP/HTTPS or file://)</label>
              <input required value={srcForm.indexUrl} onChange={(e) => setSrcForm({ ...srcForm, indexUrl: e.target.value })} className="kb-input kb-mono text-xs" />
            </div>
            <div>
              <label className="kb-label">Optional Bearer Token (for private GitHub/internal mirrors)</label>
              <input type="password" value={srcForm.authToken} onChange={(e) => setSrcForm({ ...srcForm, authToken: e.target.value })} placeholder={catalogSource.hasAuthToken ? 'Saved (leave blank to keep)' : 'ghp_...'} className="kb-input kb-mono text-xs" />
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
                {lang === 'zh' ? `卸载插件 · ${uninstallTarget.displayName}` : `Uninstall Plugin · ${uninstallTarget.displayName}`}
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
                        ? `Uninstalled & cleaned: ${res.cleanedResources.join(', ')}`
                        : 'Plugin removed cleanly.'
                    );
                    setTimeout(() => setFlashMsg(''), 5000);
                    await onRefreshGlobal();
                    await loadCatalog();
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
            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="kb-label">标识 / Name (ID)</label>
                <input required value={plForm.name} onChange={(e) => setPlForm({ ...plForm, name: e.target.value })} className="kb-input kb-mono" placeholder="feishu-bot" />
              </div>
              <div>
                <label className="kb-label">显示名称 / Display Name</label>
                <input required value={plForm.displayName} onChange={(e) => setPlForm({ ...plForm, displayName: e.target.value })} className="kb-input" placeholder="飞书通知" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="kb-label">插件类型 / Type</label>
                <select value={plForm.type} onChange={(e) => setPlForm({ ...plForm, type: e.target.value })} className="kb-input">
                  <option value="approval-notifier">approval-notifier</option>
                  <option value="proxy-guardrail">proxy-guardrail</option>
                  <option value="pipeline-provider">pipeline-provider</option>
                  <option value="ui-page">ui-page</option>
                </select>
              </div>
              <div>
                <label className="kb-label">展示层级 / Display Tier</label>
                <select value={plForm.displayTier} onChange={(e) => setPlForm({ ...plForm, displayTier: e.target.value })} className="kb-input">
                  <option value="infrastructure">{t.clusters.tierInfra}</option>
                  <option value="space">{t.clusters.tierSpace}</option>
                  <option value="global">{t.clusters.tierGlobal}</option>
                </select>
              </div>
            </div>
            <div>
              <label className="kb-label">Endpoint URL</label>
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
