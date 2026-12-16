import React, { useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import {
  AlertTriangle,
  Container,
  Globe,
  HardDrive,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import {
  api,
  Cluster,
  RegistryConfig,
  RouteLedgerItem,
  StaticPVInfo,
  StorageLedgerItem,
} from '../api';
import { useI18n } from '../i18n';
import { SpotlightCard } from './ui/Primitives';

interface Props {
  selectedClusterId: string;
  clusters: Cluster[];
  registries: RegistryConfig[];
  onNavigate: (tab: string) => void;
  onRefreshGlobal: () => void;
}

export const ResourcePoolsView: React.FC<Props> = ({
  selectedClusterId,
  clusters,
  registries,
  onNavigate,
  onRefreshGlobal,
}) => {
  const { t } = useI18n();
  const [tab, setTab] = useState<'storage' | 'routes' | 'registries'>('storage');
  const [managedOnly, setManagedOnly] = useState(true);
  const [loading, setLoading] = useState(false);

  const poolClusterId = selectedClusterId || clusters[0]?.id || '';
  const activeCluster = clusters.find((c) => c.id === poolClusterId);

  const [storageItems, setStorageItems] = useState<StorageLedgerItem[]>([]);
  const [staticPvs, setStaticPvs] = useState<StaticPVInfo[]>([]);
  const [routeItems, setRouteItems] = useState<RouteLedgerItem[]>([]);

  // Add Registry modal
  const [showAddRegistry, setShowAddRegistry] = useState(false);
  const [regForm, setRegForm] = useState({
    name: '',
    provider: 'acr',
    url: '',
    namespacePrefix: '',
    username: '',
    password: '',
    insecure: false,
    isDefault: false,
    description: '',
  });
  const [saving, setSaving] = useState(false);
  const [errMsg, setErrMsg] = useState('');

  const loadPools = async () => {
    if (!poolClusterId) return;
    setLoading(true);
    try {
      const [sp, rp] = await Promise.all([
        api.clusterStoragePool(poolClusterId),
        api.clusterRoutePool(poolClusterId),
      ]);
      setStorageItems(sp.items || []);
      setStaticPvs(sp.availableStaticPVs || []);
      setRouteItems(rp.items || []);
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (poolClusterId && tab !== 'registries') loadPools();
  }, [poolClusterId, tab]);

  const handleAddRegistry = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setErrMsg('');
    try {
      await api.createRegistry(regForm);
      setShowAddRegistry(false);
      setRegForm({
        name: '',
        provider: 'acr',
        url: '',
        namespacePrefix: '',
        username: '',
        password: '',
        insecure: false,
        isDefault: false,
        description: '',
      });
      onRefreshGlobal();
    } catch (err: any) {
      setErrMsg(err.message);
    } finally {
      setSaving(false);
    }
  };

  const visibleStorage = managedOnly
    ? storageItems.filter((it) => it.managedBy === 'kubeberth' || Boolean(it.spaceId))
    : storageItems;

  const phaseBadge = (phase: string) => {
    const low = (phase || '').toLowerCase();
    if (low === 'bound' || low === 'programmed' || low === 'accepted') {
      return 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300';
    }
    if (low === 'pending' || low === 'unprogrammed') {
      return 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300';
    }
    return 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300';
  };

  const tabs = [
    { id: 'storage', label: `${t.approvals.tabStorage} (${visibleStorage.length})` },
    { id: 'routes', label: `${t.approvals.tabRoutes} (${routeItems.length})` },
    { id: 'registries', label: `${t.clusters.tabRegistries} (${registries.length})` },
  ] as const;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight">{t.approvals.poolsTitle}</h1>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">{t.approvals.poolsSubtitle}</p>
        </div>
        <div className="flex items-center gap-2">
          {tab === 'registries' ? (
            <button onClick={() => { setErrMsg(''); setShowAddRegistry(true); }} className="kb-btn-primary">
              <Plus className="w-4 h-4" />
              {t.clusters.addRegistry}
            </button>
          ) : (
            <button onClick={loadPools} className="kb-btn-secondary">
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
              {t.common.refresh}
            </button>
          )}
        </div>
      </div>

      {/* Magnetic Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-slate-200/60 dark:bg-zinc-900/90 border border-slate-200/80 dark:border-white/10">
          {tabs.map((tb) => {
            const active = tab === tb.id;
            return (
              <button
                key={tb.id}
                onClick={() => setTab(tb.id)}
                className={`relative px-3.5 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap cursor-pointer ${
                  active ? 'text-slate-900 dark:text-white' : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-200'
                }`}
              >
                {active && (
                  <motion.div
                    layoutId="pools-tab-pill"
                    transition={{ type: 'spring', stiffness: 420, damping: 32 }}
                    className="absolute inset-0 bg-white dark:bg-zinc-800 rounded-lg shadow-sm border border-slate-200/60 dark:border-white/10"
                  />
                )}
                <span className="relative z-10">{tb.label}</span>
              </button>
            );
          })}
        </div>

        {tab === 'storage' && (
          <label className="inline-flex items-center gap-2 text-xs text-slate-600 dark:text-zinc-300 cursor-pointer select-none">
            <input type="checkbox" checked={managedOnly} onChange={(e) => setManagedOnly(e.target.checked)} />
            {t.approvals.managedOnly} ({storageItems.length} total)
          </label>
        )}
      </div>

      {/* Tab 1: Storage Volume Ledger & Static PV Pool */}
      {tab === 'storage' && (
        <div className="space-y-4">
          <div className="kb-card p-4">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2 mb-3">
              <HardDrive className="w-4 h-4 text-indigo-500" />
              {t.approvals.storageAllocated} ({activeCluster?.name || '-'})
            </h2>
            {visibleStorage.length === 0 ? (
              <div className="text-xs text-slate-400 py-8 text-center">{t.common.empty}</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs text-slate-500 dark:text-zinc-400 border-b border-slate-200/70 dark:border-white/10">
                      <th className="pb-2 font-medium whitespace-nowrap">PVC</th>
                      <th className="pb-2 font-medium whitespace-nowrap">{t.common.space} / NS</th>
                      <th className="pb-2 font-medium whitespace-nowrap">Capacity</th>
                      <th className="pb-2 font-medium whitespace-nowrap">StorageClass</th>
                      <th className="pb-2 font-medium whitespace-nowrap">Phase</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-white/5 text-xs">
                    {visibleStorage.map((it) => (
                      <tr key={`${it.namespace}-${it.claimName}`} className="hover:bg-slate-50/70 dark:hover:bg-white/[0.02]">
                        <td className="py-2.5 font-semibold text-slate-800 dark:text-zinc-100 kb-mono whitespace-nowrap">{it.claimName}</td>
                        <td className="py-2.5 text-slate-600 dark:text-zinc-300 whitespace-nowrap">
                          {it.spaceName ? `${it.spaceName} (${it.namespace})` : it.namespace}
                        </td>
                        <td className="py-2.5 text-slate-700 dark:text-zinc-300 kb-mono">{it.capacity}</td>
                        <td className="py-2.5 text-slate-500 dark:text-zinc-400 kb-mono">{it.storageClass || '-'}</td>
                        <td className="py-2.5">
                          <span className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${phaseBadge(it.phase)}`}>
                            {it.phase}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="kb-card p-4">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white mb-2">{t.approvals.staticPvPool}</h2>
            {staticPvs.length === 0 ? (
              <div className="text-xs text-slate-500 dark:text-zinc-400 py-3">{t.approvals.noStaticPvs}</div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                {staticPvs.map((pv) => (
                  <div key={pv.name} className="border border-slate-200 dark:border-white/10 rounded-xl p-3 text-xs bg-slate-50/60 dark:bg-zinc-950/60">
                    <div className="font-semibold text-slate-800 dark:text-zinc-100 kb-mono">{pv.name}</div>
                    <div className="text-slate-500 dark:text-zinc-400 mt-1">{pv.capacity} · {pv.storageClass || 'static'}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Tab 2: Pure Gateway API Routes Ledger */}
      {tab === 'routes' && (
        <div className="space-y-4">
          {activeCluster && !activeCluster.poolConfig?.gatewayPlugin && (
            <div className="bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-400/25 rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-xs text-amber-800 dark:text-amber-200">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                {t.approvals.gatewayWarning}
              </div>
              <button onClick={() => onNavigate('plugins')} className="kb-btn-primary py-1.5 px-3 text-xs">
                {t.approvals.goEnableGateway}
              </button>
            </div>
          )}

          <div className="kb-card p-4">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2 mb-3">
              <Globe className="w-4 h-4 text-cyan-500" />
              {t.approvals.tabRoutes} ({activeCluster?.name || '-'})
            </h2>
            {routeItems.length === 0 ? (
              <div className="text-xs text-slate-400 py-8 text-center">{t.common.empty}</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs text-slate-500 dark:text-zinc-400 border-b border-slate-200/70 dark:border-white/10">
                      <th className="pb-2 font-medium whitespace-nowrap">Kind</th>
                      <th className="pb-2 font-medium whitespace-nowrap">Access URL</th>
                      <th className="pb-2 font-medium whitespace-nowrap">Backend Service</th>
                      <th className="pb-2 font-medium whitespace-nowrap">{t.common.space} / NS</th>
                      <th className="pb-2 font-medium whitespace-nowrap">{t.common.status}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-white/5 text-xs">
                    {routeItems.map((rt, idx) => (
                      <tr key={`${rt.namespace}-${rt.routeName}-${idx}`} className="hover:bg-slate-50/70 dark:hover:bg-white/[0.02]">
                        <td className="py-2.5 whitespace-nowrap">
                          <span className="px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 kb-mono font-semibold text-[11px]">
                            {rt.kind}
                          </span>
                        </td>
                        <td className="py-2.5 kb-mono text-cyan-600 dark:text-cyan-400 whitespace-nowrap">{rt.accessUrl}</td>
                        <td className="py-2.5 kb-mono text-slate-700 dark:text-zinc-300 whitespace-nowrap">
                          {rt.serviceName}:{rt.servicePort}
                        </td>
                        <td className="py-2.5 text-slate-600 dark:text-zinc-400 whitespace-nowrap">{rt.spaceName || rt.namespace}</td>
                        <td className="py-2.5 whitespace-nowrap">
                          <span className={`px-2 py-0.5 rounded-full text-[11px] font-medium kb-mono ${phaseBadge(rt.status || 'Unprogrammed')}`}>
                            {rt.status || 'Unprogrammed'}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Tab 3: Container Registries */}
      {tab === 'registries' && (
        <div className="space-y-4">
          <div className="kb-card p-4 text-xs text-slate-600 dark:text-zinc-300 flex items-center gap-2.5">
            <Container className="w-4 h-4 text-indigo-500 shrink-0" />
            <span>{t.clusters.regDesc}</span>
          </div>

          {registries.length === 0 ? (
            <div className="kb-card p-10 text-center space-y-3">
              <Container className="w-8 h-8 text-slate-300 dark:text-zinc-700 mx-auto" />
              <div className="text-sm text-slate-500 dark:text-zinc-400">{t.common.empty}</div>
              <button onClick={() => setShowAddRegistry(true)} className="kb-btn-primary">
                <Plus className="w-4 h-4" />
                {t.clusters.addRegistry}
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {registries.map((r) => (
                <SpotlightCard key={r.id} className="p-4">
                  <div className="space-y-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-2">
                          <Container className="w-4 h-4 text-indigo-500" />
                          <h3 className="font-semibold text-sm text-slate-900 dark:text-white">{r.name}</h3>
                          {r.isDefault && (
                            <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded-full bg-indigo-600 text-white">
                              DEFAULT
                            </span>
                          )}
                        </div>
                        <div className="text-xs kb-mono text-indigo-600 dark:text-indigo-400 mt-1">
                          {r.url}{r.namespacePrefix ? `/${r.namespacePrefix}` : ''}
                        </div>
                      </div>
                      <button
                        aria-label={t.common.delete}
                        onClick={async () => {
                          if (confirm(t.common.confirmDelete)) {
                            await api.deleteRegistry(r.id);
                            onRefreshGlobal();
                          }
                        }}
                        className="p-1 text-slate-400 hover:text-rose-500 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <div className="flex flex-wrap gap-1.5 text-[10px] kb-mono">
                      <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 uppercase">
                        {r.provider}
                      </span>
                      <span className={`px-2 py-0.5 rounded ${r.hasAuth ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'bg-slate-100 dark:bg-zinc-800 text-slate-500'}`}>
                        {r.hasAuth ? `AUTH (${r.username})` : 'ANONYMOUS'}
                      </span>
                      {r.insecure && (
                        <span className="px-2 py-0.5 rounded bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300">
                          INSECURE-HTTP
                        </span>
                      )}
                    </div>
                    {r.description && <p className="text-xs text-slate-500 dark:text-zinc-400">{r.description}</p>}
                  </div>
                </SpotlightCard>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Add Container Registry Modal */}
      {showAddRegistry && (
        <div className="fixed inset-0 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form onSubmit={handleAddRegistry} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-lg p-5 space-y-3.5 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">{t.clusters.addRegistry}</h3>
              <button aria-label={t.common.close} type="button" onClick={() => setShowAddRegistry(false)} className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            {errMsg && <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 rounded-xl p-2.5">{errMsg}</div>}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="kb-label">名称 / Name</label>
                <input required value={regForm.name} onChange={(e) => setRegForm({ ...regForm, name: e.target.value })} className="kb-input" placeholder="阿里云 ACR" />
              </div>
              <div>
                <label className="kb-label">类型 / Provider</label>
                <select value={regForm.provider} onChange={(e) => setRegForm({ ...regForm, provider: e.target.value })} className="kb-input">
                  <option value="acr">Aliyun ACR</option>
                  <option value="harbor">Harbor</option>
                  <option value="dockerhub">Docker Hub</option>
                  <option value="ghcr">GitHub GHCR</option>
                  <option value="local">Cluster-local Registry</option>
                </select>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="kb-label">仓库地址 / Registry URL</label>
                <input required value={regForm.url} onChange={(e) => setRegForm({ ...regForm, url: e.target.value })} className="kb-input kb-mono" placeholder="registry.cn-hangzhou.aliyuncs.com" />
              </div>
              <div>
                <label className="kb-label">命名空间前缀 / Prefix</label>
                <input value={regForm.namespacePrefix} onChange={(e) => setRegForm({ ...regForm, namespacePrefix: e.target.value })} className="kb-input kb-mono" placeholder="my-org" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="kb-label">用户名（可选）</label>
                <input value={regForm.username} onChange={(e) => setRegForm({ ...regForm, username: e.target.value })} className="kb-input" />
              </div>
              <div>
                <label className="kb-label">密码 / Token（可选）</label>
                <input type="password" value={regForm.password} onChange={(e) => setRegForm({ ...regForm, password: e.target.value })} className="kb-input" />
              </div>
            </div>
            <div className="flex flex-wrap gap-4 text-xs text-slate-700 dark:text-zinc-300">
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={regForm.isDefault} onChange={(e) => setRegForm({ ...regForm, isDefault: e.target.checked })} />
                设为默认镜像仓库 / Default
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={regForm.insecure} onChange={(e) => setRegForm({ ...regForm, insecure: e.target.checked })} />
                HTTP 非加密仓库 / Insecure
              </label>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowAddRegistry(false)} className="kb-btn-secondary">{t.common.cancel}</button>
              <button type="submit" disabled={saving} className="kb-btn-primary">{t.common.create}</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
