import React, { useEffect, useMemo, useRef, useState } from 'react';
import { PaginationBar } from './ui/PaginationBar';
import {
  ArrowRight,
  Bell,
  CheckCircle2,
  Clock,
  FileDiff,
  Loader2,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import {
  api,
  AppRelease,
  AuditEvent,
  Cluster,
  Plugin,
  ReleaseDiffItem,
  ReleaseQuotaCheck,
  ReleaseTrack,
  RequestHistoryCounts,
  RequestListResult,
  RequestPendingCounts,
  ResourceRequest,
  Space,
  StaticPVInfo,
} from '../api';
import { useI18n } from '../i18n';
import { formatEnvLabel } from '../envLabel';
import { ProductionReview, changeLabel, isProduction } from './ProductionReview';
import { isQuotaCheckBlocked, QuotaCheckNotice, sanitizeDisplayReason } from './QuotaCheckNotice';
import { summarizeDiffItems } from './ReleaseActionModal';
import { ReleaseDiffModal } from './ReleaseDiffModal';
import { summarizeTrackReleases } from './workbench';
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

type HistoryStatusFilter = 'all' | 'approved' | 'auto' | 'rejected' | 'expired' | 'failed';

interface ProdApprovalPreview {
  loading: boolean;
  trackState: 'loading' | 'ready' | 'unknown';
  track?: ReleaseTrack;
  targetRelease?: AppRelease;
  liveVersion?: string;
  failedVersion?: string;
  diffs: ReleaseDiffItem[];
  quotaCheck?: ReleaseQuotaCheck;
  diffError: string;
  targetSpaceName: string;
  targetNamespace: string;
  clusterName: string;
}

function parseApprovalHashSpace(): string {
  if (typeof window === 'undefined') return '';
  const hash = window.location.hash || '';
  const qIdx = hash.indexOf('?');
  if (qIdx === -1) return '';
  return new URLSearchParams(hash.slice(qIdx + 1)).get('space') || '';
}

function parseApprovalHashTab(canExecute: boolean, initialHistory?: boolean): 'pending' | 'history' | 'notifiers' {
  if (typeof window !== 'undefined') {
    const hash = window.location.hash || '';
    const qIdx = hash.indexOf('?');
    if (qIdx !== -1) {
      const tabParam = new URLSearchParams(hash.slice(qIdx + 1)).get('tab');
      if (tabParam === 'notifiers' && canExecute) return 'notifiers';
      if (tabParam === 'history') return 'history';
      if (tabParam === 'pending') return 'pending';
    }
    if (hash.startsWith('#/approvals/history')) return 'history';
  }
  return initialHistory ? 'history' : 'pending';
}

export const ApprovalsView: React.FC<Props> = ({
  selectedClusterId,
  spaces, canExecute, currentUsername, memberNames, initialHistory, initialQuery,
  clusters,
  plugins,
  onRefreshGlobal,
}) => {
  const { t, lang } = useI18n();
  const [tab, setTab] = useState<'pending' | 'history' | 'notifiers'>(() => parseApprovalHashTab(canExecute, initialHistory));
  const [isMobile, setIsMobile] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 767px)').matches
      : false
  );
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 767px)');
    const onChange = (e: MediaQueryListEvent) => setIsMobile(e.matches);
    setIsMobile(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  const [pendingScope, setPendingScope] = useState<'all' | 'actionable' | 'mine'>('all');
  const [typeFilter, setTypeFilter] = useState<'all' | 'release' | 'infra' | 'ops'>('all');
  const [statusFilter, setStatusFilter] = useState<HistoryStatusFilter>('all');
  const zh = lang === 'zh';
  const [query, setQuery] = useState(initialQuery || '');
  const [debouncedQuery, setDebouncedQuery] = useState((initialQuery || '').trim());
  const [spaceFilter, setSpaceFilter] = useState<string>(() => parseApprovalHashSpace());
  const [detailTarget, setDetailTarget] = useState<ResourceRequest | null>(null);
  const [review, setReview] = useState<ResourceRequest>();
  const [notice, setNotice] = useState('');
  const [loadError, setLoadError] = useState(false);
  const reviewSpace = spaces.find(sp => sp.id === review?.spaceId);
  const [requests, setRequests] = useState<ResourceRequest[]>([]);
  const [recentHistory, setRecentHistory] = useState<ResourceRequest[]>([]);
  const [recentHistoryTotal, setRecentHistoryTotal] = useState(0);
  const [pendingServerTotal, setPendingServerTotal] = useState<number | null>(null);
  const [pendingServerCounts, setPendingServerCounts] = useState<RequestPendingCounts | null>(null);
  const [unfilteredPendingTotal, setUnfilteredPendingTotal] = useState<number | null>(null);
  const [historyServerTotal, setHistoryServerTotal] = useState<number | null>(null);
  const [historyServerCounts, setHistoryServerCounts] = useState<RequestHistoryCounts | null>(null);
  const [unfilteredHistoryTotal, setUnfilteredHistoryTotal] = useState<number | null>(null);
  const unfilteredClusterRef = useRef(selectedClusterId);
  const [otherTabPool, setOtherTabPool] = useState<ResourceRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [approvalPage, setApprovalPage] = useState(1);
  const APPROVAL_PAGE_SIZE = 50;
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
  const [prodPreview, setProdPreview] = useState<ProdApprovalPreview | null>(null);
  const [prodDiffFilter, setProdDiffFilter] = useState('');
  const [prodDiffModalOpen, setProdDiffModalOpen] = useState(false);
  const prodPreviewSeq = useRef(0);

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

  const isPendingStatus = (r: ResourceRequest) => r.status === 'pending' || r.status === 'executing';

  const switchApprovalTab = (nextTab: 'pending' | 'history' | 'notifiers') => {
    if (nextTab === tab) return;
    if (nextTab !== 'notifiers') {
      setLoading(true);
      setLoadError(false);
      setRequests([]);
    }
    setTab(nextTab);
  };

  useEffect(() => {
    const syncFromHash = () => {
      if (typeof window === 'undefined') return;
      const hash = window.location.hash || '';
      const qIdx = hash.indexOf('?');
      const tabParam = qIdx !== -1 ? new URLSearchParams(hash.slice(qIdx + 1)).get('tab') : null;
      if (tabParam === 'notifiers' && canExecute) {
        setTab('notifiers');
      } else if (tabParam === 'history' || hash.startsWith('#/approvals/history')) {
        setTab('history');
      } else if (tabParam === 'pending') {
        setTab('pending');
      }
    };
    syncFromHash();
    window.addEventListener('hashchange', syncFromHash);
    return () => window.removeEventListener('hashchange', syncFromHash);
  }, [canExecute, initialHistory]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setDebouncedQuery('');
      return;
    }
    const timer = window.setTimeout(() => setDebouncedQuery(trimmed), 180);
    return () => window.clearTimeout(timer);
  }, [query]);

  const requestLoad=useRef(0);
  const loadRequests = async (targetPage = approvalPage, forceRefreshTotals = false) => {
    const current=++requestLoad.current;
    if (requests.length === 0) setLoading(true);
    const clusterChanged = unfilteredClusterRef.current !== selectedClusterId;
    if (clusterChanged) {
      unfilteredClusterRef.current = selectedClusterId;
      setUnfilteredPendingTotal(null);
      setUnfilteredHistoryTotal(null);
    }
    const hasServerBaseFilter = Boolean(debouncedQuery || spaceFilter || typeFilter !== 'all');
    try {
      if (tab === 'pending') {
        const needUnfilteredPending = hasServerBaseFilter && (forceRefreshTotals || clusterChanged || unfilteredPendingTotal === null);
        const [pendingRes, recentHistRes, unfilteredPendingRes] = await Promise.all([
          api.listRequests({
            clusterId: selectedClusterId || undefined,
            spaceId: spaceFilter || undefined,
            view: 'pending',
            scope: pendingScope,
            type: typeFilter !== 'all' ? typeFilter : undefined,
            q: debouncedQuery || undefined,
            withHealth: true,
            limit: APPROVAL_PAGE_SIZE,
            page: targetPage,
          }),
          api
            .listRequests({
              clusterId: selectedClusterId || undefined,
              view: 'history',
              limit: 6,
              page: 1,
            })
            .catch((): RequestListResult => ({ items: [], total: 0 })),
          needUnfilteredPending
            ? api
                .listRequests({
                  clusterId: selectedClusterId || undefined,
                  view: 'pending',
                  limit: 1,
                  page: 1,
                })
                .catch((): RequestListResult => ({ items: [] }))
            : Promise.resolve<RequestListResult | null>(null),
        ]);
        if (current !== requestLoad.current) return;
        const pendingItems = (pendingRes.items || []).filter(isPendingStatus);
        const serverPending = typeof pendingRes.counts?.actionable === 'number';
        if (serverPending && pendingRes.counts) {
          setPendingServerCounts({
            all: pendingRes.counts.all,
            pending: pendingRes.counts.pending ?? 0,
            executing: pendingRes.counts.executing ?? 0,
            actionable: pendingRes.counts.actionable ?? 0,
            mine: pendingRes.counts.mine ?? 0,
          });
          setPendingServerTotal(typeof pendingRes.total === 'number' ? pendingRes.total : pendingItems.length);
          if (!hasServerBaseFilter) {
            setUnfilteredPendingTotal(pendingRes.counts.all);
          } else if (typeof unfilteredPendingRes?.counts?.actionable === 'number') {
            setUnfilteredPendingTotal(unfilteredPendingRes.counts.all);
          }
        } else {
          setPendingServerCounts(null);
          setPendingServerTotal(null);
        }
        const recentItems = (recentHistRes.items || []).filter((r) => !isPendingStatus(r));
        const totalRecent =
          typeof recentHistRes.counts?.all === 'number'
            ? recentHistRes.counts.all
            : typeof recentHistRes.total === 'number'
              ? recentHistRes.total
              : recentItems.length;
        if (typeof recentHistRes.counts?.approved === 'number') {
          setUnfilteredHistoryTotal(recentHistRes.counts.all);
        }
        setHistoryServerCounts(null);
        setHistoryServerTotal(null);
        setRequests(pendingItems);
        setRecentHistory(recentItems);
        setRecentHistoryTotal(totalRecent);
        setOtherTabPool(recentItems);
      } else {
        const needUnfilteredHistory = hasServerBaseFilter && (forceRefreshTotals || clusterChanged || unfilteredHistoryTotal === null);
        const [res, unfilteredHistRes] = await Promise.all([
          api.listRequests({
            clusterId: selectedClusterId || undefined,
            spaceId: spaceFilter || undefined,
            view: 'history',
            outcome: statusFilter,
            type: typeFilter !== 'all' ? typeFilter : undefined,
            q: debouncedQuery || undefined,
            limit: APPROVAL_PAGE_SIZE,
            page: targetPage,
          }),
          needUnfilteredHistory
            ? api
                .listRequests({
                  clusterId: selectedClusterId || undefined,
                  view: 'history',
                  limit: 1,
                  page: 1,
                })
                .catch((): RequestListResult => ({ items: [] }))
            : Promise.resolve<RequestListResult | null>(null),
        ]);
        if (current !== requestLoad.current) return;
        const allItems = res.items || [];
        const processedOnly = allItems.filter((r) => !isPendingStatus(r));
        const pendingOnly = allItems.filter(isPendingStatus);
        const serverPaged = typeof res.counts?.approved === 'number';
        setPendingServerCounts(null);
        setPendingServerTotal(null);
        if (serverPaged && res.counts) {
          setHistoryServerCounts({
            all: res.counts.all,
            approved: res.counts.approved ?? 0,
            auto: res.counts.auto ?? 0,
            rejected: res.counts.rejected ?? 0,
            expired: res.counts.expired ?? 0,
            failed: res.counts.failed ?? 0,
          });
          setHistoryServerTotal(typeof res.total === 'number' ? res.total : processedOnly.length);
          const fullTotal = !hasServerBaseFilter
            ? res.counts.all
            : typeof unfilteredHistRes?.counts?.approved === 'number'
              ? unfilteredHistRes.counts.all
              : (unfilteredHistoryTotal ?? res.counts.all);
          setUnfilteredHistoryTotal(fullTotal);
          setRecentHistoryTotal(fullTotal);
        } else {
          setHistoryServerCounts(null);
          setHistoryServerTotal(null);
          setRecentHistoryTotal(processedOnly.length);
        }
        setRequests(processedOnly);
        setRecentHistory(processedOnly);
        setOtherTabPool(pendingOnly);
      }
      setLoadError(false);
    } catch {
      if(current===requestLoad.current){
        setRequests([]);
        setOtherTabPool([]);
        setPendingServerCounts(null);
        setPendingServerTotal(null);
        setHistoryServerCounts(null);
        setHistoryServerTotal(null);
        setLoadError(true);
      }
    } finally {
      if(current===requestLoad.current)setLoading(false);
    }
  };

  const activeFilterKey =
    tab === 'history'
      ? `history|${selectedClusterId}|${debouncedQuery}|${spaceFilter}|${typeFilter}|${statusFilter}`
      : `pending|${selectedClusterId}|${debouncedQuery}|${spaceFilter}|${typeFilter}|${pendingScope}`;
  const prevFilterKeyRef = useRef(activeFilterKey);
  useEffect(() => {
    if (tab === 'notifiers') return;
    const filterChanged = prevFilterKeyRef.current !== activeFilterKey;
    prevFilterKeyRef.current = activeFilterKey;
    if (filterChanged && approvalPage !== 1) {
      setApprovalPage(1);
      return;
    }
    void loadRequests(approvalPage);
    return ()=>{requestLoad.current++};
  }, [tab, activeFilterKey, approvalPage]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (prodDiffModalOpen) setProdDiffModalOpen(false);
      else if (showNotifierModal) setShowNotifierModal(false);
      else if (approveTarget) closeApproveModal();
      else if (rejectTarget) setRejectTarget(null);
      else if (auditTarget) setAuditTarget(null);
      else if (detailTarget) setDetailTarget(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [prodDiffModalOpen, showNotifierModal, approveTarget, rejectTarget, auditTarget, detailTarget]);

  const closeApproveModal = () => {
    ++prodPreviewSeq.current;
    setProdDiffModalOpen(false);
    setProdDiffFilter('');
    setProdPreview(null);
    setErrMsg('');
    setApproveTarget(null);
  };

  const openApprove = async (rq: ResourceRequest) => {
    const seq = ++prodPreviewSeq.current;
    setApproveTarget(rq);
    setProdDiffModalOpen(false);
    setProdDiffFilter('');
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
    if (rq.type === 'release_prod') {
      const fallbackClusterName = rq.clusterName || cl?.name || rq.clusterId;
      setProdPreview({
        loading: true,
        trackState: 'loading',
        diffs: [],
        diffError: '',
        targetSpaceName: rq.spaceName || '',
        targetNamespace: rq.namespace || '',
        clusterName: fallbackClusterName,
      });
      const [tracksRes, diffRes, relRes] = await Promise.allSettled([
        api.listReleaseTracks(),
        rq.releaseId
          ? api.diffRelease(rq.releaseId, 'prod')
          : Promise.reject(new Error(zh ? '审批单缺少关联版本 ID，无法预览配置差异。' : 'Request is missing release ID; cannot load diff preview.')),
        rq.releaseId ? api.getRelease(rq.releaseId) : Promise.resolve(null),
      ]);
      if (seq !== prodPreviewSeq.current) return;

      let matchedTrack: ReleaseTrack | undefined;
      if (tracksRes.status === 'fulfilled') {
        const list = tracksRes.value.items || [];
        const reqTrackId = (rq as ResourceRequest & { trackId?: string }).trackId;
        matchedTrack =
          list.find((tr) => (tr.releases || []).some((rel) => (rq.releaseId && rel.id === rq.releaseId) || rel.prodApprovalRequestId === rq.id)) ||
          (reqTrackId ? list.find((tr) => tr.id === reqTrackId) : undefined) ||
          list.find((tr) => tr.prodSpaceId === rq.spaceId && (!rq.trackName || tr.name === rq.trackName)) ||
          (list.filter((tr) => tr.prodSpaceId === rq.spaceId).length === 1
            ? list.find((tr) => tr.prodSpaceId === rq.spaceId)
            : undefined);
      }

      const fetchedRel = relRes.status === 'fulfilled' && relRes.value ? relRes.value : undefined;
      if (!matchedTrack && fetchedRel && tracksRes.status === 'fulfilled') {
        matchedTrack = (tracksRes.value.items || []).find((tr) => tr.id === fetchedRel.trackId);
      }

      let trackState: 'ready' | 'unknown' = 'unknown';
      let liveVersion: string | undefined;
      let failedVersion: string | undefined;
      let targetRelease: AppRelease | undefined = fetchedRel;
      if (matchedTrack) {
        trackState = 'ready';
        const summary = summarizeTrackReleases(matchedTrack);
        liveVersion = summary.liveProdRelease?.version;
        if (
          summary.latestProdAttempt?.prodStatus === 'failed' &&
          summary.latestProdAttempt.id !== summary.liveProdRelease?.id
        ) {
          failedVersion = summary.latestProdAttempt.version;
        }
        targetRelease =
          (matchedTrack.releases || []).find((r) => (rq.releaseId && r.id === rq.releaseId) || r.prodApprovalRequestId === rq.id) ||
          fetchedRel ||
          summary.pendingApprovalRelease;
      }

      const diffOk = diffRes.status === 'fulfilled';
      setProdPreview({
        loading: false,
        trackState,
        track: matchedTrack,
        targetRelease,
        liveVersion,
        failedVersion,
        diffs: diffOk ? diffRes.value.diffs || [] : [],
        quotaCheck: diffOk ? diffRes.value.quotaCheck : undefined,
        diffError: diffOk
          ? ''
          : diffRes.reason?.message ||
            (zh ? '暂时无法获取目标环境资源差异，请检查目标集群连接。' : 'Could not load target change preview.'),
        targetSpaceName:
          (diffOk && diffRes.value.targetSpaceName) || rq.spaceName || matchedTrack?.prodSpaceName || '',
        targetNamespace:
          (diffOk && diffRes.value.targetNamespace) || rq.namespace || matchedTrack?.prodNamespace || '',
        clusterName: (diffOk && diffRes.value.clusterName) || fallbackClusterName,
      });
    } else {
      setProdPreview(null);
    }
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

  const prodBlockedByQuota =
    approveTarget?.type === 'release_prod' && isQuotaCheckBlocked(prodPreview?.quotaCheck);

  const handleConfirmApprove = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!approveTarget) return;
    if (prodBlockedByQuota) {
      setErrMsg(
        sanitizeDisplayReason(prodPreview?.quotaCheck?.summary) ||
          (zh ? '目标空间配额不足，已阻止批准发布。' : 'Target space quota exceeded. Approval is blocked.')
      );
      return;
    }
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
      const approvedType = approveTarget.type;
      await api.approveRequest(approveTarget.id, body);
      closeApproveModal();
      setNotice(
        approvedType === 'release_prod'
          ? (zh
            ? '生产发布申请已批准，变更已下发，请到版本发布或项目空间确认就绪状态。'
            : 'Production release approved and dispatched. Check Releases or the space to confirm readiness.')
          : (zh ? '申请已批准并下发执行。' : 'Request approved and dispatched.')
      );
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

  const isProdProtectedRequest = (r: ResourceRequest) => {
    if (r.type === 'release_prod' || r.type === 'production_change') return true;
    const sp = spaces.find((s) => s.id === r.spaceId);
    if (sp && (isProduction(sp) || Boolean((sp as Space & { production?: boolean }).production))) return true;
    const cl = clusters.find((c) => c.id === r.clusterId);
    if (cl && ['prod', 'production'].includes((cl.env || '').toLowerCase())) return true;
    return false;
  };
  const canActOn = (r: ResourceRequest) =>
    r.status === 'pending' && (canExecute || !isProdProtectedRequest(r));
  const isSubmittedByMe = (r: ResourceRequest) =>
    Boolean(currentUsername && r.username === currentUsername);
  const scopedCluster = selectedClusterId
    ? clusters.find((c) => c.id === selectedClusterId)
    : clusters.length === 1
      ? clusters[0]
      : undefined;
  const scopedPol = scopedCluster?.poolConfig?.approvalPolicy;
  const scopedNonDevManual = Boolean(scopedPol?.requireManualForNonDev && scopedCluster?.env?.toLowerCase() !== 'dev');
  const scopedHasAutoStorage = Boolean(!scopedNonDevManual && (scopedPol?.autoApproveStorageMaxGi ?? 0) > 0);
  const scopedHasAutoRoute = Boolean(!scopedNonDevManual && scopedPol?.autoApproveDevHttpRoute);

  const formatReason = (r: ResourceRequest) => {
    const raw = (r.reason || '').trim();
    if (!raw || !zh) return raw;
    const rolloutMatch = /^Request production rollout for (.+)$/i.exec(raw);
    if (rolloutMatch) return `申请将 ${rolloutMatch[1]} 发布至生产环境`;
    const promoteMatch = /^Promote release (.+?) \((.+?)\) to Production Space (.+)$/i.exec(raw);
    if (promoteMatch) return `申请将 ${promoteMatch[1]} (${promoteMatch[2]}) 发布至生产空间 ${promoteMatch[3]}`;
    return raw;
  };

  const requestTitle = (r: ResourceRequest) => {
    if (r.type === 'storage') return `${r.volumeName || r.claimName || 'PVC'} · ${r.size || '-'}`;
    if (r.type === 'route') return `${r.serviceName}:${r.servicePort} (${r.subdomain || r.protocol || 'http'})`;
    if (r.type === 'release_prod') return `${r.trackName || (zh ? '版本' : 'Release')} ${r.releaseVersion || ''}`.trim();
    if (r.change) return r.change.action === 'restore' ? (r.spaceName || r.namespace) : `${r.change.kind}/${r.change.name}${r.change.action === 'scale' ? ` → ${r.change.replicas}` : ''}`;
    if (r.type === 'nodeport') return `${r.serviceName}:${r.servicePort}`;
    return `CPU ${r.targetQuota?.cpuLimit || '-'} / ${zh ? '内存' : 'Mem'} ${r.targetQuota?.memoryLimit || '-'}`;
  };

  const typeBadgeTone = (r: ResourceRequest) => {
    if (r.type === 'release_prod') return 'bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border-indigo-200/70 dark:border-indigo-400/25';
    if (r.type === 'production_change') return 'bg-purple-50 dark:bg-purple-500/15 text-purple-700 dark:text-purple-300 border-purple-200/70 dark:border-purple-400/25';
    if (r.type === 'storage') return 'bg-sky-50 dark:bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-200/70 dark:border-sky-400/25';
    if (r.type === 'route' || r.type === 'nodeport') return 'bg-teal-50 dark:bg-teal-500/15 text-teal-700 dark:text-teal-300 border-teal-200/70 dark:border-teal-400/25';
    return 'bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-300 border-slate-200 dark:border-white/10';
  };

  const compactTime = (iso?: string) => {
    if (!iso) return '—';
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return '—';
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };

  const memberShortName = (username?: string) => {
    if (!username) return '—';
    const full = formatMemberLabel(username, memberNames);
    const m = /^(.+?)\s*\(@.+\)$/.exec(full);
    return m ? m[1].trim() : full;
  };

  const matchesHistoryOutcome = (r: ResourceRequest, filter: HistoryStatusFilter) => {
    if (filter === 'approved') return r.status === 'approved' && !r.autoApproved;
    if (filter === 'auto') return r.status === 'approved' && Boolean(r.autoApproved);
    if (filter === 'rejected') return r.status === 'rejected';
    if (filter === 'expired') return r.status === 'expired';
    if (filter === 'failed') return r.status === 'failed';
    return true;
  };

  const matchesBaseScope = (r: ResourceRequest) => {
    if (spaceFilter && r.spaceId !== spaceFilter && r.spaceName !== spaceFilter && r.namespace !== spaceFilter) return false;
    if (typeFilter === 'release' && r.type !== 'release_prod') return false;
    if (typeFilter === 'infra' && !['storage', 'route', 'nodeport'].includes(r.type)) return false;
    if (typeFilter === 'ops' && !['production_change', 'quota'].includes(r.type)) return false;
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return [
      r.id,
      r.username,
      r.username && memberNames?.[r.username],
      r.reviewedBy,
      r.reviewedBy && memberNames?.[r.reviewedBy],
      r.spaceId,
      r.spaceName,
      r.namespace,
      r.volumeName,
      r.claimName,
      r.resourceName,
      r.trackName,
      r.releaseVersion,
      r.reason,
      formatReason(r),
      r.serviceName,
      r.status,
      typeLabel(r),
    ].some((v) => v?.toLowerCase().includes(q));
  };

  const isServerPagedPending = tab === 'pending' && pendingServerCounts !== null;
  const isServerPagedHistory = tab === 'history' && historyServerCounts !== null;
  const isServerPaged = isServerPagedPending || isServerPagedHistory;
  const baseFiltered = isServerPaged ? requests : requests.filter(matchesBaseScope);
  const otherTabMatchingCount = otherTabPool.filter(matchesBaseScope).length;

  const pendingAllCount = pendingServerCounts ? pendingServerCounts.all : baseFiltered.length;
  const pendingActionableCount = pendingServerCounts ? pendingServerCounts.actionable : baseFiltered.filter(canActOn).length;
  const pendingMineCount = pendingServerCounts ? pendingServerCounts.mine : baseFiltered.filter((r) => isPendingStatus(r) && isSubmittedByMe(r)).length;

  const histAllCount = historyServerCounts ? historyServerCounts.all : baseFiltered.length;
  const histApprovedCount = historyServerCounts ? historyServerCounts.approved : baseFiltered.filter((r) => matchesHistoryOutcome(r, 'approved')).length;
  const histAutoCount = historyServerCounts ? historyServerCounts.auto : baseFiltered.filter((r) => matchesHistoryOutcome(r, 'auto')).length;
  const histRejectedCount = historyServerCounts ? historyServerCounts.rejected : baseFiltered.filter((r) => matchesHistoryOutcome(r, 'rejected')).length;
  const histExpiredCount = historyServerCounts ? historyServerCounts.expired : baseFiltered.filter((r) => matchesHistoryOutcome(r, 'expired')).length;
  const histFailedCount = historyServerCounts ? historyServerCounts.failed : baseFiltered.filter((r) => matchesHistoryOutcome(r, 'failed')).length;

  const matched = tab === 'pending'
    ? isServerPagedPending
      ? requests
      : baseFiltered.filter((r) => {
          if (pendingScope === 'actionable') return canActOn(r);
          if (pendingScope === 'mine') return isSubmittedByMe(r);
          return true;
        })
    : isServerPagedHistory
      ? requests
      : baseFiltered.filter((r) => matchesHistoryOutcome(r, statusFilter));
  const totalMatchedCount = isServerPagedPending
    ? (pendingServerTotal ?? matched.length)
    : isServerPagedHistory
      ? (historyServerTotal ?? matched.length)
      : matched.length;
  const pendingScopeTotal = isServerPagedPending ? (unfilteredPendingTotal ?? pendingAllCount) : requests.length;
  const historyScopeTotal = isServerPagedHistory ? (unfilteredHistoryTotal ?? histAllCount) : requests.length;
  const displayedRows = isServerPaged
    ? matched
    : matched.slice(
        (Math.min(approvalPage, Math.max(1, Math.ceil(matched.length / APPROVAL_PAGE_SIZE))) - 1) * APPROVAL_PAGE_SIZE,
        Math.min(approvalPage, Math.max(1, Math.ceil(matched.length / APPROVAL_PAGE_SIZE))) * APPROVAL_PAGE_SIZE
      );

  const hasBaseScopeFilter = Boolean(query.trim() || spaceFilter || typeFilter !== 'all');
  const hasFilterActive = Boolean(
    hasBaseScopeFilter ||
      (tab === 'history' && statusFilter !== 'all') ||
      (tab === 'pending' && pendingScope !== 'all')
  );

  const resetApprovalFilters = () => {
    setQuery('');
    setSpaceFilter('');
    setTypeFilter('all');
    setStatusFilter('all');
    setPendingScope('all');
    if (typeof window !== 'undefined' && window.location.hash.startsWith('#/approvals') && window.location.hash.includes('?')) {
      setLoading(true);
      setRequests([]);
      window.location.hash = tab === 'history' ? '#/approvals/history' : '#/approvals';
    }
  };

  const clearSpaceFilterOnly = () => {
    setSpaceFilter('');
    if (typeof window !== 'undefined' && window.location.hash.startsWith('#/approvals') && window.location.hash.includes('?')) {
      const [base, rawQ] = window.location.hash.split('?');
      const params = new URLSearchParams(rawQ || '');
      params.delete('space');
      const qs = params.toString();
      window.location.hash = qs ? `${base}?${qs}` : base;
    }
  };

  const isProdApproveRollback = Boolean(
    approveTarget?.type === 'release_prod' && /回滚|rollback/i.test(approveTarget.reason || '')
  );
  const prodSummaries = useMemo(
    () => summarizeDiffItems(prodPreview?.diffs || [], zh, isProdApproveRollback),
    [prodPreview?.diffs, zh, isProdApproveRollback]
  );
  const prodChanged = useMemo(
    () => prodSummaries.filter((s) => s.action === 'create' || s.action === 'update'),
    [prodSummaries]
  );
  const prodUntouchedCount = prodSummaries.length - prodChanged.length;
  const prodVisibleChanged = useMemo(() => {
    const q = prodDiffFilter.trim().toLowerCase();
    if (!q) return prodChanged;
    return prodChanged.filter(
      (s) => s.name.toLowerCase().includes(q) || s.kind.toLowerCase().includes(q) || s.detail.toLowerCase().includes(q)
    );
  }, [prodChanged, prodDiffFilter]);
  const tabs: Array<{ id: 'pending' | 'history' | 'notifiers'; label: string }> = [
    { id: 'pending', label: t.approvals.tabPending },
    { id: 'history', label: zh ? t.approvals.tabHistory : 'Request History' },
    ...(canExecute ? [{ id: 'notifiers' as const, label: `${t.approvals.tabNotifiers} (${notifiers.length})` }] : []),
  ];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight flex items-center gap-2">
            {t.approvals.title}
            {!canExecute && (
              <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border border-indigo-200/70 dark:border-indigo-400/25">
                {zh ? '本团队范围' : 'Team scope'}
              </span>
            )}
          </h1>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
            {!canExecute
              ? (zh ? '可审批本团队非生产环境的存储与路由申请；生产发布与生产变更提交后由平台管理员或运维复核。' : 'Approve non-production storage and route requests in your team; production releases and changes are reviewed by Platform Admin or Ops.')
              : t.approvals.subtitle}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={() => { loadRequests(approvalPage, true); onRefreshGlobal(); }} className="kb-btn-secondary">
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            {t.common.refresh}
          </button>
        </div>
      </div>

      {notice && <p role="status" className="text-sm text-indigo-700 dark:text-indigo-300">{notice}</p>}
      {review?.change && reviewSpace && <ProductionReview space={reviewSpace} request={review}
        change={review.change} canExecute={canExecute} onClose={()=>setReview(undefined)}
        onDone={()=>{setReview(undefined);setNotice(zh?'变更已下发，请到对应项目空间检查结果。':'Change applied. Verify the result in the space.');loadRequests();onRefreshGlobal();}}/>}
      {review && !reviewSpace && <p role="alert">{zh?'找不到申请对应的生产空间，请刷新。':'Production space not found. Refresh the list.'}</p>}
      <div className="kb-section-tabs">
        {tabs.map((tb) => {
          const active = tab === tb.id;
          return (
            <button
              key={tb.id}
              onClick={() => switchApprovalTab(tb.id)}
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
            <div className="kb-card px-4 py-2.5 flex flex-wrap items-center justify-between gap-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-3">
                <span className="font-semibold text-slate-700 dark:text-zinc-200">
                  {zh ? `当前规则${scopedCluster ? ` (${scopedCluster.name})` : ''}` : `Active rules${scopedCluster ? ` (${scopedCluster.name})` : ''}`}
                </span>
                <span className="inline-flex items-center gap-1.5 text-emerald-700 dark:text-emerald-300">
                  <span className="w-2 h-2 rounded-full bg-emerald-500" />
                  {!scopedCluster
                    ? (zh ? '小额 PVC 自动放行' : 'Small PVC auto')
                    : scopedHasAutoStorage
                      ? `PVC ≤ ${scopedPol?.autoApproveStorageMaxGi}Gi ${zh ? '自动放行' : 'auto'}`
                      : (zh ? 'PVC 转人工' : 'PVC manual')}
                </span>
                <span className="inline-flex items-center gap-1.5 text-amber-700 dark:text-amber-300">
                  <span className="w-2 h-2 rounded-full bg-amber-500" />
                  {!scopedCluster
                    ? (zh ? '开发 HTTP 租约放行' : 'Dev HTTP lease')
                    : scopedHasAutoRoute
                      ? `HTTP ${scopedPol?.defaultLeaseHours || 24}h ${zh ? '限时租约' : 'lease'}`
                      : (zh ? 'HTTP 路由人工' : 'HTTP manual')}
                </span>
                <span className="inline-flex items-center gap-1.5 text-rose-700 dark:text-rose-300">
                  <span className="w-2 h-2 rounded-full bg-rose-500" />
                  {zh ? '生产发布与高危变更人工审批' : 'Prod & high-risk manual'}
                </span>
              </div>
              {canExecute && (
                <a href="#/clusters" className="kb-text-link text-xs shrink-0">
                  {zh ? '调整规则 →' : 'Rules →'}
                </a>
              )}
            </div>
          )}
          {/* Unified Compact Filter Toolbar */}
          <div className="kb-card p-3.5 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[240px]">
                <input
                  aria-label={zh ? '查找申请' : 'Find requests'}
                  type="search"
                  className="kb-input max-w-sm flex-1 text-xs"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={zh ? '搜申请人、审批人、应用、空间或单号…' : 'Search applicant, reviewer, app, space or ID…'}
                />
                <div className="flex flex-wrap items-center gap-1 text-xs" role="group" aria-label={zh ? '按类型筛选' : 'Filter by type'}>
                  {([
                    { id: 'all', label: zh ? '全部类型' : 'All types' },
                    { id: 'release', label: zh ? '生产发布' : 'Releases' },
                    { id: 'infra', label: zh ? '存储与路由' : 'Storage & routes' },
                    { id: 'ops', label: zh ? '运维与配额' : 'Ops & quota' },
                  ] as const).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setTypeFilter(item.id)}
                      className={`px-2.5 py-1 rounded-lg border font-medium transition-colors cursor-pointer ${
                        typeFilter === item.id
                          ? 'bg-indigo-600 text-white border-indigo-600'
                          : 'bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 border-slate-200 dark:border-white/10 hover:border-indigo-300'
                      }`}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
                {spaceFilter && (
                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border border-indigo-200/70 dark:border-indigo-400/25 text-xs font-medium">
                    {zh ? '空间：' : 'Space: '}
                    {spaces.find((s) => s.id === spaceFilter)?.name || spaceFilter}
                    <button
                      type="button"
                      aria-label={zh ? '清除空间筛选' : 'Clear space filter'}
                      onClick={clearSpaceFilterOnly}
                      className="ml-0.5 hover:text-indigo-900 dark:hover:text-white cursor-pointer"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                )}
              </div>
              {hasFilterActive && (
                <button
                  type="button"
                  onClick={resetApprovalFilters}
                  className="kb-btn-secondary py-1 px-2.5 text-xs"
                >
                  {zh ? '重置筛选' : 'Reset'}
                </button>
              )}
            </div>

            {tab === 'pending' && !loading && !loadError && (requests.length > 0 || pendingAllCount > 0 || pendingScope !== 'all') && (
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs pt-1 border-t border-slate-100 dark:border-white/10">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-slate-400 dark:text-zinc-500 mr-1">{zh ? '处理视角：' : 'Scope:'}</span>
                  {([
                    { id: 'all', label: zh ? `全部待审批 (${pendingAllCount})` : `All pending (${pendingAllCount})` },
                    { id: 'actionable', label: zh ? `待我处理 (${pendingActionableCount})` : `Actionable by me (${pendingActionableCount})` },
                    { id: 'mine', label: zh ? `我提交的 (${pendingMineCount})` : `Submitted by me (${pendingMineCount})` },
                  ] as const).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setPendingScope(item.id)}
                      className={`px-2.5 py-0.5 rounded-full border font-medium transition-colors cursor-pointer ${
                        pendingScope === item.id
                          ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900 border-slate-900 dark:border-white'
                          : 'bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 border-slate-200 dark:border-white/10 hover:border-slate-300'
                      }`}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
                <span className="text-slate-400 dark:text-zinc-500">
                  {hasFilterActive
                    ? (zh ? `筛选结果 ${totalMatchedCount} / 待审批共 ${pendingScopeTotal} 条` : `Showing ${totalMatchedCount} of ${pendingScopeTotal} pending`)
                    : (zh ? `当前待审批队列共 ${totalMatchedCount} 条` : `${totalMatchedCount} in pending queue`)}
                </span>
              </div>
            )}

            {tab === 'history' && !loading && !loadError && (requests.length > 0 || histAllCount > 0 || statusFilter !== 'all') && (
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs pt-1 border-t border-slate-100 dark:border-white/10">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-slate-400 dark:text-zinc-500 mr-1">{zh ? '审批结果：' : 'Outcome:'}</span>
                  {([
                    { id: 'all' as HistoryStatusFilter, label: zh ? `全部 (${histAllCount})` : `All (${histAllCount})` },
                    { id: 'approved' as HistoryStatusFilter, label: zh ? `人工批准 (${histApprovedCount})` : `Manual approved (${histApprovedCount})` },
                    { id: 'auto' as HistoryStatusFilter, label: zh ? `自动放行 (${histAutoCount})` : `Auto-approved (${histAutoCount})` },
                    { id: 'rejected' as HistoryStatusFilter, label: zh ? `已驳回 (${histRejectedCount})` : `Rejected (${histRejectedCount})` },
                    { id: 'expired' as HistoryStatusFilter, label: zh ? `已到期 (${histExpiredCount})` : `Expired (${histExpiredCount})` },
                    ...(histFailedCount > 0 || statusFilter === 'failed'
                      ? [{ id: 'failed' as HistoryStatusFilter, label: zh ? `执行失败 (${histFailedCount})` : `Failed (${histFailedCount})` }]
                      : []),
                  ]).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setStatusFilter(item.id)}
                      className={`px-2.5 py-0.5 rounded-full border font-medium transition-colors cursor-pointer ${
                        statusFilter === item.id
                          ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900 border-slate-900 dark:border-white'
                          : 'bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 border-slate-200 dark:border-white/10 hover:border-slate-300'
                      }`}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
                <span className="text-slate-400 dark:text-zinc-500">
                  {hasFilterActive
                    ? (zh ? `筛选结果 ${totalMatchedCount} / 已处理历史共 ${historyScopeTotal} 条（不含待审批）` : `Showing ${totalMatchedCount} of ${historyScopeTotal} processed (excludes pending)`)
                    : (zh ? `已处理历史共 ${totalMatchedCount} 条（不含待审批）` : `${totalMatchedCount} processed records (excludes pending)`)}
                </span>
              </div>
            )}
          </div>

          {loadError && !loading && (
            <div role="alert" className="kb-card p-6 text-center space-y-3">
              <p className="text-sm font-medium text-rose-700 dark:text-rose-300">
                {zh ? '未能读取申请单记录，请检查服务连接后重试。' : 'Unable to load requests. Check connectivity and retry.'}
              </p>
              <button type="button" onClick={() => void loadRequests()} className="kb-btn-secondary py-1.5 px-3 text-xs mx-auto">
                <RefreshCw className="w-3.5 h-3.5" />
                {zh ? '重试' : 'Retry'}
              </button>
            </div>
          )}
          {loading ? <p className="text-sm text-slate-500 py-4">{t.common.loading}</p> : loadError ? null : matched.length === 0 ? (
            <div className="space-y-3">
              <div className="kb-card px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="flex items-center gap-2.5 min-w-0 flex-wrap">
                  {hasFilterActive ? (
                    <XCircle size={16} className="text-slate-400 shrink-0" />
                  ) : (
                    <CheckCircle2 size={16} className="text-emerald-600 dark:text-emerald-400 shrink-0" />
                  )}
                  <span className="font-semibold text-slate-800 dark:text-zinc-100">
                    {hasFilterActive
                      ? (zh ? '没有匹配筛选条件的申请单' : 'No matching requests')
                      : tab === 'pending'
                        ? t.approvals.noPending
                        : (zh ? '暂无已处理的历史申请记录' : 'No processed request history yet')}
                  </span>
                  {hasBaseScopeFilter && otherTabMatchingCount > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        if (tab === 'history') {
                          setStatusFilter('all');
                          switchApprovalTab('pending');
                        } else {
                          setPendingScope('all');
                          switchApprovalTab('history');
                        }
                      }}
                      className="kb-text-link text-xs cursor-pointer"
                    >
                      {tab === 'history'
                        ? (zh ? `待审批队列中有 ${otherTabMatchingCount} 条匹配项 →` : `${otherTabMatchingCount} matching in pending queue →`)
                        : (zh ? `已处理历史中有 ${otherTabMatchingCount} 条匹配项 →` : `${otherTabMatchingCount} matching in processed history →`)}
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {hasFilterActive ? (
                    <button className="kb-btn-secondary py-1 px-2.5 text-xs" onClick={resetApprovalFilters}>
                      {zh ? '重置筛选' : 'Reset'}
                    </button>
                  ) : tab === 'pending' ? (
                    <button className="kb-text-link text-xs cursor-pointer" onClick={() => { setQuery(''); switchApprovalTab('history'); }}>
                      {zh ? `查看申请记录 (${recentHistoryTotal}) →` : `Request History (${recentHistoryTotal}) →`}
                    </button>
                  ) : null}
                </div>
              </div>

              {!hasFilterActive && tab === 'pending' && recentHistory.length > 0 && (
                <section className="kb-card overflow-hidden">
                  <div className="px-4 py-2.5 border-b border-slate-100 dark:border-white/10 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Clock size={14} className="text-indigo-500" />
                      <h3 className="text-xs font-semibold text-slate-900 dark:text-white">
                        {zh ? '近期审批记录' : 'Recent decisions'}
                      </h3>
                      <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-white/10 text-[11px] kb-mono text-slate-600 dark:text-zinc-300">
                        {recentHistoryTotal}
                      </span>
                    </div>
                    <button type="button" onClick={() => switchApprovalTab('history')} className="kb-text-link text-xs cursor-pointer">
                      {zh ? '全部记录 →' : 'All history →'}
                    </button>
                  </div>
                  <div className="divide-y divide-slate-100 dark:divide-white/5 text-xs">
                    {recentHistory.slice(0, 6).map((r) => (
                      <div key={r.id} className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 hover:bg-slate-50/70 dark:hover:bg-white/[0.02]">
                        <div className="flex items-center gap-2.5 min-w-0 flex-wrap">
                          <span className={`inline-flex px-1.5 py-0.5 text-[10px] font-semibold rounded border ${typeBadgeTone(r)}`}>
                            {typeLabel(r)}
                          </span>
                          {tierBadge(r)}
                          <span className="font-semibold text-slate-900 dark:text-white truncate">{requestTitle(r)}</span>
                          <span className="text-slate-500 dark:text-zinc-400">· {r.spaceName || r.namespace}</span>
                        </div>
                        <div className="flex items-center gap-3 shrink-0">
                          <span className="text-slate-500 dark:text-zinc-400">
                            {r.autoApproved
                              ? (zh ? '系统自动放行' : 'Auto-approved')
                              : r.reviewedBy
                                ? `${zh ? '审批人 ' : 'By '}${memberShortName(r.reviewedBy)}`
                                : memberShortName(r.username)}
                          </span>
                          <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                            r.status === 'approved'
                              ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                              : 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300'
                          }`}>
                            {r.status === 'approved' ? t.approvals.statusApproved : r.status === 'rejected' ? t.approvals.statusRejected : r.status}
                          </span>
                          <time className="kb-mono text-[11px] text-slate-400">{compactTime(r.reviewedAt || r.createdAt)}</time>
                          <button type="button" onClick={() => setDetailTarget(r)} className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium cursor-pointer">
                            {zh ? '详情' : 'Details'}
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </div>
          ) : (
            <div className="kb-card overflow-hidden">
              {isMobile ? (
                /* Mobile card layout (<768px): single-branch render via matchMedia, keeps actions directly visible */
                <div className="divide-y divide-slate-100 dark:divide-white/5">
                  {displayedRows.map((r) => {
                    const cleanReason = formatReason(r);
                    const statusText =
                      r.status === 'approved'
                        ? t.approvals.statusApproved
                        : r.status === 'rejected'
                          ? t.approvals.statusRejected
                          : r.status === 'expired'
                            ? t.approvals.statusExpired
                            : r.status === 'executing'
                              ? (zh ? '执行中' : 'Executing')
                              : r.status === 'failed'
                                ? (zh ? '执行失败' : 'Failed')
                                : t.approvals.statusPending;
                    const timeVal = r.reviewedAt || r.createdAt;
                    return (
                      <article key={r.id} className="p-3.5 space-y-2.5 text-xs">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className={`inline-flex px-1.5 py-0.5 text-[10px] font-semibold rounded border ${typeBadgeTone(r)}`}>
                                {typeLabel(r)}
                              </span>
                              <span className="font-semibold text-slate-900 dark:text-white break-words">
                                {requestTitle(r)}
                              </span>
                            </div>
                            {cleanReason && (
                              <p className="text-slate-500 dark:text-zinc-400 break-words">{cleanReason}</p>
                            )}
                          </div>
                          <span
                            className={`shrink-0 inline-flex items-center px-2 py-0.5 text-[11px] font-medium rounded-full ${
                              r.status === 'approved'
                                ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                : r.status === 'rejected' || r.status === 'failed'
                                  ? 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                  : r.status === 'expired'
                                    ? 'bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400'
                                    : 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300'
                            }`}
                          >
                            {statusText}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-slate-500 dark:text-zinc-400">
                          <span>{r.spaceName || r.namespace}</span>
                          <span>· {memberShortName(r.username)}</span>
                          <span>· <time className="kb-mono">{compactTime(timeVal)}</time></span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 pt-1.5 border-t border-slate-100 dark:border-white/5">
                          {r.status === 'pending' && canActOn(r) ? (
                            <>
                              <button
                                type="button"
                                onClick={() => r.type === 'production_change' ? setReview(r) : openApprove(r)}
                                className="kb-btn-primary py-1 px-2.5 text-xs"
                              >
                                {r.type === 'production_change' ? (zh ? '预览审批' : 'Review') : r.type === 'release_prod' ? (zh ? '审核发布' : 'Review') : t.approvals.approveBtn}
                              </button>
                              <button
                                type="button"
                                onClick={() => { setRejectTarget(r); setRejectReason(''); }}
                                className="kb-btn-danger py-1 px-2.5 text-xs"
                              >
                                {t.approvals.rejectBtn}
                              </button>
                            </>
                          ) : null}
                          {(r.type === 'release_prod' || r.type === 'production_change') && r.status !== 'pending' && (
                            <a className="kb-btn-secondary py-1 px-2.5 text-xs" href={'#/spaces/' + r.spaceId}>
                              {zh ? '空间' : 'Space'}
                            </a>
                          )}
                          <button
                            type="button"
                            onClick={() => setDetailTarget(r)}
                            className="kb-btn-secondary py-1 px-2.5 text-xs"
                          >
                            {zh ? '详情' : 'Details'}
                          </button>
                        </div>
                      </article>
                    );
                  })}
                </div>
              ) : (
                <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200/80 dark:border-white/10 bg-slate-50/80 dark:bg-zinc-900/80 text-[11px] font-semibold text-slate-500 dark:text-zinc-400 whitespace-nowrap">
                      <th className="py-2 pl-4 pr-2.5">{zh ? '类型' : 'Type'}</th>
                      <th className="py-2 px-2.5">{zh ? '申请事项' : 'Request'}</th>
                      <th className="py-2 px-2.5">{zh ? '目标空间' : 'Space'}</th>
                      <th className="py-2 px-2.5">{zh ? '申请人' : 'Applicant'}</th>
                      <th className="py-2 px-2.5">{zh ? '审批人' : 'Reviewer'}</th>
                      <th className="py-2 px-2.5">{zh ? '状态' : 'Status'}</th>
                      <th className="py-2 px-2.5">{zh ? '时间' : 'Time'}</th>
                      <th className="py-2 pl-2.5 pr-4 text-right">{zh ? '操作' : 'Actions'}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-white/5">
                    {displayedRows
                      .map((r) => {
                      const cleanReason = formatReason(r);
                      const statusText =
                        r.status === 'approved'
                          ? t.approvals.statusApproved
                          : r.status === 'rejected'
                            ? t.approvals.statusRejected
                            : r.status === 'expired'
                              ? t.approvals.statusExpired
                              : r.status === 'executing'
                                ? (zh ? '执行中' : 'Executing')
                                : r.status === 'failed'
                                  ? (zh ? '执行失败' : 'Failed')
                                  : t.approvals.statusPending;
                      const timeVal = r.reviewedAt || r.createdAt;
                      return (
                        <tr key={r.id} className="h-10 align-middle hover:bg-slate-50/80 dark:hover:bg-white/[0.025] transition-colors whitespace-nowrap">
                          {/* Col 1: Type */}
                          <td className="py-2 pl-4 pr-2.5">
                            <span className={`inline-flex px-1.5 py-0.5 text-[10px] font-semibold rounded border ${typeBadgeTone(r)}`}>
                              {typeLabel(r)}
                            </span>
                          </td>

                          {/* Col 2: Request Title + inline subtle reason */}
                          <td className="py-2 px-2.5 max-w-[300px] truncate" title={[requestTitle(r), cleanReason, r.rejectReason && `驳回：${r.rejectReason}`, r.id].filter(Boolean).join(' · ')}>
                            <span className="font-semibold text-slate-900 dark:text-white">{requestTitle(r)}</span>
                            {cleanReason && (
                              <span className="text-slate-400 dark:text-zinc-500 ml-2">{cleanReason}</span>
                            )}
                          </td>

                          {/* Col 3: Target Space */}
                          <td className="py-2 px-2.5 text-slate-700 dark:text-zinc-200 max-w-[140px] truncate" title={`${r.clusterName || r.clusterId} · ns/${r.namespace}`}>
                            {r.spaceName || r.namespace}
                          </td>

                          {/* Col 4: Applicant */}
                          <td className="py-2 px-2.5 font-medium text-slate-800 dark:text-zinc-100 max-w-[115px] truncate" title={`${formatMemberLabel(r.username, memberNames)} · ${formatTime(r.createdAt)}`}>
                            {memberShortName(r.username)}
                          </td>

                          {/* Col 5: Reviewer */}
                          <td className="py-2 px-2.5 max-w-[140px] truncate" title={r.reviewedBy ? `${formatMemberLabel(r.reviewedBy, memberNames)}${r.reviewedAt ? ' · ' + formatTime(r.reviewedAt) : ''}` : ''}>
                            {r.status === 'pending' ? (
                              <span className="text-slate-400 dark:text-zinc-500">
                                {isProdProtectedRequest(r) ? (zh ? '待管理员/运维' : 'Admin/Ops') : (zh ? '待负责人审批' : 'Lead/Admin')}
                              </span>
                            ) : r.autoApproved ? (
                              <span className="text-emerald-700 dark:text-emerald-300 font-medium">{zh ? '系统自动放行' : 'Auto-approved'}</span>
                            ) : r.reviewedBy ? (
                              <span className="font-medium text-slate-800 dark:text-zinc-100">{memberShortName(r.reviewedBy)}</span>
                            ) : (
                              <span className="text-slate-400">—</span>
                            )}
                          </td>

                          {/* Col 6: Status */}
                          <td className="py-2 px-2.5" title={r.rejectReason || r.claimName || r.accessUrl || ''}>
                            <span
                              className={`inline-flex items-center px-2 py-0.5 text-[11px] font-medium rounded-full ${
                                r.status === 'approved'
                                  ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                  : r.status === 'rejected' || r.status === 'failed'
                                    ? 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                    : r.status === 'expired'
                                      ? 'bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400'
                                      : 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300'
                              }`}
                            >
                              {statusText}
                            </span>
                          </td>

                          {/* Col 7: Time */}
                          <td className="py-2 px-2.5">
                            <time className="kb-mono text-[11px] text-slate-500 dark:text-zinc-400" title={formatTime(timeVal)}>
                              {compactTime(timeVal)}
                            </time>
                          </td>

                          {/* Col 8: Actions */}
                          <td className="py-2 pl-2.5 pr-4 text-right">
                            {r.status === 'pending' ? (
                              canActOn(r) ? (
                                <div className="inline-flex items-center gap-1.5">
                                  <button
                                    onClick={() => r.type === 'production_change' ? setReview(r) : openApprove(r)}
                                    className="kb-btn-primary py-1 px-2 text-[11px]"
                                  >
                                    {r.type === 'production_change' ? (zh ? '预览审批' : 'Review') : r.type === 'release_prod' ? (zh ? '审核发布' : 'Review') : t.approvals.approveBtn}
                                  </button>
                                  <button
                                    onClick={() => { setRejectTarget(r); setRejectReason(''); }}
                                    className="kb-btn-danger py-1 px-2 text-[11px]"
                                  >
                                    {t.approvals.rejectBtn}
                                  </button>
                                </div>
                              ) : (
                                <button type="button" onClick={() => setDetailTarget(r)} className="text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer font-medium">
                                  {zh ? '详情' : 'Details'}
                                </button>
                              )
                            ) : (
                              <div className="inline-flex items-center gap-2.5">
                                {(r.type === 'release_prod' || r.type === 'production_change') && (
                                  <a className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium" href={'#/spaces/' + r.spaceId}>
                                    {zh ? '空间' : 'Space'}
                                  </a>
                                )}
                                {r.status === 'approved' && ['storage', 'route', 'nodeport'].includes(r.type) && canExecute && (
                                  <a
                                    className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium"
                                    href={'#/pools/' + (r.type === 'storage' ? 'storage' : 'routes') + '?space=' + encodeURIComponent(r.spaceId) + '&resource=' + encodeURIComponent(r.claimName || r.resourceName || r.volumeName || '')}
                                  >
                                    {zh ? '资源' : 'Check'}
                                  </a>
                                )}
                                <button
                                  type="button"
                                  onClick={() => setDetailTarget(r)}
                                  className="text-slate-600 dark:text-zinc-300 hover:text-indigo-600 dark:hover:text-indigo-300 hover:underline cursor-pointer font-medium"
                                >
                                  {zh ? '详情' : 'Details'}
                                </button>
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              )}
              <PaginationBar
                page={approvalPage}
                totalItems={totalMatchedCount}
                pageSize={APPROVAL_PAGE_SIZE}
                onPageChange={setApprovalPage}
                zh={zh}
              />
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

      {/* Approval Detail & Timeline Modal */}
      {detailTarget && (
        <div
          className="fixed inset-0 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4"
          onClick={(e) => { if (e.target === e.currentTarget) setDetailTarget(null); }}
        >
          <section role="dialog" aria-modal="true" aria-label={zh ? '审批单详情' : 'Request details'} className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-xl max-h-[85vh] overflow-y-auto p-5 space-y-4 shadow-2xl">
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-1 min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className={`px-2 py-0.5 text-[11px] font-semibold rounded border ${typeBadgeTone(detailTarget)}`}>
                    {typeLabel(detailTarget)}
                  </span>
                  <span className="font-semibold text-base text-slate-900 dark:text-white break-words">
                    {requestTitle(detailTarget)}
                  </span>
                </div>
                <p className="text-xs text-slate-400 dark:text-zinc-500 kb-mono">{detailTarget.id}</p>
              </div>
              <button aria-label={t.common.close} type="button" onClick={() => setDetailTarget(null)} className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer shrink-0">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs bg-slate-50 dark:bg-zinc-950/60 border border-slate-200/80 dark:border-white/10 rounded-xl p-3.5">
              <div>
                <div className="text-slate-400 dark:text-zinc-500">{zh ? '申请人' : 'Applicant'}</div>
                <div className="font-semibold text-slate-900 dark:text-white mt-0.5">{formatMemberLabel(detailTarget.username, memberNames)}</div>
                <div className="text-[11px] text-slate-400 kb-mono mt-0.5">{formatTime(detailTarget.createdAt)}</div>
              </div>
              <div>
                <div className="text-slate-400 dark:text-zinc-500">{zh ? '审批人 / 方式' : 'Reviewer / Mode'}</div>
                <div className="font-semibold text-slate-900 dark:text-white mt-0.5">
                  {detailTarget.status === 'pending'
                    ? (zh ? '等待审批' : 'Pending review')
                    : detailTarget.autoApproved
                      ? (zh ? '系统自动放行' : 'Automatic approval')
                      : detailTarget.reviewedBy
                        ? formatMemberLabel(detailTarget.reviewedBy, memberNames)
                        : '—'}
                </div>
                {detailTarget.reviewedAt && <div className="text-[11px] text-slate-400 kb-mono mt-0.5">{formatTime(detailTarget.reviewedAt)}</div>}
              </div>
              <div>
                <div className="text-slate-400 dark:text-zinc-500">{zh ? '目标集群与空间' : 'Cluster & Space'}</div>
                <div className="font-medium text-slate-800 dark:text-zinc-200 mt-0.5">
                  {detailTarget.clusterName || detailTarget.clusterId} · {detailTarget.spaceName || detailTarget.namespace}
                </div>
                <div className="text-[11px] text-slate-400 kb-mono mt-0.5">ns/{detailTarget.namespace}</div>
              </div>
              <div>
                <div className="text-slate-400 dark:text-zinc-500">{zh ? '交付结果' : 'Delivery result'}</div>
                <div className="font-medium text-slate-800 dark:text-zinc-200 mt-0.5 break-all">
                  {[
                    detailTarget.claimName && `PVC: ${detailTarget.claimName}`,
                    detailTarget.resourceName && detailTarget.resourceName !== detailTarget.claimName && detailTarget.resourceName,
                    detailTarget.allocatedHost,
                    detailTarget.allocatedPort && `Port: ${detailTarget.allocatedPort}`,
                    detailTarget.accessUrl,
                  ].filter(Boolean).join(' · ') || (zh ? '无资源回执（审批通过不代表运行健康，请在空间核对）' : 'No resource receipt recorded')}
                </div>
              </div>
            </div>

            {formatReason(detailTarget) && (
              <div className="text-xs space-y-1">
                <div className="text-slate-400 dark:text-zinc-500 font-medium">{zh ? '申请理由' : 'Request reason'}</div>
                <p className="text-slate-700 dark:text-zinc-200 leading-relaxed">{formatReason(detailTarget)}</p>
              </div>
            )}

            {detailTarget.rejectReason && (
              <div className="text-xs rounded-xl bg-rose-50 dark:bg-rose-500/10 border border-rose-200/80 dark:border-rose-400/25 p-3 text-rose-700 dark:text-rose-300">
                <strong>{zh ? '驳回原因：' : 'Rejection reason: '}</strong>{detailTarget.rejectReason}
              </div>
            )}

            {detailTarget.executionReason && (
              <div className="text-xs text-slate-600 dark:text-zinc-300">
                <strong>{zh ? '执行说明：' : 'Execution note: '}</strong>{detailTarget.executionReason}
              </div>
            )}

            <div className="space-y-2">
              <div className="text-xs font-semibold text-slate-700 dark:text-zinc-200">{zh ? '处理时间线' : 'Timeline'}</div>
              <ol className="border-l-2 border-indigo-200 dark:border-indigo-500/40 pl-3.5 space-y-2 text-xs text-slate-600 dark:text-zinc-300">
                <li>
                  <span className="kb-mono text-slate-400">{formatTime(detailTarget.createdAt)}</span> ·{' '}
                  <strong>{formatMemberLabel(detailTarget.username, memberNames)}</strong> {zh ? '提交申请' : 'submitted request'}
                </li>
                {detailTarget.reviewedAt && (
                  <li>
                    <span className="kb-mono text-slate-400">{formatTime(detailTarget.reviewedAt)}</span> ·{' '}
                    <strong>{detailTarget.autoApproved ? (zh ? '系统自动放行' : 'Auto-approved') : formatMemberLabel(detailTarget.reviewedBy, memberNames)}</strong>{' '}
                    {detailTarget.status === 'rejected' ? (zh ? '驳回了申请' : 'rejected request') : (zh ? '批准了申请' : 'approved request')}
                  </li>
                )}
                {detailTarget.status === 'expired' && (
                  <li>
                    <span className="kb-mono text-slate-400">{detailTarget.expiresAt ? formatTime(detailTarget.expiresAt) : '—'}</span> ·{' '}
                    {zh ? '临时访问租约已到期' : 'Temporary lease expired'}
                  </li>
                )}
              </ol>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-100 dark:border-white/10">
              <div className="flex flex-wrap items-center gap-3 text-xs">
                {detailTarget.spaceId && (
                  <button
                    type="button"
                    className="text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer font-medium"
                    onClick={() => { const t = detailTarget; setDetailTarget(null); setAuditTarget(t); }}
                  >
                    {zh ? '查看同空间操作记录 →' : 'View space operations →'}
                  </button>
                )}
                {detailTarget.spaceId && (
                  <a href={'#/spaces/' + detailTarget.spaceId} className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium">
                    {zh ? '进入项目空间' : 'Open Space'}
                  </a>
                )}
              </div>
              <button type="button" onClick={() => setDetailTarget(null)} className="kb-btn-secondary py-1.5 px-3 text-xs">
                {t.common.close}
              </button>
            </div>
          </section>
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
        <div
          className={`fixed inset-0 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm ${prodDiffModalOpen ? 'z-40' : 'z-50'} flex items-center justify-center p-4`}
          onClick={(e) => {
            if (e.target === e.currentTarget && !submitting) closeApproveModal();
          }}
        >
          <form
            role="dialog"
            aria-modal="true"
            aria-label={approveTarget.type === 'release_prod' ? (zh ? '确认生产发布' : 'Confirm production release') : t.approvals.approveTitle}
            onSubmit={handleConfirmApprove}
            className={`bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full ${
              approveTarget.type === 'release_prod' ? 'max-w-xl max-h-[86vh] flex flex-col overflow-hidden' : 'max-w-md p-5 space-y-4'
            } shadow-2xl`}
          >
            {approveTarget.type === 'release_prod' ? (
              <>
                <div className="px-5 py-4 border-b border-slate-200/80 dark:border-white/10 flex items-start justify-between gap-3 shrink-0">
                  <div className="min-w-0">
                    <h3 className="text-base font-semibold text-slate-900 dark:text-white">
                      {zh
                        ? `确认生产发布${approveTarget.releaseVersion ? ` · ${approveTarget.releaseVersion}` : ''}`
                        : `Confirm production release${approveTarget.releaseVersion ? ` · ${approveTarget.releaseVersion}` : ''}`}
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1 flex items-center flex-wrap gap-1.5">
                      <span>{approveTarget.trackName || prodPreview?.track?.name || (zh ? '生产发布通道' : 'Release track')}</span>
                      <span>·</span>
                      <span>
                        {prodPreview?.clusterName || approveTarget.clusterName || approveTarget.clusterId} /{' '}
                        {prodPreview?.targetSpaceName || approveTarget.spaceName || approveTarget.namespace}
                      </span>
                      <span className="kb-mono text-slate-400">
                        (ns/{prodPreview?.targetNamespace || approveTarget.namespace})
                      </span>
                    </p>
                  </div>
                  <button
                    aria-label={t.common.close}
                    type="button"
                    disabled={submitting}
                    onClick={closeApproveModal}
                    className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer shrink-0"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                <div className="p-5 overflow-y-auto space-y-4 text-xs">
                  {errMsg && (
                    <div role="alert" className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-400/25 rounded-xl p-2.5">
                      {errMsg}
                    </div>
                  )}

                  {/* Explicit Current Live -> Target Version Transition Card */}
                  <div className="rounded-xl bg-slate-50 dark:bg-zinc-950/70 border border-slate-200/80 dark:border-white/10 p-3.5 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <div className="flex items-center gap-1.5">
                          <span className="text-slate-400 dark:text-zinc-500">{zh ? '当前线上：' : 'Current live:'}</span>
                          {!prodPreview || prodPreview.trackState === 'loading' ? (
                            <span className="text-slate-500 dark:text-zinc-400">{zh ? '核对中…' : 'Checking…'}</span>
                          ) : prodPreview.trackState === 'ready' ? (
                            prodPreview.liveVersion ? (
                              <>
                                <span className="kb-mono font-semibold text-slate-900 dark:text-white">
                                  {prodPreview.liveVersion}
                                </span>
                                <span className="px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 text-[10px] font-medium">
                                  {zh ? '已部署' : 'Live'}
                                </span>
                              </>
                            ) : (
                              <span className="font-medium text-slate-600 dark:text-zinc-300">
                                {zh ? '尚未上线（首次投产）' : 'Not live (first deploy)'}
                              </span>
                            )
                          ) : (
                            <span className="font-medium text-amber-700 dark:text-amber-300">
                              {zh ? '未知（未能读取发布通道）' : 'Unknown (track unavailable)'}
                            </span>
                          )}
                        </div>

                        <ArrowRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />

                        <div className="flex items-center gap-1.5">
                          <span className="text-slate-400 dark:text-zinc-500">{zh ? '目标版本：' : 'Target:'}</span>
                          <span className="kb-mono font-semibold text-indigo-700 dark:text-indigo-300">
                            {approveTarget.releaseVersion || prodPreview?.targetRelease?.version || '—'}
                          </span>
                          <span className="px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-200/70 dark:border-amber-400/25 text-[10px] font-medium">
                            {isProdApproveRollback ? (zh ? '待批回滚' : 'Pending rollback') : (zh ? '待审批' : 'Pending approval')}
                          </span>
                        </div>
                      </div>

                      {prodPreview?.failedVersion && (
                        <span className="px-1.5 py-0.5 rounded bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-200/70 dark:border-rose-400/25 text-[10px] font-medium kb-mono">
                          {zh ? `最新失败 ${prodPreview.failedVersion}` : `Latest failed ${prodPreview.failedVersion}`}
                        </span>
                      )}
                    </div>

                    <div className="pt-2 border-t border-slate-200/60 dark:border-white/10 space-y-1 text-slate-600 dark:text-zinc-300">
                      <div>
                        <span className="text-slate-400 dark:text-zinc-500">{zh ? '申请人与说明：' : 'Applicant & reason: '}</span>
                        <strong className="text-slate-800 dark:text-zinc-100">{formatMemberLabel(approveTarget.username, memberNames)}</strong>
                        {formatReason(approveTarget) ? ` · ${formatReason(approveTarget)}` : ''}
                      </div>
                      {prodPreview?.targetRelease?.notes && (
                        <div>
                          <span className="text-slate-400 dark:text-zinc-500">{zh ? '版本说明：' : 'Release notes: '}</span>
                          <span>{prodPreview.targetRelease.notes}</span>
                        </div>
                      )}
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {(prodPreview?.targetRelease?.testVerifiedAt || prodPreview?.targetRelease?.testStatus === 'verified') && (
                            <span className="px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 text-[10px] font-medium">
                              {zh ? '测试已验收' : 'QA verified'}
                            </span>
                          )}
                          {prodPreview?.targetRelease?.hasMigration && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 text-[10px] font-medium">
                              {zh ? '含迁移 Job' : 'Includes migration Job'}
                            </span>
                          )}
                        </div>
                        <a
                          className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium"
                          href={
                            prodPreview?.track?.id
                              ? '#/releases?track=' + encodeURIComponent(prodPreview.track.id)
                              : '#/releases'
                          }
                        >
                          {zh ? '查看版本与验收记录 →' : 'Review version & acceptance →'}
                        </a>
                      </div>
                    </div>
                  </div>

                  {prodPreview?.targetRelease?.prodStatus === 'failed' && prodPreview.targetRelease.prodStatusReason && (
                    <div className="rounded-xl bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-400/25 px-3 py-2.5 text-xs text-rose-700 dark:text-rose-300 space-y-1">
                      <div className="font-medium">{zh ? '上次部署失败原因' : 'Previous deployment failure reason'}</div>
                      <p className="break-words whitespace-pre-wrap">
                        {sanitizeDisplayReason(prodPreview.targetRelease.prodStatusReason)}
                      </p>
                    </div>
                  )}

                  {prodPreview && !prodPreview.loading && (
                    <QuotaCheckNotice quotaCheck={prodPreview.quotaCheck} zh={zh} />
                  )}

                  {/* Component Change Summary & YAML Diff Entry (aligned with ReleaseActionModal) */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <div className="text-slate-600 dark:text-zinc-300 font-medium">
                        {!prodPreview || prodPreview.loading
                          ? (zh ? '正在对比目标环境…' : 'Comparing target…')
                          : prodPreview.diffError
                            ? (zh ? '变更差异预览不可用' : 'Change preview unavailable')
                            : zh
                              ? `变更影响：${prodChanged.length} 项变更${prodUntouchedCount > 0 ? ` · ${prodUntouchedCount} 项无变化跳过` : ''}`
                              : `Impact: ${prodChanged.length} changed${prodUntouchedCount > 0 ? ` · ${prodUntouchedCount} unchanged` : ''}`}
                      </div>
                      {prodPreview && !prodPreview.loading && prodPreview.diffs.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setProdDiffModalOpen(true)}
                          className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                        >
                          <FileDiff className="w-3.5 h-3.5" />
                          {zh ? 'YAML 差异' : 'YAML diff'}
                        </button>
                      )}
                    </div>

                    {prodPreview && !prodPreview.loading && prodChanged.length > 6 && (
                      <div className="relative">
                        <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <input
                          type="search"
                          value={prodDiffFilter}
                          onChange={(e) => setProdDiffFilter(e.target.value)}
                          placeholder={zh ? `筛选 ${prodChanged.length} 项变更组件…` : `Filter ${prodChanged.length} changed components…`}
                          className="kb-input !pl-8 py-1.5 text-xs"
                        />
                      </div>
                    )}

                    {!prodPreview || prodPreview.loading ? (
                      <div className="rounded-xl border border-slate-200/80 dark:border-white/10 py-5 flex items-center justify-center gap-2 text-xs text-slate-500">
                        <Loader2 className="w-4 h-4 animate-spin text-indigo-500" />
                        {zh ? '正在识别变更组件…' : 'Calculating diff…'}
                      </div>
                    ) : prodPreview.diffError ? (
                      <div className="rounded-xl border border-amber-200 dark:border-amber-500/30 bg-amber-50/70 dark:bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-200">
                        {prodPreview.diffError}
                      </div>
                    ) : prodChanged.length === 0 ? (
                      <div className="rounded-xl border border-slate-200/80 dark:border-white/10 bg-slate-50/70 dark:bg-white/[0.02] px-3.5 py-3 text-xs text-slate-600 dark:text-zinc-300 flex items-center gap-2">
                        <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
                        <span>
                          {zh
                            ? `目标环境配置已与 ${approveTarget.releaseVersion || prodPreview.targetRelease?.version || '目标版本'} 一致（共 ${prodPreview.diffs.length} 项资源无差异），批准后将更新发布记录。`
                            : `Target space already matches ${approveTarget.releaseVersion || prodPreview.targetRelease?.version || 'target release'} (${prodPreview.diffs.length} resources checked).`}
                        </span>
                      </div>
                    ) : (
                      <div className="rounded-xl border border-slate-200/80 dark:border-white/10 overflow-hidden max-h-52 overflow-y-auto divide-y divide-slate-100 dark:divide-white/5">
                        {prodVisibleChanged.map((item) => (
                          <div key={item.resource} className="px-3.5 py-2 flex items-center justify-between gap-3 text-xs">
                            <div className="flex items-center gap-2 min-w-0">
                              <span
                                className={`px-1.5 py-0.5 rounded text-[11px] font-medium shrink-0 ${
                                  item.action === 'create'
                                    ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'
                                    : isProdApproveRollback
                                      ? 'bg-amber-50 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300'
                                      : 'bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300'
                                }`}
                              >
                                {item.badge}
                              </span>
                              <span className="font-semibold text-slate-900 dark:text-white truncate">{item.name}</span>
                              <span className="text-[11px] text-slate-400 shrink-0">{item.kind}</span>
                            </div>
                            <span className="kb-mono text-[11px] text-slate-500 dark:text-zinc-400 truncate max-w-[240px]" title={item.detail}>
                              {item.detail}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <p className="text-[11px] text-slate-500 dark:text-zinc-400 flex items-center gap-1.5">
                    <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                    {zh
                      ? '执行前自动保存当前配置快照；批准后立即下发应用配置（不影响 PVC 数据），完成后请核对实例与业务访问。'
                      : 'Auto-snapshots current config before applying. Approval deploys immediately without touching PVC data.'}
                  </p>
                </div>

                <div className="px-5 py-3.5 border-t border-slate-200/80 dark:border-white/10 bg-slate-50/70 dark:bg-zinc-950/40 flex items-center justify-between gap-2 shrink-0">
                  <div>
                    {approveTarget.status === 'pending' && (
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={() => {
                          const target = approveTarget;
                          closeApproveModal();
                          setRejectTarget(target);
                          setRejectReason('');
                        }}
                        className="kb-btn-secondary !text-rose-600 dark:!text-rose-400 border-rose-200 dark:border-rose-500/30 hover:bg-rose-50 dark:hover:bg-rose-500/10"
                      >
                        {t.approvals.rejectBtn}
                      </button>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <button type="button" disabled={submitting} onClick={closeApproveModal} className="kb-btn-secondary">
                      {t.common.cancel}
                    </button>
                    <button
                      type="submit"
                      disabled={submitting || Boolean(prodPreview?.loading) || prodBlockedByQuota}
                      className="kb-btn-primary disabled:opacity-50"
                    >
                      {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                      {zh ? '批准并发布' : 'Approve release'}
                    </button>
                  </div>
                </div>
              </>
            ) : (
              <>
                <div className="flex items-center justify-between">
                  <h3 className="text-base font-semibold text-slate-900 dark:text-white">{t.approvals.approveTitle}</h3>
                  <button aria-label={t.common.close} type="button" onClick={closeApproveModal} className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer">
                    <X className="w-4 h-4" />
                  </button>
                </div>
                {errMsg && <div className="text-xs text-rose-600 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 rounded-xl p-2.5">{errMsg}</div>}
                <div className="text-xs text-slate-600 dark:text-zinc-300 bg-slate-50 dark:bg-zinc-950/70 border border-slate-200/80 dark:border-white/10 rounded-xl p-3 space-y-1">
                  <div><strong>{typeLabel(approveTarget)}</strong> · {approveTarget.spaceName} (ns/{approveTarget.namespace})</div>
                  <div>{approveTarget.reason}</div>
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
                  <button type="button" onClick={closeApproveModal} className="kb-btn-secondary">{t.common.cancel}</button>
                  <button type="submit" disabled={submitting} className="kb-btn-primary">{t.approvals.confirmApprove}</button>
                </div>
              </>
            )}
          </form>
        </div>
      )}

      {prodDiffModalOpen && approveTarget?.type === 'release_prod' && prodPreview && (
        <ReleaseDiffModal
          release={
            prodPreview.targetRelease || {
              id: approveTarget.releaseId || approveTarget.id,
              trackId: prodPreview.track?.id || '',
              version: approveTarget.releaseVersion || '—',
              hasMigration: false,
              currentStage: 'prod',
              testStatus: 'pending',
              prodStatus: 'approval_pending',
              createdBy: approveTarget.username,
              createdAt: approveTarget.createdAt,
              updatedAt: approveTarget.createdAt,
            }
          }
          stage="prod"
          stageLabel={formatEnvLabel(prodPreview.track?.prodEnv || 'prod', zh)}
          targetSpaceName={prodPreview.targetSpaceName || approveTarget.spaceName || ''}
          targetNamespace={prodPreview.targetNamespace || approveTarget.namespace || ''}
          clusterName={prodPreview.clusterName || approveTarget.clusterName || approveTarget.clusterId}
          diffs={prodPreview.diffs}
          zh={zh}
          onClose={() => setProdDiffModalOpen(false)}
        />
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
