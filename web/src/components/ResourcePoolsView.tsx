import { UsageByMember } from './UsageByMember';
import React, { useEffect, useState } from 'react';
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
import { ResourceGovernance } from './ResourceGovernance';
import { SpotlightCard } from './ui/Primitives';

type PoolTab = 'usage' | 'storage' | 'routes' | 'registries';

interface Props {
  selectedClusterId: string;
  clusters: Cluster[];
  registries: RegistryConfig[];
  initialTab?: PoolTab;
  initialSpaceId?: string;
  initialResource?: string;
  teamNames?: Record<string, string>;
  ownerNames?: Record<string, string>;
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
  initialSpaceId = '',
  initialResource = '',
  teamNames,
  ownerNames,
  onNavigate,
  onRefreshGlobal,
}) => {
  const { t, lang } = useI18n();
  const zh = lang === 'zh';
  const [tab, setTab] = useState<PoolTab>(initialTab);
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

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight">{t.approvals.poolsTitle}</h1>
          <p className="text-sm text-slate-500 dark:text-zinc-400 mt-0.5">{t.approvals.poolsSubtitle}</p>
        </div>
        <div className="flex items-center gap-2">
          {tab === 'registries' && registries.length > 0 ? (
            <button onClick={() => { setErrMsg(''); setShowAddRegistry(true); }} className="kb-btn-primary">
              <Plus className="w-4 h-4" />
              {t.clusters.addRegistry}
            </button>
          ) : showLedger && (
            <button onClick={() => setReload(n => n + 1)} disabled={loading || !poolClusterId} className="kb-btn-secondary">
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
              {t.common.refresh}
            </button>
          )}
        </div>
      </div>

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

        {tab === 'storage' && (
          <label className="inline-flex items-center gap-2 text-xs text-slate-600 dark:text-zinc-300 cursor-pointer select-none">
            <input type="checkbox" checked={managedOnly} onChange={(e) => setManagedOnly(e.target.checked)} />
            {t.approvals.managedOnly}
          </label>
        )}
      </div>

      {tab === 'usage' && (
        <><ResourceGovernance clusterId={selectedClusterId} teamNames={teamNames} ownerNames={ownerNames} /><UsageByMember clusterId={selectedClusterId}/></>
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
      {current && !current.failed && (
        <div className="flex flex-wrap items-end gap-3">
          <label className="min-w-0 w-full sm:w-56">
            <span className="kb-label">{t.common.space}</span>
            <select className="kb-input" value={spaceId} onChange={e => { setSpaceId(e.target.value); setResource(''); }}>
              <option value="">{t.common.all}</option>
              {spaceId && !spaces.has(spaceId) && <option value={spaceId}>{spaceId}</option>}
              {[...spaces].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>
          <label className="min-w-0 w-full sm:w-64">
            <span className="kb-label">
              {tab === 'storage' ? (zh ? '存储卷声明名称' : 'Claim name') : (zh ? '路由名称' : 'Route name')}
            </span>
            <select className="kb-input" value={resource} onChange={e => setResource(e.target.value)}>
              <option value="">{t.common.all}</option>
              {resource && !names.has(resource) && <option value={resource}>{resource}</option>}
              {[...names].sort().map(name => <option key={name} value={name}>{name}</option>)}
            </select>
          </label>
          <button type="button" onClick={clearFilters} disabled={!filtered} className="kb-btn-secondary">
            {zh ? '清空筛选' : 'Clear filters'}
          </button>
        </div>
      )}

      {/* PVC ledger and unallocated static volumes */}
      {current?.tab === 'storage' && !current.failed && (
        <div className="space-y-4">
          <div className="kb-card p-4">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2 mb-3">
              <HardDrive className="w-4 h-4 text-indigo-500" />
              {t.approvals.storageAllocated} · {activeCluster?.name || poolClusterId} ({visibleStorage.length})
            </h2>
            <p className="mb-3 text-sm text-slate-600 dark:text-zinc-300">
              {zh ? '这里列出各空间已申请的存储卷（PVC）。「已绑定」表示存储卷已分配就绪，实际写入占用需在应用或监控内查看。' : 'Capacity is requested by the PVC. Binding allocates a volume and does not measure bytes written.'}
            </p>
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

          <div className="kb-card p-4">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2 mb-3">
              <Globe className="w-4 h-4 text-cyan-500" />
              {t.approvals.tabRoutes} · {activeCluster?.name || poolClusterId} ({routeItems.length})
            </h2>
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

      {/* Container registries */}
      {tab === 'registries' && (
        <div className="space-y-4">
          <div className="kb-card p-4 text-xs text-slate-600 dark:text-zinc-300 flex items-center gap-2.5">
            <Container className="w-4 h-4 text-indigo-500 shrink-0" />
            <span>{t.clusters.regDesc}</span>
          </div>

          {registries.length === 0 ? (
            <div className="kb-card p-10 text-center space-y-3">
              <Container className="w-8 h-8 text-slate-300 dark:text-zinc-700 mx-auto" />
              <div className="text-sm font-medium text-slate-700 dark:text-zinc-200">
                {zh ? '尚未接入镜像仓库' : 'No container registries connected'}
              </div>
              <p className="text-xs text-slate-500 dark:text-zinc-400 max-w-md mx-auto">
                {zh
                  ? '如果你已有阿里云 ACR、Harbor 或 Docker Hub，可以直接接入；如果还没有私有镜像仓，也可以去「集群管理 → 集群组件」一键部署集群内置 Zot 私有仓库。'
                  : 'Connect an existing registry (ACR, Harbor, Docker Hub) or install the built-in Zot registry under Cluster Components.'}
              </p>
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
                    {zh ? '一键部署集群内置仓库（Zot）' : 'Install built-in Zot registry'}
                  </button>
                )}
              </div>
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
                {zh ? '设为新空间的默认镜像仓库' : 'Set as default registry'}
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
