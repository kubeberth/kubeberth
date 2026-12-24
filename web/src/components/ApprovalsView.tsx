import React, { useEffect, useRef, useState } from 'react';
import {
  Bell,
  CheckCircle2,
  Clock,
  RefreshCw,
  Send,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import {
  api,
  AuditEvent,
  Cluster,
  Plugin,
  ResourceRequest,
  Space,
  StaticPVInfo,
} from '../api';
import { useI18n } from '../i18n';
import { ProductionReview, changeLabel, isProduction } from './ProductionReview';
import { formatTime } from '../utils';
import { formatMemberLabel } from '../memberDisplay';

interface Props {
  spaces: Space[];
  canExecute: boolean;
  currentUsername?: string;
  memberNames?: Record<string, string>;
  initialHistory?: boolean;
  initialQuery?: string;
  selectedClusterId: string;
  clusters: Cluster[];
  plugins: Plugin[];
  onRefreshGlobal: () => void;
}

export const ApprovalsView: React.FC<Props> = ({
  selectedClusterId,
  spaces, canExecute, currentUsername, memberNames, initialHistory, initialQuery,
  clusters,
  plugins,
  onRefreshGlobal,
}) => {
  const { t, lang } = useI18n();
  const [tab, setTab] = useState<'pending' | 'history' | 'notifiers'>(initialHistory?'history':'pending');
  const [pendingScope, setPendingScope] = useState<'all' | 'actionable' | 'mine'>('all');
  const zh = lang === 'zh';
  const [query, setQuery] = useState(initialQuery || '');
  const [review, setReview] = useState<ResourceRequest>();
  const [notice, setNotice] = useState('');
  const [loadError, setLoadError] = useState(false);
  const reviewSpace = spaces.find(sp => sp.id === review?.spaceId);
  const [requests, setRequests] = useState<ResourceRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [auditTarget, setAuditTarget] = useState<ResourceRequest | null>(null);
  const [auditEvents, setAuditEvents] = useState<AuditEvent[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditError, setAuditError] = useState('');
  const auditDialog = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!auditTarget) return;
    const trigger = document.activeElement as HTMLElement | null;
    auditDialog.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setAuditTarget(null);
      if (event.key === 'Tab') {
        // This read-only dialog has one action: close. Keep keyboard focus inside it.
        event.preventDefault();
        auditDialog.current?.querySelector<HTMLButtonElement>('button')?.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      trigger?.focus();
    };
  }, [auditTarget]);

  useEffect(() => {
    setAuditTarget(null);
  }, [selectedClusterId]);

  useEffect(() => {
    if (!auditTarget?.spaceId) return;
    let active = true;
    setAuditLoading(true);
    setAuditEvents([]);
    setAuditError('');
    api.listAudit({ clusterId: auditTarget.clusterId, spaceId: auditTarget.spaceId, limit: 200 })
      .then(res => { if (active) setAuditEvents((res.items || []).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id)); })
      .catch(() => { if (active) setAuditError(lang === 'zh' ? '审计记录加载失败，请重试。' : 'Could not load audit records. Please retry.'); })
      .finally(() => { if (active) setAuditLoading(false); });
    return () => { active = false; };
  }, [auditTarget, lang]);

  const [approveTarget, setApproveTarget] = useState<ResourceRequest | null>(null);
  const [approveForm, setApproveForm] = useState({
    storageClass: '',
    staticPvName: '',
    host: '',
    port: '',
  });
  const [approveSCs, setApproveSCs] = useState<string[]>([]);
  const [approvePVs, setApprovePVs] = useState<StaticPVInfo[]>([]);

  const [rejectTarget, setRejectTarget] = useState<ResourceRequest | null>(null);
  const [rejectReason, setRejectReason] = useState('');

  // Quick Notifier Webhook setup modal
  const [showNotifierModal, setShowNotifierModal] = useState(false);
  const [notifierForm, setNotifierForm] = useState({
    channel: 'feishu',
    displayName: '飞书审批通知机器人',
    endpoint: '',
    secretToken: '',
  });
  const [testingId, setTestingId] = useState('');
  const [testResult, setTestResult] = useState<{ id: string; ok: boolean; msg: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [errMsg, setErrMsg] = useState('');

  const notifiers = plugins.filter((p) => p.type === 'approval-notifier');

  const requestLoad=useRef(0);
  const loadRequests = async () => {
    const current=++requestLoad.current;
    setLoading(true);
    try {
      const res = await api.listRequests({
        clusterId: selectedClusterId || undefined,
        status: tab === 'pending' ? 'pending' : undefined,
        withHealth: tab === 'pending',
      });
      if(current!==requestLoad.current) return;
      setRequests(res.items || []);
      setLoadError(false);
    } catch {
      if(current===requestLoad.current){setRequests([]);setLoadError(true);}
    } finally {
      if(current===requestLoad.current)setLoading(false);
    }
  };

  useEffect(() => {
    if (tab !== 'notifiers') loadRequests();
    return ()=>{requestLoad.current++};
  }, [selectedClusterId, tab]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (showNotifierModal) setShowNotifierModal(false);
      else if (approveTarget) setApproveTarget(null);
      else if (rejectTarget) setRejectTarget(null);
      else if (auditTarget) setAuditTarget(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showNotifierModal, approveTarget, rejectTarget, auditTarget]);

  const openApprove = async (rq: ResourceRequest) => {
    setApproveTarget(rq);
    setErrMsg('');
    const cl = clusters.find((c) => c.id === rq.clusterId);
    const defaultHost = rq.subdomain
      ? rq.subdomain.includes('.')
        ? rq.subdomain
        : cl?.poolConfig?.baseDomain
          ? `${rq.subdomain}.${cl.poolConfig.baseDomain}`
          : ''
      : '';
    setApproveForm({
      storageClass: cl?.defaultStorageClass || '',
      staticPvName: '',
      host: defaultHost,
      port: '',
    });
    if (rq.type === 'storage') {
      try {
        const sp = await api.clusterStoragePool(rq.clusterId);
        setApproveSCs(sp.storageClasses || []);
        setApprovePVs(sp.availableStaticPVs || []);
      } catch {
        setApproveSCs([]);
        setApprovePVs([]);
      }
    }
  };

  const handleConfirmApprove = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!approveTarget) return;
    setSubmitting(true);
    setErrMsg('');
    try {
      const body: Record<string, any> = {};
      if (approveTarget.type === 'storage') {
        if (approveForm.staticPvName) body.staticPvName = approveForm.staticPvName;
        else if (approveForm.storageClass) body.storageClass = approveForm.storageClass;
      } else if (approveTarget.type === 'route') {
        if (approveTarget.protocol === 'tcp') {
          if (approveForm.port) body.nodePort = Number(approveForm.port);
        } else if (approveForm.host) {
          body.host = approveForm.host;
        }
      } else if (approveTarget.type === 'nodeport' && approveForm.port) {
        body.nodePort = Number(approveForm.port);
      }
      await api.approveRequest(approveTarget.id, body);
      setApproveTarget(null);
      await loadRequests();
      onRefreshGlobal();
    } catch (err: any) {
      setErrMsg(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmReject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rejectTarget) return;
    setSubmitting(true);
    try {
      await api.rejectRequest(rejectTarget.id, rejectReason);
      setRejectTarget(null);
      setRejectReason('');
      await loadRequests();
      onRefreshGlobal();
    } catch (err: any) {
      alert(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveNotifier = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setErrMsg('');
    try {
      await api.createPlugin({
        name: `notifier-${notifierForm.channel}-${Date.now().toString().slice(-4)}`,
        displayName: notifierForm.displayName,
        type: 'approval-notifier',
        displayTier: 'infrastructure',
        description: `${notifierForm.channel.toUpperCase()} approval webhook`,
        endpoint: notifierForm.endpoint,
        secretToken: notifierForm.secretToken.trim() || undefined,
        config: { channel: notifierForm.channel },
        enabled: true,
      });
      setShowNotifierModal(false);
      setNotifierForm({ channel: 'feishu', displayName: '飞书审批通知机器人', endpoint: '', secretToken: '' });
      onRefreshGlobal();
    } catch (err: any) {
      setErrMsg(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleTestNotifier = async (id: string) => {
    setTestingId(id);
    setTestResult(null);
    try {
      const res = await api.testPlugin(id);
      setTestResult({
        id,
        ok: Boolean(res.ok),
        msg: res.ok
          ? `${t.approvals.testOk} (HTTP ${res.statusCode})`
          : `${t.approvals.testFail}: HTTP ${res.statusCode || 0} ${res.error || res.response || ''}`,
      });
    } catch (err: any) {
      setTestResult({ id, ok: false, msg: `${t.approvals.testFail}: ${err.message}` });
    } finally {
      setTestingId('');
    }
  };

  const typeLabel = (r: ResourceRequest) => {
    if (r.type === 'storage') return t.approvals.typeStorage;
    if (r.type === 'route') return r.protocol === 'tcp' ? t.approvals.typeRouteTcp : t.approvals.typeRouteHttp;
    if (r.type === 'nodeport') return t.approvals.typeNodePort;
    if (r.type === 'release_prod') return zh ? '生产发布' : 'Production release';
    if (r.type === 'production_change' && r.change) return changeLabel(r.change.action, zh);
    return t.approvals.typeQuota;
  };

  const tierBadge = (r: ResourceRequest) => {
    if (r.riskTier === 'green') {
      return (
        <span className="px-2 py-0.5 text-[10px] font-semibold rounded-full bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-200/80 dark:border-emerald-400/25 whitespace-nowrap">
          {t.approvals.tierGreen}
        </span>
      );
    }
    if (r.riskTier === 'yellow') {
      return (
        <span className="px-2 py-0.5 text-[10px] font-semibold rounded-full bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-200/80 dark:border-amber-400/25 whitespace-nowrap">
          {t.approvals.tierYellow} {r.leaseHours ? `(${r.leaseHours}${zh?' 小时':'h'})` : ''}
        </span>
      );
    }
    return (
      <span className="px-2 py-0.5 text-[10px] font-semibold rounded-full bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-200/80 dark:border-rose-400/25 whitespace-nowrap">
        {t.approvals.tierRed}
      </span>
    );
  };

  const healthBadge = (h?: string) => {
    if (h === 'healthy')
      return <span className="px-2 py-0.5 text-[10px] rounded-full bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">{t.approvals.svcHealthy}</span>;
    if (h === 'unhealthy')
      return <span className="px-2 py-0.5 text-[10px] rounded-full bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300">{t.approvals.svcUnhealthy}</span>;
    if (h === 'missing')
      return <span className="px-2 py-0.5 text-[10px] rounded-full bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300">{t.approvals.svcMissing}</span>;
    return null;
  };

  const canActOn = (r: ResourceRequest) =>
    r.status === 'pending' &&
    (canExecute || (r.type !== 'release_prod' && r.type !== 'production_change' && !spaces.some((sp) => sp.id === r.spaceId && isProduction(sp))));
  const isSubmittedByMe = (r: ResourceRequest) =>
    Boolean(currentUsername && r.username === currentUsername);
  const pendingActionableCount = requests.filter(canActOn).length;
  const pendingMineCount = requests.filter((r) => r.status === 'pending' && isSubmittedByMe(r)).length;
  const scopedCluster = selectedClusterId
    ? clusters.find((c) => c.id === selectedClusterId)
    : clusters.length === 1
      ? clusters[0]
      : undefined;
  const scopedPol = scopedCluster?.poolConfig?.approvalPolicy;
  const scopedNonDevManual = Boolean(scopedPol?.requireManualForNonDev && scopedCluster?.env?.toLowerCase() !== 'dev');
  const scopedHasAutoStorage = Boolean(!scopedNonDevManual && (scopedPol?.autoApproveStorageMaxGi ?? 0) > 0);
  const scopedHasAutoRoute = Boolean(!scopedNonDevManual && scopedPol?.autoApproveDevHttpRoute);

  const searchFiltered = requests.filter(r => !query.trim() || [r.id,r.username,r.username && memberNames?.[r.username],r.spaceName,r.namespace,r.volumeName,r.resourceName,r.trackName,r.releaseVersion,r.reason,r.serviceName,r.status,typeLabel(r)].some(v=>v?.toLowerCase().includes(query.trim().toLowerCase())));
  const matched = tab === 'pending'
    ? searchFiltered.filter((r) => {
        if (pendingScope === 'actionable') return canActOn(r);
        if (pendingScope === 'mine') return isSubmittedByMe(r);
        return true;
      })
    : searchFiltered;
  const tabs = [
    { id: 'pending', label: t.approvals.tabPending },
    { id: 'history', label: t.approvals.tabHistory },
    { id: 'notifiers', label: `${t.approvals.tabNotifiers} (${notifiers.length})` },
  ] as const;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight">{t.approvals.title}</h1>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">{t.approvals.subtitle}</p>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={() => { loadRequests(); onRefreshGlobal(); }} className="kb-btn-secondary">
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            {t.common.refresh}
          </button>
        </div>
      </div>

      {notice && <p role="status" className="text-sm text-indigo-700 dark:text-indigo-300">{notice}</p>}
      {review?.change && reviewSpace && <ProductionReview space={reviewSpace} request={review}
        change={review.change} canExecute={canExecute} onClose={()=>setReview(undefined)}
        onDone={()=>{setReview(undefined);setNotice(zh?'变更已下发，请到生产应用检查结果。':'Change applied. Verify the result in Production.');loadRequests();onRefreshGlobal();}}/>}
      {review && !reviewSpace && <p role="alert">{zh?'找不到申请对应的生产空间，请刷新。':'Production space not found. Refresh the list.'}</p>}
      <div className="kb-section-tabs">
        {tabs.map((tb) => {
          const active = tab === tb.id;
          return (
            <button
              key={tb.id}
              onClick={() => setTab(tb.id)}
              aria-pressed={active}
              >
              {tb.label}
            </button>
          );
        })}
      </div>

      {/* Tab 1 & 2: Pending Queue & All History */}
      {(tab === 'pending' || tab === 'history') && (
        <div className="space-y-3">
          {tab === 'pending' && (
            <div className="kb-card p-3.5 space-y-2 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex flex-wrap items-center gap-2 text-slate-600 dark:text-zinc-300">
                  <span className="font-semibold text-slate-800 dark:text-white">
                    {zh
                      ? scopedCluster ? `当前策略（${scopedCluster.name}）：` : '审批与放行规则：'
                      : scopedCluster ? `Active policy (${scopedCluster.name}):` : 'Approval policy:'}
                  </span>
                  {!scopedCluster ? (
                    <span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-300 font-medium">
                      {zh ? '全部集群视图：自动放行阈值与人工审批范围以各目标集群配置为准' : 'All clusters view: thresholds and manual review follow each target cluster policy'}
                    </span>
                  ) : scopedNonDevManual ? (
                    <span className="px-2 py-0.5 rounded-full bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 font-medium">
                      {zh ? '非开发集群 · 所有存储卷、公网入口、生产发布与变更均需人工审批' : 'Non-dev cluster · manual review required for all storage, routes, and releases'}
                    </span>
                  ) : (
                    <>
                      {scopedHasAutoStorage && (
                        <span className="px-2 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-medium">
                          {zh ? `绿灯 · ≤ ${scopedPol?.autoApproveStorageMaxGi} GiB 存储卷自动放行` : `Green · auto-approve storage ≤ ${scopedPol?.autoApproveStorageMaxGi} GiB`}
                        </span>
                      )}
                      {scopedHasAutoRoute && (
                        <span className="px-2 py-0.5 rounded-full bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium">
                          {zh ? `黄灯 · 开发 HTTP 预览路由限时放行（${scopedPol?.defaultLeaseHours || 24}h）` : `Yellow · dev HTTP preview routes (${scopedPol?.defaultLeaseHours || 24}h TTL)`}
                        </span>
                      )}
                      {!scopedHasAutoStorage && !scopedHasAutoRoute ? (
                        <span className="px-2 py-0.5 rounded-full bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 font-medium">
                          {zh ? '已关闭自动放行 · 所有存储卷、公网入口与生产变更均需人工审批' : 'Auto-approval disabled · manual review required for all requests'}
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 rounded-full bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 font-medium">
                          {zh ? '红灯 · 超额存储 / 生产发布 / 生产变更需人工审批' : 'Red · manual review for large storage, releases & prod changes'}
                        </span>
                      )}
                    </>
                  )}
                </div>
                {canExecute && (
                  <a href="#/clusters" className="kb-text-link">
                    {zh ? '调整集群策略 →' : 'Configure cluster policy →'}
                  </a>
                )}
              </div>
              <p className="text-[11px] text-slate-500 dark:text-zinc-400">
                {zh
                  ? '说明：被护栏代理拦截的操作会返回 403 与申请路径，不会自动生成审批单；需由工具或成员主动提交正式申请。'
                  : 'Note: requests blocked by the guardrail proxy return 403 with guidance and do not auto-create tickets. Submit a request explicitly.'}
              </p>
            </div>
          )}
          {tab === 'pending' && requests.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              {([
                { id: 'all', label: zh ? `全部待审批 (${requests.length})` : `All pending (${requests.length})` },
                { id: 'actionable', label: zh ? `待我处理 (${pendingActionableCount})` : `Actionable by me (${pendingActionableCount})` },
                { id: 'mine', label: zh ? `我提交的 (${pendingMineCount})` : `Submitted by me (${pendingMineCount})` },
              ] as const).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setPendingScope(item.id)}
                  className={`px-3 py-1 rounded-full border font-medium transition-colors cursor-pointer ${
                    pendingScope === item.id
                      ? 'bg-indigo-600 text-white border-indigo-600'
                      : 'bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 border-slate-200 dark:border-white/10 hover:border-indigo-300'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
          )}
          {(requests.length>0 || query) && <div className="flex flex-wrap gap-2 items-center">
            <input aria-label={zh?'查找申请':'Find requests'} type="search" className="kb-input max-w-md" value={query} onChange={e=>setQuery(e.target.value)} placeholder={zh?'按申请编号、应用、申请人或空间查找':'Request ID, application, applicant or space'}/>
            {query && <button className="kb-btn-secondary" onClick={()=>setQuery('')}>{zh?'清空筛选':'Clear'}</button>}
          </div>}
          {loadError && <p role="alert">{zh?'加载失败，请刷新。':'Unable to load requests.'}</p>}
          {loading ? <p>{t.common.loading}</p> : loadError ? null : matched.length === 0 ? (
            <div className="kb-card kb-inbox-empty">
              {query ? <XCircle size={26}/> : <CheckCircle2 size={28}/>}
              <h2>{query ? (zh?'没有匹配的申请':'No matching requests') : tab === 'pending' ? t.approvals.noPending : t.common.empty}</h2>
              <p>{query ? (zh?'试试申请人、资源名或完整申请编号。':'Try an applicant name, resource or request ID.') :
                tab==='pending' ? (zh?'需要人工处理的资源申请、生产发布和运维变更会出现在这里。':'Requests for resources, releases and production changes that require review appear here.')
                : (zh?'这里会记录申请、审批和执行结果。':'Request, approval and execution history will appear here.')}</p>
              {tab==='pending' && (
                requests.length > 0
                  ? <button className="kb-btn-secondary" onClick={()=>{setQuery('');setTab('history')}}>{zh?'查看全部申请':'View all requests'}</button>
                  : canExecute ? <a href="#/clusters" className="kb-btn-secondary">{zh?'查看集群审批策略':'Review cluster policy'}</a> : null
              )}
            </div>
          ) : (
            <div className="kb-card kb-request-list">
            {matched.map((r) => (
              <div key={r.id} className="kb-request-row">
                <div className="kb-request-summary min-w-0 flex-1" data-history={tab==='history'}>
                  <div className="kb-request-title flex flex-wrap items-center gap-2">
                    <span className="px-2 py-0.5 text-[11px] font-semibold rounded-md bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300">
                      {typeLabel(r)}
                    </span>
                    {r.status==='pending' ? tierBadge(r) : <span className="kb-request-source">{r.autoApproved?(zh?'自动审批':'Automatic'):r.reviewedBy?(zh?'人工审批':'Manual review'):null}</span>}
                    <span className="font-semibold text-sm text-slate-900 dark:text-white">
                      {r.type === 'storage' && `PVC ${r.volumeName} · ${r.size}`}
                      {r.type === 'route' && `${r.serviceName}:${r.servicePort} (${r.subdomain || r.protocol})`}
                      {r.type === 'release_prod' && `${r.trackName || (zh?'版本':'Release')} · ${r.releaseVersion || ''} → ${r.spaceName || r.namespace}`}
                      {r.change && (r.change.action==='restore' ? r.spaceName : r.change.kind+'/'+r.change.name+(r.change.action==='scale' ? ' → '+r.change.replicas : ''))}
                      {r.type === 'nodeport' && `${r.serviceName}:${r.servicePort}`}
                      {r.type === 'quota' && `CPU ${r.targetQuota?.cpuLimit || '-'} / ${zh?'内存':'Memory'} ${r.targetQuota?.memoryLimit || '-'}`}
                    </span>
                    {healthBadge(r.targetServiceHealth)}
                    {tab === 'history' && (
                      <span
                        className={`px-2 py-0.5 text-[11px] font-medium rounded-full ${
                          r.status === 'approved'
                            ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                            : r.status === 'rejected'
                            ? 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300'
                            : r.status === 'expired'
                            ? 'bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400'
                            : 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300'
                        }`}
                      >
                        {r.status === 'approved'
                          ? t.approvals.statusApproved
                          : r.status === 'rejected'
                          ? t.approvals.statusRejected
                          : r.status === 'expired'
                          ? t.approvals.statusExpired
                          : r.status === 'executing' ? (zh?'执行中':'Executing') : r.status === 'failed' ? (zh?'执行失败':'Execution failed') : t.approvals.statusPending}
                      </span>
                    )}
                  </div>
                  {r.reason && <div className="kb-request-reason">{r.reason}</div>}
                  <div className="kb-request-meta">
                    {tab!=='history' && <span>{r.id}</span>}
                    <span>{r.clusterName || r.clusterId} · {r.spaceName || r.namespace}</span>
                    <span>{formatMemberLabel(r.username, memberNames)}</span>
                    <span>{formatTime(r.createdAt)}</span>
                    {r.expiresAt && (
                      <span className="text-amber-600 dark:text-amber-400 inline-flex items-center gap-1">
                        <Clock className="w-3 h-3" /> {zh?'到期':'Expires'} {formatTime(r.expiresAt)}
                      </span>
                    )}
                    {tab !== 'history' && r.accessUrl && <span className="text-indigo-600 dark:text-cyan-400">{r.accessUrl}</span>}
                    {tab !== 'history' && r.claimName && <span className="text-emerald-600 dark:text-emerald-400">PVC: {r.claimName}</span>}
                    {tab !== 'history' && r.rejectReason && <span className="text-rose-600 dark:text-rose-400">{r.rejectReason}</span>}
                  </div>
                  <div className="kb-request-links">
                  {(r.type==='release_prod'||r.type==='production_change') && <a className="text-sm text-indigo-700 dark:text-indigo-300 hover:underline" href={'#/production/'+r.spaceId}>{zh?'查看生产应用':'View production application'}</a>}
                  {r.status==='approved' && ['storage','route','nodeport'].includes(r.type) && canExecute &&
                    <a className="text-sm inline-block text-indigo-700 dark:text-indigo-300 hover:underline" href={'#/pools/'+(r.type==='storage'?'storage':'routes')+'?space='+encodeURIComponent(r.spaceId)+'&resource='+encodeURIComponent(r.claimName||r.resourceName||r.volumeName||'')}>
                      {zh?'核对资源状态':'Check resource status'}
                    </a>}
                  </div>
                  {r.executionReason && <p className="text-sm break-words">{zh?'执行说明':'Execution note'} · {r.executionReason}</p>}
                  {tab === 'history' && (
                    <details><summary className="cursor-pointer text-xs text-slate-600 dark:text-zinc-300">{zh?'查看处理过程':'View timeline'}</summary>
                    <p className="kb-request-meta">{zh?'申请编号':'Request ID'} · {r.id}　{zh?'命名空间':'Namespace'} · {r.namespace}</p>
                    <ol className="mt-3 border-l border-slate-200 dark:border-white/15 pl-3 space-y-2 text-xs text-slate-600 dark:text-zinc-300" aria-label={lang === 'zh' ? '申请时间线' : 'Request timeline'}>
                      <li>{formatTime(r.createdAt)} · {formatMemberLabel(r.username, memberNames)} · {lang === 'zh' ? '提交申请' : 'Requested'} · {r.id}</li>
                      {r.reviewedAt && <li>{formatTime(r.reviewedAt)} · {r.autoApproved ? (lang === 'zh' ? '系统自动审批' : 'Automatic approval') : formatMemberLabel(r.reviewedBy, memberNames)} · {r.status === 'rejected' ? (lang === 'zh' ? '拒绝' : 'Rejected') : (r.status === 'approved' || r.status === 'expired') ? (lang === 'zh' ? '批准' : 'Approved') : r.status}</li>}
                      {!r.reviewedAt && r.status !== 'pending' && <li>{lang === 'zh' ? '历史记录未提供审核时间' : 'Review time was not recorded'}</li>}
                      {r.status === 'expired' && <li>{r.expiresAt ? <>{formatTime(r.expiresAt)} · {lang === 'zh' ? '租约到期' : 'Lease expired'}</> : (lang === 'zh' ? '租约到期时间未记录' : 'Lease expiry time was not recorded')}</li>}
                      <li>{lang === 'zh' ? '已有结果' : 'Recorded result'}: {[r.claimName && `PVC: ${r.claimName}`, r.resourceName !== r.claimName && r.resourceName, r.allocatedHost, r.allocatedPort && `Port: ${r.allocatedPort}`, r.accessUrl, r.rejectReason].filter(Boolean).join(' · ') || (lang === 'zh' ? '未记录资源结果；审批状态不代表运行健康' : 'No resource result recorded; approval does not imply runtime health')}</li>
                      {r.spaceId && <li><button className="text-indigo-600 dark:text-indigo-400 underline cursor-pointer" onClick={() => setAuditTarget(r)}>{lang === 'zh' ? '查看同空间操作记录' : 'View operations in this space'}</button></li>}
                    </ol></details>
                  )}
                </div>

                {r.status === 'pending' && (
                  canActOn(r) ? (
                    <div className="kb-request-actions">
                      <button onClick={() => r.type==='production_change' ? setReview(r) : openApprove(r)} className="kb-btn-primary py-1.5 px-3 text-xs">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        {r.type==='production_change' ? (zh?'预览并审批':'Preview and review') : r.type==='release_prod' ? (zh?'审核发布':'Review release') : t.approvals.approveBtn}
                      </button>
                      <button
                        onClick={() => {
                          setRejectTarget(r);
                          setRejectReason('');
                        }}
                        className="kb-btn-danger py-1.5 px-3 text-xs"
                      >
                        <XCircle className="w-3.5 h-3.5" />
                        {t.approvals.rejectBtn}
                      </button>
                    </div>
                  ) : (
                    <div className="text-[11px] font-medium px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 whitespace-nowrap self-center">
                      {zh ? '当前处理角色：管理员 / 运维' : 'Awaiting Admin / Ops review'}
                    </div>
                  )
                )}
              </div>
            ))}
            </div>
          )}
        </div>
      )}

      {/* Tab 3: Notification Channels (Feishu / DingTalk / WeCom + 1-Click Test) */}
      {tab === 'notifiers' && (
        <div className="kb-card p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">{t.approvals.notifierTitle}</h2>
              <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">{t.approvals.notifierDesc}</p>
            </div>
            <button onClick={() => setShowNotifierModal(true)} className="kb-btn-primary py-1.5 px-3 text-xs">
              <Bell className="w-3.5 h-3.5" />
              {t.approvals.notifierBtn}
            </button>
          </div>

          {testResult && (
            <div
              className={`text-xs rounded-xl p-3 border ${
                testResult.ok
                  ? 'bg-emerald-50/80 dark:bg-emerald-500/10 border-emerald-200 dark:border-emerald-400/25 text-emerald-700 dark:text-emerald-300'
                  : 'bg-rose-50/80 dark:bg-rose-500/10 border-rose-200 dark:border-rose-400/25 text-rose-700 dark:text-rose-300'
              }`}
            >
              {testResult.msg}
            </div>
          )}

          {notifiers.length === 0 ? (
            <div className="text-xs text-slate-400 py-8 text-center border border-dashed border-slate-200 dark:border-white/10 rounded-xl">
              {t.common.empty}
            </div>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-white/5">
              {notifiers.map((n) => (
                <div key={n.id} className="py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-sm text-slate-900 dark:text-white">{n.displayName}</span>
                      <span className="px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 kb-mono uppercase text-[10px]">
                        {n.config?.channel || 'webhook'}
                      </span>
                    </div>
                    <div className="text-slate-500 dark:text-zinc-400 kb-mono mt-1 truncate max-w-xl">{n.endpoint}</div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      disabled={testingId === n.id}
                      onClick={() => handleTestNotifier(n.id)}
                      className="kb-btn-secondary py-1 px-2.5 text-xs"
                    >
                      <Send className={`w-3.5 h-3.5 text-cyan-500 ${testingId === n.id ? 'animate-pulse' : ''}`} />
                      {t.approvals.testWebhook}
                    </button>
                    <button
                      onClick={async () => {
                        try {
                          await api.updatePlugin(n.id, { enabled: !n.enabled });
                          onRefreshGlobal();
                        } catch (err: any) {
                          setTestResult({ id: n.id, ok: false, msg: err?.message || (zh ? '切换状态失败' : 'Toggle failed') });
                        }
                      }}
                      className={`px-2.5 py-1 rounded-lg font-medium cursor-pointer border ${
                        n.enabled
                          ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-400/25'
                          : 'bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400 border-slate-200 dark:border-white/10'
                      }`}
                    >
                      {n.enabled ? t.common.enabled : t.common.disabled}
                    </button>
                    <button
                      aria-label={t.common.delete}
                      onClick={async () => {
                        if (confirm(t.common.confirmDelete)) {
                          try {
                            await api.deletePlugin(n.id);
                            onRefreshGlobal();
                          } catch (err: any) {
                            setTestResult({ id: n.id, ok: false, msg: err?.message || (zh ? '删除失败' : 'Delete failed') });
                          }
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
      )}

      {auditTarget && (
        <div className="fixed inset-0 bg-slate-950/45 dark:bg-black/70 z-50 flex items-center justify-center p-4">
          <section ref={auditDialog} tabIndex={-1} role="dialog" aria-modal="true" aria-label={lang === 'zh' ? '同空间操作记录' : 'Space operations'} className="kb-card p-5 w-full max-w-3xl max-h-[85vh] overflow-y-auto space-y-3">
            <div className="flex justify-between gap-3"><h2 className="font-semibold">{lang === 'zh' ? '同空间操作记录' : 'Operations in this space'}</h2><button aria-label={t.common.close} onClick={() => setAuditTarget(null)}><X className="w-4 h-4" /></button></div>
            <p className="text-xs text-slate-500">{auditTarget.clusterName || auditTarget.clusterId} · {auditTarget.spaceName || auditTarget.spaceId} · ns/{auditTarget.namespace} · {auditTarget.id}</p>
            <p className="text-xs text-amber-600">{lang === 'zh' ? '按时间升序展示最近最多 200 条同空间审计记录。仅关联编号与本单一致的操作可确认为本次变更，其余仅供参考。' : 'Latest 200 space audit records in chronological order. Only matching request IDs show a direct association.'}</p>
            {auditLoading ? <p>{lang === 'zh' ? '加载中…' : 'Loading…'}</p> : auditError ? <p role="alert">{auditError}</p> : auditEvents.length === 0 ? <p className="text-xs">{t.common.empty}</p> : (
              <ol className="space-y-3 text-xs">
                {auditEvents.map(ev => {
                  const matched = !!auditTarget && ev.requestId === auditTarget.id;
                  return (
                  <li key={ev.id} className={`border-l-2 pl-3 space-y-1 ${matched ? 'border-emerald-500 bg-emerald-50/60 dark:bg-emerald-500/10 py-1.5 pr-2 rounded-r-lg' : 'border-slate-200 dark:border-white/15'}`}>
                    <div className="flex flex-wrap items-center gap-2">
                      <span>{formatTime(ev.createdAt)} · {formatMemberLabel(ev.username, memberNames)} · {ev.tokenName || ''}</span>
                      {ev.requestId && (
                        <span className={`px-1.5 py-0.5 rounded kb-mono text-[10px] ${matched ? 'bg-emerald-600 text-white' : 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300'}`}>
                          {ev.requestId}
                        </span>
                      )}
                    </div>
                    <div>
                      {ev.verb} · {ev.resource}{ev.name ? `/${ev.name}` : ''} ·
                      {ev.denied ? (lang === 'zh' ? '已拦截' : 'Blocked')
                        : ev.statusCode >= 400 ? (lang === 'zh' ? '失败' : 'Failed')
                        : ev.statusCode > 0 ? (lang === 'zh' ? '已响应' : 'Responded')
                        : (lang === 'zh' ? '结果未记录' : 'Result not recorded')} {ev.statusCode || ''}
                    </div>
                  </li>
                  );
                })}
              </ol>
            )}
          </section>
        </div>
      )}

      {/* Approve Modal */}
      {approveTarget && (
        <div className="fixed inset-0 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form onSubmit={handleConfirmApprove} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-md p-5 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">{approveTarget.type === 'release_prod' ? (zh ? '确认生产发布' : 'Confirm production release') : t.approvals.approveTitle}</h3>
              <button aria-label={t.common.close} type="button" onClick={() => setApproveTarget(null)} className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            {errMsg && <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 rounded-xl p-2.5">{errMsg}</div>}
            <div className="text-xs text-slate-600 dark:text-zinc-300 bg-slate-50 dark:bg-zinc-950/70 border border-slate-200/80 dark:border-white/10 rounded-xl p-3 space-y-1">
              <div><strong>{typeLabel(approveTarget)}</strong> · {approveTarget.spaceName} (ns/{approveTarget.namespace})</div>
              <div>{approveTarget.reason}</div>
              {approveTarget.type==='release_prod' && <>
                <p>{approveTarget.trackName} · {approveTarget.releaseVersion} → {approveTarget.clusterName} / {approveTarget.spaceName}</p>
                <p>{zh?'批准后立即下发配置。完成后请核对实例和业务访问。':'Approval applies configuration immediately. Verify instances and service afterwards.'}</p>
                <a className="underline" href="#/releases">{zh?'查看版本与验收记录':'Review version and acceptance'}</a>
              </>}
            </div>

            {approveTarget.type === 'storage' && (
              <div className="space-y-3">
                <div>
                  <label className="kb-label">{zh ? '存储类型（StorageClass）' : 'Storage class'}</label>
                  <select
                    value={approveForm.storageClass}
                    onChange={(e) => setApproveForm({ ...approveForm, storageClass: e.target.value, staticPvName: '' })}
                    className="kb-input"
                  >
                    <option value="">{zh ? '默认存储类型' : 'Default StorageClass'}</option>
                    {approveSCs.map((sc) => <option key={sc} value={sc}>{sc}</option>)}
                  </select>
                </div>
                {approvePVs.length > 0 && (
                  <div>
                    <label className="kb-label">{t.spaces.volModeStatic}</label>
                    <select
                      value={approveForm.staticPvName}
                      onChange={(e) => setApproveForm({ ...approveForm, staticPvName: e.target.value })}
                      className="kb-input"
                    >
                      <option value="">{zh ? '动态分配' : 'Dynamic Provisioning'}</option>
                      {approvePVs.map((pv) => (
                        <option key={pv.name} value={pv.name}>{pv.name} ({pv.capacity})</option>
                      ))}
                    </select>
                  </div>
                )}
              </div>
            )}

            {approveTarget.type === 'route' && approveTarget.protocol !== 'tcp' && (
              <div>
                <label className="kb-label">{t.approvals.hostOverride}</label>
                <input
                  value={approveForm.host}
                  onChange={(e) => setApproveForm({ ...approveForm, host: e.target.value })}
                  className="kb-input kb-mono"
                  placeholder="app.dev.local"
                />
              </div>
            )}

            {((approveTarget.type === 'route' && approveTarget.protocol === 'tcp') || approveTarget.type === 'nodeport') && (
              <div>
                <label className="kb-label">{t.approvals.portOverride}</label>
                <input
                  type="number"
                  min={30000}
                  max={32767}
                  value={approveForm.port}
                  onChange={(e) => setApproveForm({ ...approveForm, port: e.target.value })}
                  className="kb-input kb-mono"
                  placeholder="30100-32767 (Auto)"
                />
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setApproveTarget(null)} className="kb-btn-secondary">{t.common.cancel}</button>
              <button type="submit" disabled={submitting} className="kb-btn-primary">{approveTarget.type==='release_prod' ? (zh?'批准并发布':'Approve release') : t.approvals.confirmApprove}</button>
            </div>
          </form>
        </div>
      )}

      {/* Reject Modal */}
      {rejectTarget && (
        <div className="fixed inset-0 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form onSubmit={handleConfirmReject} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-md p-5 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">{t.approvals.rejectTitle}</h3>
              <button aria-label={t.common.close} type="button" onClick={() => setRejectTarget(null)} className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div>
              <label className="kb-label">{t.approvals.rejectReasonLabel}</label>
              <textarea
                required
                rows={3}
                value={rejectReason}
                onChange={(e) => setRejectReason(e.target.value)}
                className="kb-input"
                placeholder={t.approvals.rejectReasonPh}
              />
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setRejectTarget(null)} className="kb-btn-secondary">{t.common.cancel}</button>
              <button type="submit" disabled={submitting} className="kb-btn-danger">{t.approvals.confirmReject}</button>
            </div>
          </form>
        </div>
      )}

      {/* Feishu / DingTalk / WeCom Notifier Setup Modal */}
      {showNotifierModal && (
        <div className="fixed inset-0 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form onSubmit={handleSaveNotifier} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-md p-5 space-y-3.5 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-white">{t.approvals.notifierTitle}</h3>
              <button aria-label={t.common.close} type="button" onClick={() => setShowNotifierModal(false)} className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-slate-500 dark:text-zinc-400">{t.approvals.notifierDesc}</p>
            {errMsg && <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 rounded-xl p-2">{errMsg}</div>}
            <div>
              <label className="kb-label">{zh ? '通知平台' : 'Channel'}</label>
              <select
                value={notifierForm.channel}
                onChange={(e) => {
                  const ch = e.target.value;
                  const map: Record<string, string> = { feishu: '飞书审批通知机器人', dingtalk: '钉钉审批通知机器人', wecom: '企业微信审批机器人' };
                  setNotifierForm({ ...notifierForm, channel: ch, displayName: map[ch] || 'Webhook' });
                }}
                className="kb-input"
              >
                <option value="feishu">{zh ? '飞书群机器人' : 'Feishu / Lark Bot'}</option>
                <option value="dingtalk">{zh ? '钉钉群机器人' : 'DingTalk Bot'}</option>
                <option value="wecom">{zh ? '企业微信群机器人' : 'WeCom Bot'}</option>
              </select>
            </div>
            <div>
              <label className="kb-label">{zh ? '机器人显示名称' : 'Display Name'}</label>
              <input required value={notifierForm.displayName} onChange={(e) => setNotifierForm({ ...notifierForm, displayName: e.target.value })} className="kb-input" />
            </div>
            <div>
              <label className="kb-label">{zh ? '群机器人 Webhook 地址' : 'Webhook URL'}</label>
              <input
                required
                value={notifierForm.endpoint}
                onChange={(e) => setNotifierForm({ ...notifierForm, endpoint: e.target.value })}
                className="kb-input kb-mono text-xs"
                placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..."
              />
              <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1">
                {zh ? '保存后可在列表中点击「发送测试消息」验证群内是否正常收到提醒。' : 'After saving, click Send Test on the card to verify delivery.'}
              </p>
            </div>
            <div>
              <label className="kb-label">{zh ? '加签密钥（Secret，选填）' : 'Signing Secret (Optional)'}</label>
              <input
                type="password"
                value={notifierForm.secretToken}
                onChange={(e) => setNotifierForm({ ...notifierForm, secretToken: e.target.value })}
                className="kb-input kb-mono text-xs"
                placeholder={zh ? '飞书/钉钉启用签名校验时填写' : 'Required if webhook signature verification is enabled'}
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowNotifierModal(false)} className="kb-btn-secondary">{t.common.cancel}</button>
              <button type="submit" disabled={submitting} className="kb-btn-primary">{t.common.save}</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
