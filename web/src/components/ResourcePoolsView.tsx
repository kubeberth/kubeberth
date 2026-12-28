import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Container,
  Copy,
  GitBranch,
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
  SourceRepository,
  StaticPVInfo,
  StorageLedgerItem,
  Team,
} from '../api';
import { useI18n } from '../i18n';
import { getLocalRegistryNotice } from './upgradeGuidance';
import { validateRegistryUrlInput, validateSourceRepoPresetInput } from './spaceDeliveryBinding';
import { ResourceGovernance } from './ResourceGovernance';
import { SpotlightCard } from './ui/Primitives';

type PoolTab = 'usage' | 'storage' | 'routes' | 'registries';

interface Props {
  selectedClusterId: string;
  clusters: Cluster[];
  registries: RegistryConfig[];
  initialTab?: PoolTab;
  initialRepoTab?: 'registries' | 'source';
  teams?: Team[];
  initialSpaceId?: string;
  initialResource?: string;
  teamNames?: Record<string, string>;
  ownerNames?: Record<string, string>;
  embedded?: boolean;
  onNavigate: (tab: string) => void;
  onRefreshGlobal: () => void;
}

interface Ledger {
  clusterId: string;
  tab: 'storage' | 'routes';
  storage?: StorageLedgerItem[];
  staticPvs?: StaticPVInfo[];
  routes?: RouteLedgerItem[];
  failed?: boolean;
}

const statusLabels: Record<string, string> = {
  bound: '已绑定',
  pending: '等待绑定',
  lost: '绑定丢失',
  accepted: '网关已接收',
  programmed: '网关已接收',
  unprogrammed: '等待网关确认',
  rejected: '网关已拒绝',
};

const formatCapacity = (quantity: string) => quantity.replace(/^(\d+(?:\.\d+)?)([KMGTPE]i)$/, '$1 $2B');

