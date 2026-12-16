import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Globe,
  Plus,
  Puzzle,
  RefreshCw,
  Send,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  api,
  Cluster,
  GatewayAdapterStatus,
  Plugin,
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
  const { t } = useI18n();
  const targetClusterId = selectedClusterId || clusters[0]?.id || '';
  const targetCluster = clusters.find((c) => c.id === targetClusterId);

  const [gateways, setGateways] = useState<GatewayAdapterStatus[]>([]);
  const [gatewayClasses, setGatewayClasses] = useState<string[]>([]);
  const [clusterGateways, setClusterGateways] = useState<string[]>([]);
  const [gwLoading, setGwLoading] = useState(false);
  const [bootstrapping, setBootstrapping] = useState(false);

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

  useEffect(() => {
    if (targetClusterId) loadGateways(targetClusterId);
  }, [targetClusterId, clusters]);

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
      });
      setFlashMsg('Gateway API default Gateway ensured & synced!');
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
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight">{t.clusters.pluginsTitle}</h1>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">{t.clusters.pluginsSubtitle}</p>
        </div>
        <button onClick={() => { setErrMsg(''); setShowAddPlugin(true); }} className="kb-btn-primary">
          <Plus className="w-4 h-4" />
          {t.clusters.addPlugin}
        </button>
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
                    onClick={async () => {
                      if (confirm(t.common.confirmDelete)) {
                        await api.deletePlugin(pl.id);
                        onRefreshGlobal();
                      }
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