export const ResourcePoolsView: React.FC<Props> = ({
  selectedClusterId,
  clusters,
  registries,
  initialTab = 'usage',
  initialRepoTab = 'registries',
  teams = [],
  initialSpaceId = '',
  initialResource = '',
  teamNames,
  ownerNames,
  embedded = false,
  onNavigate,
  onRefreshGlobal,
}) => {
  const { t, lang } = useI18n();
  const zh = lang === 'zh';
  const [tab, setTab] = useState<PoolTab>(initialTab);
  const [repoSubTab, setRepoSubTab] = useState<'registries' | 'source'>(initialRepoTab);
  const [sourceRepos, setSourceRepos] = useState<SourceRepository[]>([]);
  const [sourceRepoState, setSourceRepoState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [sourceRepoErr, setSourceRepoErr] = useState('');
  const [sourceTeamFilter, setSourceTeamFilter] = useState('');
  const [showAddSourceRepo, setShowAddSourceRepo] = useState(false);
  const [sourceForm, setSourceForm] = useState({ name: '', teamId: '', url: '', branch: '' });
  const [sourceFormErr, setSourceFormErr] = useState('');
  const [savingSource, setSavingSource] = useState(false);
  const [copiedRepoId, setCopiedRepoId] = useState('');
  const sourceSeqRef = useRef(0);

  useEffect(() => {
    setRepoSubTab(initialRepoTab);
  }, [initialRepoTab]);

  const loadSourceRepos = async (teamIdFilter: string) => {
    const seq = ++sourceSeqRef.current;
    setSourceRepoState('loading');
    setSourceRepoErr('');
    try {
      const res = await api.listSourceRepositories(teamIdFilter || undefined);
      if (seq !== sourceSeqRef.current) return;
      setSourceRepos(res.items || []);
      setSourceRepoState('ready');
    } catch (err: any) {
      if (seq !== sourceSeqRef.current) return;
      setSourceRepos([]);
      setSourceRepoErr(err?.message || (zh ? '暂时无法读取源码仓库列表。' : 'Could not load source repositories.'));
      setSourceRepoState('error');
    }
  };

  useEffect(() => {
    if (tab !== 'registries' || repoSubTab !== 'source') return;
    void loadSourceRepos(sourceTeamFilter);
  }, [tab, repoSubTab, sourceTeamFilter]);

  const handleAddSourceRepo = async (e: React.FormEvent) => {
    e.preventDefault();
    const validationErr = validateSourceRepoPresetInput(sourceForm, zh);
    if (validationErr) {
      setSourceFormErr(validationErr);
      return;
    }
    setSavingSource(true);
    setSourceFormErr('');
    try {
      await api.createSourceRepository({
        name: sourceForm.name.trim(),
        teamId: sourceForm.teamId.trim(),
        url: sourceForm.url.trim(),
        branch: sourceForm.branch.trim() || undefined,
      });
      setShowAddSourceRepo(false);
      setSourceForm({ name: '', teamId: sourceTeamFilter || teams[0]?.id || '', url: '', branch: '' });
      await loadSourceRepos(sourceTeamFilter);
    } catch (err: any) {
      setSourceFormErr(err?.message || (zh ? '登记源码仓库失败。' : 'Failed to register source repository.'));
    } finally {
      setSavingSource(false);
    }
  };

  const switchRepoSubTab = (next: 'registries' | 'source') => {
    setRepoSubTab(next);
    if (tab === 'registries') {
      const targetHash = next === 'source' ? '#/pools/registries?section=source' : '#/pools/registries';
      if (window.location.hash !== targetHash) {
        window.history.replaceState(null, '', targetHash);
      }
    }
  };
  const [spaceId, setSpaceId] = useState(initialSpaceId);
  const [resource, setResource] = useState(initialResource);
  const [managedOnly, setManagedOnly] = useState(true);
  const [ledger, setLedger] = useState<Ledger | null>(null);
  const [reload, setReload] = useState(0);

  const poolClusterId = selectedClusterId || clusters[0]?.id || '';
  const activeCluster = clusters.find((c) => c.id === poolClusterId);
  const showLedger = tab === 'storage' || tab === 'routes';
  const current = ledger?.clusterId === poolClusterId && ledger.tab === tab ? ledger : null;
  const loading = showLedger && !!poolClusterId && !current;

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

  useEffect(() => {
    setTab(initialTab);
    setSpaceId(initialSpaceId);
    setResource(initialResource);
  }, [initialTab, initialSpaceId, initialResource]);

  useEffect(() => {
    setLedger(null);
    if (!poolClusterId || (tab !== 'storage' && tab !== 'routes')) return;
    let cancelled = false;
    const base = { clusterId: poolClusterId, tab } as const;
    const load = async () => {
      try {
        if (tab === 'storage') {
          const data = await api.clusterStoragePool(poolClusterId);
          if (!cancelled) setLedger({ ...base, storage: data.items, staticPvs: data.availableStaticPVs });
        } else {
          const data = await api.clusterRoutePool(poolClusterId);
          if (!cancelled) setLedger({ ...base, routes: data.items });
        }
      } catch {
        if (!cancelled) setLedger({ ...base, failed: true });
      }
    };
    void load();
    return () => { cancelled = true; };
  }, [poolClusterId, tab, reload]);

  const handleAddRegistry = async (e: React.FormEvent) => {
    e.preventDefault();
    const urlErr = validateRegistryUrlInput(regForm.url, zh, { insecure: regForm.insecure });
    if (urlErr) {
      setErrMsg(urlErr);
      return;
    }
    setSaving(true);
    setErrMsg('');
    try {
      await api.createRegistry({ ...regForm, url: regForm.url.trim() });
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

  const clearFilters = () => {
    setSpaceId('');
    setResource('');
  };
  const filtered = !!(spaceId || resource);
  const storageItems = current?.storage ?? [];
  const staticPvs = current?.staticPvs ?? [];
  const managedStorage = managedOnly
    ? storageItems.filter((it) => it.managedBy === 'kubeberth' || Boolean(it.spaceId))
    : storageItems;
  const routes = current?.routes ?? [];
  const spaces = new Map<string, string>();
  const names = new Set<string>();
  for (const item of tab === 'storage' ? managedStorage : routes) {
    if (item.spaceId) spaces.set(item.spaceId, item.spaceName || item.namespace || item.spaceId);
    if (!spaceId || item.spaceId === spaceId) names.add('claimName' in item ? item.claimName : item.routeName);
  }
  const visibleStorage = managedStorage.filter(it =>
    (!spaceId || it.spaceId === spaceId) && (!resource || it.claimName === resource));
  const routeItems = routes.filter(it =>
    (!spaceId || it.spaceId === spaceId) && (!resource || it.routeName === resource));
  const unknown = zh ? '未知' : 'Unknown';
  const statusText = (phase?: string) => {
    if (!phase) return unknown;
    return zh ? statusLabels[phase.toLowerCase()] || phase : phase;
  };

  const phaseBadge = (phase: string) => {
    const low = (phase || '').toLowerCase();
    if (low === 'bound' || low === 'programmed' || low === 'accepted') {
      return 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300';
    }
    if (low === 'pending' || low === 'unprogrammed') {
      return 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300';
    }
    if (low === 'lost' || low === 'rejected') {
      return 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300';
    }
    return 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300';
  };

  const tabs = [
    { id: 'usage', label: zh ? '资源用量' : 'Resource usage' },
    { id: 'storage', label: t.approvals.tabStorage },
    { id: 'routes', label: t.approvals.tabRoutes },
    { id: 'registries', label: `${t.clusters.tabRegistries} (${registries.length})` },
  ] as const;

  const boundStorageCount = visibleStorage.filter((it) => (it.phase || '').toLowerCase() === 'bound').length;
  const totalStorageGi = visibleStorage.reduce((acc, it) => {
    const raw = (it.requestedCapacity || it.capacity || '').trim();
    const m = raw.match(/^(\d+(?:\.\d+)?)([KMGTPE]i)?$/i);
    if (!m) return acc;
    const val = Number(m[1]) || 0;
    const u = (m[2] || 'Gi').toLowerCase();
    if (u === 'ti') return acc + val * 1024;
    if (u === 'mi') return acc + val / 1024;
    if (u === 'ki') return acc + val / (1024 * 1024);
    return acc + val;
  }, 0);

  return (
    <div className="space-y-4">
      {!embedded && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight">
            {tab === 'registries' ? t.nav.registries : t.approvals.poolsTitle}
          </h1>
          <div className="flex flex-wrap items-center gap-2">
            {tab === 'registries' ? (
              repoSubTab === 'registries' ? (
                <>
                  {activeCluster && (
                    <button
                      type="button"
                      onClick={() => onNavigate('clusters/components?cluster=' + encodeURIComponent(activeCluster.id))}
                      className="kb-btn-secondary"
                    >
                      {zh ? '内置试用（Zot）' : 'Built-in trial (Zot)'}
                    </button>
                  )}
                  <button onClick={() => { setErrMsg(''); setShowAddRegistry(true); }} className="kb-btn-primary">
                    <Plus className="w-4 h-4" />
                    {t.clusters.addRegistry}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setSourceFormErr('');
                    setSourceForm({ name: '', teamId: sourceTeamFilter || teams[0]?.id || '', url: '', branch: '' });
                    setShowAddSourceRepo(true);
                  }}
                  className="kb-btn-primary"
                >
                  <Plus className="w-4 h-4" />
                  {zh ? '登记源码仓库' : 'Add Source Repo'}
                </button>
              )
            ) : showLedger && (
              <button onClick={() => setReload(n => n + 1)} disabled={loading || !poolClusterId} className="kb-btn-secondary">
                <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
                {t.common.refresh}
              </button>
            )}
          </div>
        </div>
      )}

      {!embedded && tab !== 'registries' && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="kb-section-tabs">
            {tabs.map((tb) => {
              const active = tab === tb.id;
              return (
                <button
                  key={tb.id}
                  aria-pressed={active}
                  onClick={() => {
                    if (!active) clearFilters();
                    setTab(tb.id);
                  }}
                >
                  {tb.label}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {tab === 'storage' && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <label className="inline-flex items-center gap-2 text-xs text-slate-600 dark:text-zinc-300 cursor-pointer select-none">
            <input type="checkbox" checked={managedOnly} onChange={(e) => setManagedOnly(e.target.checked)} />
            {t.approvals.managedOnly}
          </label>
          {embedded && (
            <button onClick={() => setReload(n => n + 1)} disabled={loading || !poolClusterId} className="kb-btn-secondary py-1.5 px-2.5 text-xs">
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              {t.common.refresh}
            </button>
          )}
        </div>
      )}
      {embedded && tab === 'routes' && (
        <div className="flex justify-end">
          <button onClick={() => setReload(n => n + 1)} disabled={loading || !poolClusterId} className="kb-btn-secondary py-1.5 px-2.5 text-xs">
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            {t.common.refresh}
          </button>
        </div>
      )}

      {tab === 'usage' && (
        <ResourceGovernance clusterId={selectedClusterId} teamNames={teamNames} ownerNames={ownerNames} />
      )}

      {showLedger && !poolClusterId && (
        <p className="kb-card p-4 text-sm">{zh ? '暂无可查看的集群。' : 'No clusters are available.'}</p>
      )}
      {loading && <p role="status" className="kb-card p-4 text-sm">{t.common.loading}</p>}
      {current?.failed && (
        <p role="alert" className="kb-card p-4 text-sm text-rose-700 dark:text-rose-300">
          {zh ? '无法读取当前集群的资源，请检查集群连接和权限后刷新。' : 'Unable to load resources. Check cluster connectivity and permissions, then refresh.'}
        </p>
      )}
      {current && !current.failed && null}

      {/* PVC ledger and unallocated static volumes */}
      {current?.tab === 'storage' && !current.failed && (
        <div className="space-y-4">
          <div className="kb-card p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-100 dark:border-white/10">
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                  <HardDrive className="w-4 h-4 text-indigo-500" />
                  <span>{t.approvals.storageAllocated} · {activeCluster?.name || poolClusterId}</span>
                  <span className="px-2 py-0.5 rounded-full text-xs kb-mono bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">
                    {boundStorageCount}/{visibleStorage.length} · {Math.round(totalStorageGi * 10) / 10} GiB
                  </span>
                </h2>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-zinc-400">
                  {zh ? '列出各空间已申请的存储卷（PVC）；「已绑定」表示底层卷已分配就绪。' : 'Allocated PVCs across project spaces. Bound indicates volume readiness.'}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label={t.common.space}
                  className="kb-input !w-auto min-w-[148px] py-1.5 text-xs"
                  value={spaceId}
                  onChange={e => { setSpaceId(e.target.value); setResource(''); }}
                >
                  <option value="">{zh ? '全部项目空间' : 'All spaces'}</option>
                  {spaceId && !spaces.has(spaceId) && <option value={spaceId}>{spaceId}</option>}
                  {[...spaces].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                </select>
                <select
                  aria-label={zh ? '存储卷声明名称' : 'Claim name'}
                  className="kb-input !w-auto min-w-[158px] py-1.5 text-xs"
                  value={resource}
                  onChange={e => setResource(e.target.value)}
                >
                  <option value="">{zh ? '全部 PVC 声明' : 'All PVCs'}</option>
                  {resource && !names.has(resource) && <option value={resource}>{resource}</option>}
                  {[...names].sort().map(name => <option key={name} value={name}>{name}</option>)}
                </select>
                {filtered && (
                  <button type="button" onClick={clearFilters} className="kb-btn-secondary py-1.5 px-2.5 text-xs">
                    {zh ? '清空筛选' : 'Reset'}
                  </button>
                )}
              </div>
            </div>
            {visibleStorage.length === 0 ? (
              <p className="text-sm text-slate-500 dark:text-zinc-400 py-8 text-center">
                {filtered || (managedOnly && storageItems.length)
                  ? (zh ? '没有符合筛选条件的存储卷声明。' : 'No claims match these filters.')
                  : (zh ? '当前集群暂无存储卷声明。' : 'No storage claims in this cluster.')}
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs text-slate-500 dark:text-zinc-400 border-b border-slate-200/70 dark:border-white/10">
                      <th className="pb-2 pr-4 font-medium whitespace-nowrap">{zh ? '存储卷声明（PVC）' : 'PVC'}</th>
                      <th className="pb-2 pr-4 font-medium whitespace-nowrap">{t.common.space} / {t.common.namespace}</th>
                      <th className="pb-2 pr-4 font-medium whitespace-nowrap">{zh ? '申请容量' : 'Requested capacity'}</th>
                      <th className="pb-2 pr-4 font-medium whitespace-nowrap">{zh ? '存储类型' : 'Storage class'}</th>
                      <th className="pb-2 font-medium whitespace-nowrap">{t.common.status}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-white/5 text-sm [&_td]:pr-4">
                    {visibleStorage.map((it) => (
                      <tr key={`${it.namespace}/${it.claimName}`} className="hover:bg-slate-50/70 dark:hover:bg-white/[0.02]">
                        <td className="py-2.5 font-semibold text-slate-800 dark:text-zinc-100 kb-mono whitespace-nowrap">{it.claimName}</td>
                        <td className="py-2.5 text-slate-600 dark:text-zinc-300 whitespace-nowrap">
                          {it.spaceName ? `${it.spaceName} (${it.namespace})` : it.namespace}
                        </td>
                        <td className="py-2.5 text-slate-700 dark:text-zinc-300 whitespace-nowrap">
                          {it.requestedCapacity ? <span title={it.requestedCapacity}>{formatCapacity(it.requestedCapacity)}</span> : unknown}
                          {!it.requestedCapacity && it.capacity && (
                            <div className="text-xs text-slate-500 dark:text-zinc-400">
                              {zh ? '接口返回容量' : 'Reported capacity'} {formatCapacity(it.capacity)}
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 text-slate-500 dark:text-zinc-400 kb-mono">{it.storageClass || '-'}</td>
                        <td className="py-2.5">
                          <span title={it.phase} className={`px-2 py-0.5 rounded-full text-sm whitespace-nowrap font-medium ${phaseBadge(it.phase)}`}>
                            {statusText(it.phase)}
                          </span>
                          {it.phase === 'Pending' && <div className="text-xs mt-1 max-w-60 whitespace-normal text-slate-600 dark:text-zinc-300">
                            {it.pendingReason === 'WaitForFirstConsumer'
                              ? (zh ? '等待应用首次使用此卷，挂载并调度后再检查绑定状态。' : 'Waiting for a workload to use this claim. Check after scheduling.')
                              : it.pendingReason === 'ProvisioningFailed' || it.pendingReason === 'FailedBinding'
                                ? (zh ? '最近一次供应或绑定失败，请查看卷事件。' : 'Recent provisioning or binding failure. Check events.')
                                : it.pendingReason ? (zh ? '正在等待存储供应。' : 'Waiting for storage provisioning.') : (zh ? '当前缺少原因，请查看卷事件。' : 'Reason unavailable. Check claim events.')}
                          </div>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <details className="kb-card p-4">
            <summary className="text-sm font-semibold text-slate-900 dark:text-white cursor-pointer">
              {zh ? '空闲静态卷（PV）' : 'Available static volumes (PV)'} ({staticPvs.length})
            </summary>
            {staticPvs.length === 0 ? (
              <div className="text-sm text-slate-500 dark:text-zinc-400 py-3">{zh ? '当前集群未查到空闲静态卷。' : 'No available static volumes found in this cluster.'}</div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5 mt-3">
                {staticPvs.map((pv) => (
                  <div key={pv.name} className="border border-slate-200 dark:border-white/10 rounded-xl p-3 text-xs bg-slate-50/60 dark:bg-zinc-950/60">
                    <div className="font-semibold text-slate-800 dark:text-zinc-100 kb-mono">{pv.name}</div>
                    <div className="text-slate-500 dark:text-zinc-400 mt-1">
                      {pv.capacity ? formatCapacity(pv.capacity) : unknown} · {pv.storageClass || (zh ? '未指定存储类型' : 'No storage class')}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </details>
        </div>
      )}

      {/* Gateway API routes */}
      {current?.tab === 'routes' && !current.failed && (
        <div className="space-y-4">
          {activeCluster && (!activeCluster.poolConfig?.gatewayPlugin || activeCluster.poolConfig.gatewayPlugin === 'none') && (
            <div className="bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-400/25 rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-xs text-amber-800 dark:text-amber-200">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                {t.approvals.gatewayWarning}
              </div>
              <button onClick={() => onNavigate('clusters/components?cluster=' + encodeURIComponent(activeCluster.id))} className="kb-btn-primary py-1.5 px-3 text-xs">
                {t.approvals.goEnableGateway}
              </button>
            </div>
          )}

          <div className="kb-card p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-100 dark:border-white/10">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                <Globe className="w-4 h-4 text-cyan-500" />
                <span>{t.approvals.tabRoutes} · {activeCluster?.name || poolClusterId}</span>
                <span className="px-2 py-0.5 rounded-full text-xs kb-mono bg-cyan-50 dark:bg-cyan-500/15 text-cyan-700 dark:text-cyan-300">
                  {routeItems.length}
                </span>
              </h2>
              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label={t.common.space}
                  className="kb-input !w-auto min-w-[148px] py-1.5 text-xs"
                  value={spaceId}
                  onChange={e => { setSpaceId(e.target.value); setResource(''); }}
                >
                  <option value="">{zh ? '全部项目空间' : 'All spaces'}</option>
                  {spaceId && !spaces.has(spaceId) && <option value={spaceId}>{spaceId}</option>}
                  {[...spaces].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                </select>
                <select
                  aria-label={zh ? '路由名称' : 'Route name'}
                  className="kb-input !w-auto min-w-[158px] py-1.5 text-xs"
                  value={resource}
                  onChange={e => setResource(e.target.value)}
                >
                  <option value="">{zh ? '全部访问路由' : 'All routes'}</option>
                  {resource && !names.has(resource) && <option value={resource}>{resource}</option>}
                  {[...names].sort().map(name => <option key={name} value={name}>{name}</option>)}
                </select>
                {filtered && (
                  <button type="button" onClick={clearFilters} className="kb-btn-secondary py-1.5 px-2.5 text-xs">
                    {zh ? '清空筛选' : 'Reset'}
                  </button>
                )}
              </div>
            </div>
            {routeItems.length === 0 ? (
              <p className="text-sm text-slate-500 dark:text-zinc-400 py-8 text-center">
                {filtered
                  ? (zh ? '没有符合筛选条件的路由。' : 'No routes match these filters.')
                  : activeCluster?.poolConfig?.gatewayPlugin && activeCluster.poolConfig.gatewayPlugin !== 'none'
                  ? (zh ? '当前集群未查到 HTTP 或 TCP 路由。若已提交申请，请核对审批结果和网关配置。' : 'No HTTP or TCP routes found. If you submitted a request, check its approval and gateway settings.')
                  : (zh ? '当前集群未查到 HTTP 或 TCP 路由。' : 'No HTTP or TCP routes found in this cluster.')}
              </p>
            ) : (
              <div className="overflow-x-auto">
                <p className="mb-3 text-sm text-slate-600 dark:text-zinc-300">
                  {zh ? '路由状态来自网关控制器。请另行验证应用能否通过所列地址访问。' : 'Route status comes from the gateway controller. Verify access to the application separately.'}
                </p>
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs text-slate-500 dark:text-zinc-400 border-b border-slate-200/70 dark:border-white/10">
                      <th className="pb-2 pr-4 font-medium whitespace-nowrap">{zh ? '路由名称与类型' : 'Route and type'}</th>
                      <th className="pb-2 pr-4 font-medium whitespace-nowrap">{zh ? '访问地址' : 'Access URL'}</th>
                      <th className="pb-2 pr-4 font-medium whitespace-nowrap">{zh ? '目标服务' : 'Backend service'}</th>
                      <th className="pb-2 pr-4 font-medium whitespace-nowrap">{t.common.space} / {t.common.namespace}</th>
                      <th className="pb-2 font-medium whitespace-nowrap">{t.common.status}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-white/5 text-sm [&_td]:pr-4">
                    {routeItems.map((rt, idx) => (
                      <tr key={`${rt.namespace}-${rt.routeName}-${idx}`} className="hover:bg-slate-50/70 dark:hover:bg-white/[0.02]">
                        <td className="py-2.5 whitespace-nowrap">
                          <div className="font-medium mb-1">{rt.routeName}</div>
                          <span className="px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 kb-mono font-semibold text-[11px]">
                            {rt.kind}
                          </span>
                        </td>
                        <td className="py-2.5 kb-mono text-cyan-600 dark:text-cyan-400 whitespace-nowrap">
                          {rt.accessUrl && /^https?:\/\//i.test(rt.accessUrl) ? (
                            <a href={rt.accessUrl} target="_blank" rel="noopener noreferrer" className="hover:underline">{rt.accessUrl}</a>
                          ) : (rt.accessUrl || unknown)}
                        </td>
                        <td className="py-2.5 kb-mono text-slate-700 dark:text-zinc-300 whitespace-nowrap">
                          {rt.serviceName}:{rt.servicePort}
                        </td>
                        <td className="py-2.5 text-slate-600 dark:text-zinc-400 whitespace-nowrap">{rt.spaceName ? `${rt.spaceName} (${rt.namespace})` : rt.namespace}</td>
                        <td className="py-2.5 whitespace-nowrap">
                          <span title={rt.status} className={`px-2 py-0.5 rounded-full text-sm font-medium ${phaseBadge(rt.status || '')}`}>
                            {statusText(rt.status)}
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

      {/* Repository Connections: Container Registries & Source Repositories */}
      {tab === 'registries' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="kb-section-tabs" role="tablist" aria-label={t.nav.registries}>
              <button
                type="button"
                role="tab"
                aria-selected={repoSubTab === 'registries'}
                aria-pressed={repoSubTab === 'registries'}
                onClick={() => switchRepoSubTab('registries')}
                className="inline-flex items-center gap-1.5 whitespace-nowrap"
              >
                <Container className="w-3.5 h-3.5 shrink-0" />
                <span>{zh ? `镜像仓库 (${registries.length})` : `Container Registries (${registries.length})`}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={repoSubTab === 'source'}
                aria-pressed={repoSubTab === 'source'}
                onClick={() => switchRepoSubTab('source')}
                className="inline-flex items-center gap-1.5 whitespace-nowrap"
              >
                <GitBranch className="w-3.5 h-3.5 shrink-0" />
                <span>
                  {zh
                    ? `源码仓库${sourceRepoState === 'ready' ? ` (${sourceRepos.length})` : ''}`
                    : `Source Repositories${sourceRepoState === 'ready' ? ` (${sourceRepos.length})` : ''}`}
                </span>
              </button>
            </div>
            {repoSubTab === 'source' && teams.length > 0 && (
              <div className="flex items-center gap-2 text-xs">
                <select
                  aria-label={zh ? '按团队筛选源码仓库' : 'Filter source repositories by team'}
                  value={sourceTeamFilter}
                  onChange={(e) => setSourceTeamFilter(e.target.value)}
                  className="kb-input !py-1.5 !text-xs w-auto min-w-[140px]"
                >
                  <option value="">{zh ? '全部团队' : 'All teams'}</option>
                  {teams.map((tm) => (
                    <option key={tm.id} value={tm.id}>
                      {teamNames?.[tm.id] || tm.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => void loadSourceRepos(sourceTeamFilter)}
                  disabled={sourceRepoState === 'loading'}
                  className="kb-btn-secondary !py-1.5 !px-2.5 !text-xs"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${sourceRepoState === 'loading' ? 'animate-spin' : ''}`} />
                  {t.common.refresh}
                </button>
              </div>
            )}
          </div>

          {repoSubTab === 'source' ? (
            <div className="space-y-4">
              <div className="kb-card p-3.5 text-xs text-slate-600 dark:text-zinc-300 flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex items-center gap-2.5 min-w-0">
                  <GitBranch className="w-4 h-4 text-indigo-500 shrink-0" />
                  <span>
                    {zh
                      ? '登记后团队可直接选用。仅保存无凭据 HTTPS 链接与默认分支，不托管代码、不授予权限；移除登记不影响现有项目。'
                      : 'Teams can pick registered repositories directly. Stores credential-free HTTPS URLs and default branches only; removing an entry does not affect existing projects.'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => onNavigate('spaces')}
                  className="kb-text-link text-xs shrink-0"
                >
                  {zh ? '前往项目空间 →' : 'Go to Project Spaces →'}
                </button>
              </div>

              {sourceRepoState === 'error' ? (
                <div role="alert" className="kb-card p-6 text-center space-y-3 border-amber-200 dark:border-amber-500/30">
                  <div className="text-xs text-amber-800 dark:text-amber-200">{sourceRepoErr}</div>
                  <button
                    type="button"
                    onClick={() => void loadSourceRepos(sourceTeamFilter)}
                    className="kb-btn-secondary text-xs"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    {zh ? '重试加载' : 'Retry'}
                  </button>
                </div>
              ) : sourceRepoState === 'loading' && sourceRepos.length === 0 ? (
                <div className="kb-card p-8 text-center text-xs text-slate-400">{t.common.loading}</div>
              ) : sourceRepos.length === 0 ? (
                <div className="kb-card p-10 text-center space-y-3">
                  <div className="w-12 h-12 rounded-2xl bg-indigo-50 dark:bg-indigo-500/15 text-indigo-600 dark:text-indigo-400 flex items-center justify-center mx-auto">
                    <GitBranch className="w-6 h-6" />
                  </div>
                  <div className="text-base font-semibold text-slate-900 dark:text-white">
                    {zh ? '尚未登记源码仓库' : 'No source repositories registered'}
                  </div>
                  <p className="text-xs text-slate-500 dark:text-zinc-400 max-w-lg mx-auto">
                    {zh
                      ? '登记后团队可直接选用，也可在创建或编辑项目时手填或跳过。'
                      : 'Register team HTTPS Git URLs so members can pick them directly, or enter/skip manually.'}
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      setSourceFormErr('');
                      setSourceForm({ name: '', teamId: sourceTeamFilter || teams[0]?.id || '', url: '', branch: '' });
                      setShowAddSourceRepo(true);
                    }}
                    className="kb-btn-primary"
                  >
                    <Plus className="w-4 h-4" />
                    {zh ? '登记源码仓库' : 'Add Source Repo'}
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
                  {sourceRepos.map((sr) => (
                    <SpotlightCard key={sr.id} className="p-4">
                      <div className="space-y-2">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <GitBranch className="w-4 h-4 text-indigo-500 shrink-0" />
                              <h3 className="font-semibold text-sm text-slate-900 dark:text-white truncate">{sr.name}</h3>
                              <span className="px-1.5 py-0.5 text-[10px] rounded bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">
                                {teamNames?.[sr.teamId] || sr.teamId}
                              </span>
                            </div>
                            <div className="flex items-center gap-1.5 mt-1 min-w-0">
                              <span
                                title={sr.url}
                                className="text-xs kb-mono text-indigo-600 dark:text-indigo-400 truncate block min-w-0"
                              >
                                {sr.url}
                              </span>
                              <button
                                type="button"
                                aria-label={zh ? '复制仓库地址' : 'Copy repository URL'}
                                title={copiedRepoId === sr.id ? t.common.copied : (zh ? '复制完整地址' : 'Copy full URL')}
                                onClick={() => {
                                  navigator.clipboard?.writeText(sr.url).then(() => {
                                    setCopiedRepoId(sr.id);
                                    window.setTimeout(() => setCopiedRepoId((cur) => (cur === sr.id ? '' : cur)), 1600);
                                  }).catch(() => {});
                                }}
                                className="p-0.5 text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-300 cursor-pointer shrink-0"
                              >
                                {copiedRepoId === sr.id ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                              </button>
                            </div>
                          </div>
                          <button
                            type="button"
                            aria-label={t.common.delete}
                            onClick={async () => {
                              const ok = confirm(
                                zh
                                  ? `移除源码仓库「${sr.name}」？移除登记不影响现有项目。`
                                  : `Remove source repository "${sr.name}"? Removing this entry does not affect existing projects.`
                              );
                              if (!ok) return;
                              try {
                                await api.deleteSourceRepository(sr.id);
                                await loadSourceRepos(sourceTeamFilter);
                              } catch (err: any) {
                                setSourceRepoErr(err?.message || (zh ? '移除失败' : 'Delete failed'));
                                setSourceRepoState('error');
                              }
                            }}
                            className="p-1 text-slate-400 hover:text-rose-500 cursor-pointer shrink-0"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                        <div className="flex flex-wrap gap-1.5 text-[10px] kb-mono">
                          <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">
                            {zh ? `默认分支: ${sr.branch || '未指定'}` : `branch: ${sr.branch || 'none'}`}
                          </span>
                          <span className="px-2 py-0.5 rounded bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                            HTTPS
                          </span>
                        </div>
                      </div>
                    </SpotlightCard>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-4">
          {registries.length > 0 && (
            <div className="kb-card p-3.5 text-xs text-slate-600 dark:text-zinc-300 flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex items-center gap-2.5 min-w-0">
                <Container className="w-4 h-4 text-indigo-500 shrink-0" />
                <span>{t.clusters.regDesc}</span>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('spaces')}
                className="kb-text-link text-xs shrink-0"
              >
                {zh ? '前往项目空间绑定 →' : 'Bind in Project Spaces →'}
              </button>
            </div>
          )}

          {registries.length === 0 ? (
            <div className="kb-card p-10 text-center space-y-3.5">
              <div className="w-12 h-12 rounded-2xl bg-indigo-50 dark:bg-indigo-500/15 text-indigo-600 dark:text-indigo-400 flex items-center justify-center mx-auto">
                <Container className="w-6 h-6" />
              </div>
              <div className="text-base font-semibold text-slate-900 dark:text-white">
                {zh ? '尚未接入镜像仓库' : 'No container registries connected'}
              </div>
              <p className="text-xs text-slate-500 dark:text-zinc-400 max-w-lg mx-auto leading-relaxed">
                {t.clusters.regDesc}
              </p>
              <div className="flex flex-wrap items-center justify-center gap-1.5 text-[11px] text-slate-500 dark:text-zinc-400">
                {['Harbor', zh ? '阿里云 ACR' : 'Aliyun ACR', 'Docker Hub / GHCR', zh ? '集群内置 Zot' : 'Built-in Zot'].map((tag) => (
                  <span key={tag} className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-white/[0.06] border border-slate-200/70 dark:border-white/10">
                    {tag}
                  </span>
                ))}
              </div>
              <div className="flex flex-wrap justify-center gap-2 pt-1">
                <button onClick={() => setShowAddRegistry(true)} className="kb-btn-primary">
                  <Plus className="w-4 h-4" />
                  {t.clusters.addRegistry}
                </button>
                {activeCluster && (
                  <button
                    type="button"
                    onClick={() => onNavigate('clusters/components?cluster=' + encodeURIComponent(activeCluster.id))}
                    className="kb-btn-secondary"
                  >
                    {zh ? '内置试用（Zot）' : 'Built-in trial (Zot)'}
                  </button>
                )}
              </div>
              {(() => {
                const zotNotice = getLocalRegistryNotice(activeCluster?.arch, zh);
                return (
                  <div className="max-w-lg mx-auto rounded-xl border border-slate-200/80 dark:border-white/10 bg-slate-50/80 dark:bg-zinc-950/60 p-3 text-left text-[11px] leading-relaxed text-slate-600 dark:text-zinc-300 space-y-1">
                    <p>{zotNotice.summary}</p>
                    <p>{zotNotice.constraints}</p>
                    <p className={zotNotice.installBlocked ? 'font-medium text-rose-700 dark:text-rose-300' : 'text-slate-500 dark:text-zinc-400'}>
                      {zotNotice.archNote}
                    </p>
                  </div>
                );
              })()}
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
                              {zh ? '默认仓库' : 'DEFAULT'}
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
                            try {
                              await api.deleteRegistry(r.id);
                              onRefreshGlobal();
                            } catch (err: any) {
                              setErrMsg(err?.message || (zh ? '删除仓库失败' : 'Delete registry failed'));
                            }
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
                          {zh ? 'HTTP 未加密' : 'INSECURE-HTTP'}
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
        </div>
      )}

      {/* Add Source Repository Preset Modal */}
      {showAddSourceRepo && (
        <div className="fixed inset-0 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form onSubmit={handleAddSourceRepo} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-lg p-5 space-y-3.5 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">
                {zh ? '登记团队源码仓库' : 'Register Team Source Repository'}
              </h3>
              <button aria-label={t.common.close} type="button" onClick={() => setShowAddSourceRepo(false)} className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-[11px] text-slate-500 dark:text-zinc-400">
              {zh
                ? '登记后团队可直接选用。仅保存无凭据 HTTPS 链接与默认分支，不托管代码、不授予权限；移除登记不影响现有项目。'
                : 'Teams can pick registered repositories directly. Stores credential-free HTTPS URLs and default branches only; removing an entry does not affect existing projects.'}
            </p>
            {sourceFormErr && (
              <div role="alert" className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/30 rounded-xl p-2.5">
                {sourceFormErr}
              </div>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="kb-label">{zh ? '仓库名称' : 'Repository Name'}</label>
                <input
                  required
                  value={sourceForm.name}
                  onChange={(e) => setSourceForm({ ...sourceForm, name: e.target.value })}
                  className="kb-input"
                  placeholder={zh ? '例如：订单服务后端' : 'e.g. orders-api'}
                />
              </div>
              <div>
                <label className="kb-label">{zh ? '所属团队' : 'Team'}</label>
                <select
                  required
                  value={sourceForm.teamId}
                  onChange={(e) => setSourceForm({ ...sourceForm, teamId: e.target.value })}
                  className="kb-input"
                >
                  <option value="">{zh ? '选择团队' : 'Select team'}</option>
                  {teams.map((tm) => (
                    <option key={tm.id} value={tm.id}>
                      {teamNames?.[tm.id] || tm.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="sm:col-span-2">
                <label className="kb-label">{zh ? 'HTTPS Git 地址（勿含凭据）' : 'HTTPS Git URL (no credentials)'}</label>
                <input
                  required
                  value={sourceForm.url}
                  onChange={(e) => setSourceForm({ ...sourceForm, url: e.target.value })}
                  className="kb-input kb-mono"
                  placeholder="https://github.com/org/repo.git"
                />
              </div>
              <div>
                <label className="kb-label">{zh ? '默认分支（选填）' : 'Default Branch (optional)'}</label>
                <input
                  value={sourceForm.branch}
                  onChange={(e) => setSourceForm({ ...sourceForm, branch: e.target.value })}
                  className="kb-input kb-mono"
                  placeholder="main"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowAddSourceRepo(false)} className="kb-btn-secondary">{t.common.cancel}</button>
              <button type="submit" disabled={savingSource} className="kb-btn-primary">{t.common.create}</button>
            </div>
          </form>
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
                <label className="kb-label">{zh ? '仓库名称' : 'Name'}</label>
                <input required value={regForm.name} onChange={(e) => setRegForm({ ...regForm, name: e.target.value })} className="kb-input" placeholder={zh ? '例如：阿里云私有仓' : 'e.g. Corp ACR'} />
              </div>
              <div>
                <label className="kb-label">{zh ? '仓库类型' : 'Provider'}</label>
                <select value={regForm.provider} onChange={(e) => setRegForm({ ...regForm, provider: e.target.value })} className="kb-input">
                  <option value="acr">{zh ? '阿里云镜像服务 (ACR)' : 'Aliyun ACR'}</option>
                  <option value="harbor">{zh ? '私有 Harbor 仓库' : 'Harbor'}</option>
                  <option value="dockerhub">Docker Hub</option>
                  <option value="ghcr">GitHub GHCR</option>
                  <option value="local">{zh ? '集群内置私有仓库 (Zot / Local)' : 'Cluster-local Registry'}</option>
                </select>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="kb-label">{zh ? '仓库地址' : 'Registry URL'}</label>
                <input required value={regForm.url} onChange={(e) => setRegForm({ ...regForm, url: e.target.value })} className="kb-input kb-mono" placeholder="registry.cn-hangzhou.aliyuncs.com" />
              </div>
              <div>
                <label className="kb-label">{zh ? '命名空间 / 项目前缀（选填）' : 'Namespace Prefix (optional)'}</label>
                <input value={regForm.namespacePrefix} onChange={(e) => setRegForm({ ...regForm, namespacePrefix: e.target.value })} className="kb-input kb-mono" placeholder="my-org" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="kb-label">{zh ? '登录用户名（私有仓填写）' : 'Username (optional)'}</label>
                <input value={regForm.username} onChange={(e) => setRegForm({ ...regForm, username: e.target.value })} className="kb-input" />
              </div>
              <div>
                <label className="kb-label">{zh ? '登录密码或访问令牌（选填）' : 'Password / Token (optional)'}</label>
                <input type="password" value={regForm.password} onChange={(e) => setRegForm({ ...regForm, password: e.target.value })} className="kb-input" />
              </div>
            </div>
            <div className="flex flex-wrap gap-4 text-xs text-slate-700 dark:text-zinc-300">
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={regForm.isDefault} onChange={(e) => setRegForm({ ...regForm, isDefault: e.target.checked })} />
                {zh ? '设为新建空间默认预选（可手动改选或跳过）' : 'Preselect for new spaces (can override or skip)'}
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={regForm.insecure} onChange={(e) => setRegForm({ ...regForm, insecure: e.target.checked })} />
                {zh ? '允许 HTTP 非加密访问（内网自建仓库常用）' : 'Allow insecure HTTP'}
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
