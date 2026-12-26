import { auditOutcome, parseAuditHoursParam } from './workbench';
import { verbLabels, resourceLabels, shortLabel } from './auditLabels';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, ShieldAlert, CircleCheck, CircleAlert, Clock3, X, Download } from 'lucide-react';
import { api, AuditEvent, AuditTaskDetail, Space, KubeconfigToken, Member } from '../api';
import { useI18n } from '../i18n';
import { formatMemberLabel } from '../memberDisplay';
import { PaginationBar } from './ui/PaginationBar';

interface Props {
  selectedClusterId: string;
  memberNames?: Record<string, string>;
  initialSpaces?: Space[];
  initialMembers?: Member[];
  initialSpaceId?: string;
  initialEvent?: string;
  initialDenied?: boolean;
  initialHours?: string;
}

type ActionGroup = 'all' | 'mutate' | 'delete' | 'ops' | 'debug' | 'mcp';
type ResultFilter = 'all' | 'denied' | 'failed';
type SourceFilter = 'all' | 'ai' | 'proxy' | 'mcp' | 'console';
type TimeRange = 'all' | '24' | '168' | '720';

const ACTION_GROUP_VERBS: Record<Exclude<ActionGroup, 'all'>, string[]> = {
  mutate: ['create', 'update', 'patch'],
  delete: ['delete'],
  ops: ['approve', 'reject', 'restart', 'scale', 'restore', 'verify_service'],
  debug: ['exec', 'portforward'],
  mcp: ['call'],
};

const safeReason = (event: AuditEvent, zh: boolean) => {
  const reason = event.detail?.trim();
  if (!reason) return '';
  if (event.denied) {
    if (/production lock|is frozen|生产锁|限制直接写入/i.test(reason)) {
      return zh ? '生产空间限制直接写入，请从版本发布申请变更' : 'Direct production changes restricted';
    }
    if (/deleting stateful resource/i.test(reason)) {
      return zh ? '禁止直接删除有状态资源' : 'Stateful resource deletion restricted';
    }
    if (/persistentvolumeclaim|\bpvc\b|managed storage|存储卷/i.test(reason)) {
      return zh ? '请先申请存储卷，获批后再挂载' : 'Request storage volume first';
    }
    if (/external route|external exposure|managed gateway route|nodeport|loadbalancer|对外访问/i.test(reason)) {
      return zh ? '禁止直接开放外部访问，请先申请入口' : 'Direct external exposure restricted';
    }
    if (/invalid task identifier/i.test(reason)) {
      return zh ? '任务标识格式无效' : 'Invalid task ID format';
    }
    if (/disabled for this grant/i.test(reason)) {
      return zh ? '当前授权不允许此操作' : 'Operation not allowed by this grant';
    }
    if (/access (scoped|restricted) to/i.test(reason)) {
      return zh ? '操作超出授权空间范围' : 'Outside granted namespace';
    }
    if (/secret vault guard/i.test(reason)) {
      return zh ? '禁止直接读写密钥明文' : 'Plaintext secret access restricted';
    }
  }
  if (event.isExec || event.verb === 'exec' || event.subresource === 'exec' || event.subresource === 'attach') {
    return zh ? '已隐藏容器内命令原文' : 'Command text hidden';
  }
  const plain = reason.replace(/^(\d{1,6})\/(\d{1,6}) · /, zh ? '已应用 $1/$2 项 · ' : 'Applied $1/$2 · ');
  if (
    /localhost|(?:\d{1,3}\.){3}\d{1,3}|[a-z0-9_-]{48,}/i.test(plain) ||
    /password|passwd|secret|token|credential|api[ _-]?key|authorization|bearer|cookie|口令|密码|令牌|密钥|凭据|命令|脚本/i.test(plain) ||
    /\b(?:kubectl|curl|wget|bash|sh|sudo|exec|command|docker|powershell|ssh|env|echo|printenv|printf|cat|eval)\b|--\w/i.test(plain) ||
    !/^[\p{L}\p{N} ._,，。；：！？、（）()·→!%/:@#+-]{1,180}$/u.test(plain)
  ) return zh ? '敏感详情已隐藏' : 'Sensitive details hidden';
  return plain;
};

const resultLabel = (event: AuditEvent, zh: boolean) => {
  if (event.denied) return zh ? '已拦截' : 'Blocked';
  if (event.source === 'mcp' || event.verb === 'verify_service') return auditOutcome(event, zh).label;
  if (event.source === 'console') {
    if (event.verb === 'approve') return zh ? '已批准' : 'Approved';
    if (event.verb === 'reject') return zh ? '已驳回' : 'Rejected';
    if (event.statusCode === 202) return zh ? '已受理' : 'Accepted';
    if (event.statusCode === 200) return zh ? '已执行' : 'Executed';
    if (event.statusCode >= 500) return zh ? '执行失败' : 'Failed';
  }
  if (event.statusCode >= 400) return zh ? '失败' : 'Failed';
  if (event.statusCode >= 200 && event.statusCode < 300) return zh ? '成功' : 'Succeeded';
  return zh ? '已记录' : 'Recorded';
};

const verbTone = (verb: string) => {
  if (verb === 'delete' || verb === 'reject') return 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300';
  if (verb === 'approve') return 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300';
  if (verb === 'create') return 'bg-sky-50 dark:bg-sky-500/15 text-sky-700 dark:text-sky-300';
  if (verb === 'update' || verb === 'patch') return 'bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300';
  if (['restart', 'scale', 'restore', 'verify_service'].includes(verb)) return 'bg-purple-50 dark:bg-purple-500/15 text-purple-700 dark:text-purple-300';
  if (verb === 'call') return 'bg-cyan-50 dark:bg-cyan-500/15 text-cyan-700 dark:text-cyan-300';
  return 'bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-300';
};

const isApprovalRequestId = (reqId?: string) => Boolean(reqId && /^(req|op)-/i.test(reqId));

export const AuditView: React.FC<Props> = ({ selectedClusterId, memberNames, initialSpaces, initialMembers, initialSpaceId = '', initialDenied = false, initialHours, initialEvent }) => {
  const { lang } = useI18n();
  const zh = lang === 'zh';
  const [focus, setFocus] = useState(initialEvent);
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [summaryCounts, setSummaryCounts] = useState<{
    ready: boolean;
    all: number;
    denied: number;
    failed: number;
  }>({ ready: false, all: 0, denied: 0, failed: 0 });
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [tokens, setTokens] = useState<KubeconfigToken[]>([]);

  const [timeRange, setTimeRange] = useState<TimeRange>(() => parseAuditHoursParam(initialHours));
  const [spaceId, setSpaceId] = useState(initialSpaceId);
  const [username, setUsername] = useState('');
  const [debouncedUsername, setDebouncedUsername] = useState('');
  const [actionGroup, setActionGroup] = useState<ActionGroup>('all');
  const [resultFilter, setResultFilter] = useState<ResultFilter>(initialDenied ? 'denied' : 'all');
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');

  const [tokenId, setTokenId] = useState('');
  const [taskId, setTaskId] = useState('');
  const [debouncedTaskId, setDebouncedTaskId] = useState('');

  const [actorDropdownOpen, setActorDropdownOpen] = useState(false);
  const actorBoxRef = useRef<HTMLDivElement | null>(null);
  const [resetVersion, setResetVersion] = useState(0);
  const previousCluster = useRef(selectedClusterId);

  const [selectedEvent, setSelectedEvent] = useState<AuditEvent | null>(null);
  const [detail, setDetail] = useState<AuditTaskDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState('');
  const [detailOpen, setDetailOpen] = useState(false);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const generation = useRef(0);
  const summaryCacheRef = useRef<{ key: string; counts: { ready: boolean; all: number; denied: number; failed: number } } | null>(null);
  const [auditPage, setAuditPage] = useState(1);
  const [serverTotal, setServerTotal] = useState<number | null>(null);
  const AUDIT_PAGE_SIZE = 50;
  const detailGen = useRef(0);

  const actorNames = useMemo(() => {
    const merged: Record<string, string> = { ...(memberNames || {}) };
    for (const m of members) {
      if (!m.username) continue;
      let dn = (m.displayName || '').trim();
      if (zh && dn === 'Platform Admin') dn = '平台管理员';
      if (!zh && dn === '平台管理员') dn = 'Platform Admin';
      merged[m.username] = dn || m.username;
    }
    return merged;
  }, [memberNames, members, zh]);

  const actorShortName = (user?: string) => {
    if (!user) return '—';
    return actorNames[user] || user;
  };

  const actorSuggestions = useMemo(() => {
    const q = username.trim().toLowerCase();
    const seen = new Set<string>();
    const list: Array<{ username: string; displayName: string }> = [];
    for (const m of members) {
      if (!m.username || seen.has(m.username)) continue;
      seen.add(m.username);
      const dn = actorNames[m.username] || m.username;
      if (!q || dn.toLowerCase().includes(q) || m.username.toLowerCase().includes(q)) {
        list.push({ username: m.username, displayName: dn });
      }
    }
    for (const ev of events) {
      if (!ev.username || seen.has(ev.username)) continue;
      seen.add(ev.username);
      const dn = actorNames[ev.username] || ev.username;
      if (!q || dn.toLowerCase().includes(q) || ev.username.toLowerCase().includes(q)) {
        list.push({ username: ev.username, displayName: dn });
      }
    }
    return list.slice(0, 8);
  }, [members, events, actorNames, username]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedUsername(username.trim()), 260);
    return () => window.clearTimeout(timer);
  }, [username]);

  useEffect(() => {
    const trimmed = taskId.trim();
    const valid = !trimmed || /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(trimmed);
    const timer = window.setTimeout(() => setDebouncedTaskId(valid ? trimmed : ''), 260);
    return () => window.clearTimeout(timer);
  }, [taskId]);

  const buildBaseFilters = (overrideUsername?: string) => ({
    clusterId: selectedClusterId || undefined,
    spaceId: spaceId || undefined,
    tokenId: tokenId || undefined,
    taskId: debouncedTaskId || undefined,
    username: (overrideUsername !== undefined ? overrideUsername.trim() : debouncedUsername) || undefined,
    verbs: actionGroup === 'all' ? undefined : ACTION_GROUP_VERBS[actionGroup],
    source: sourceFilter === 'all' ? undefined : sourceFilter,
    hours: timeRange === 'all' ? undefined : Number(timeRange),
  });

  const buildFilters = (overrideUsername?: string) => ({
    ...buildBaseFilters(overrideUsername),
    onlyDenied: resultFilter === 'denied',
    onlyFailed: resultFilter === 'failed',
  });

  const load = async (overrideUsername?: string, forceSummaryRefresh = false, targetPage = 1) => {
    const seq = ++generation.current;
    setLoading(true);
    setError('');
    try {
      const baseFilters = buildBaseFilters(overrideUsername);
      const baseKey = JSON.stringify(baseFilters);
      const fullFilters = buildFilters(overrideUsername);
      const cachedSummary =
        !forceSummaryRefresh && summaryCacheRef.current?.key === baseKey
          ? summaryCacheRef.current.counts
          : null;
      const pageOpts = { limit: AUDIT_PAGE_SIZE, page: targetPage, includeTotal: true };
      const countOpts = { limit: 1, page: 1, includeTotal: true };
      const extractTotal = (res: { items?: AuditEvent[]; total?: number } | null) =>
        res ? (typeof res.total === 'number' ? res.total : (res.items || []).length) : 0;

      if (resultFilter !== 'all') {
        const [result, summaryResult] = await Promise.all([
          api.listAudit({ ...fullFilters, ...pageOpts }),
          cachedSummary ? Promise.resolve(null) : api.listAudit({ ...baseFilters, ...countOpts }).catch(() => null),
        ]);
        const items = result.items || [];
        const hasServerTotal = typeof result.total === 'number';
        const activeCount = hasServerTotal ? result.total! : items.length;
        let nextCounts = cachedSummary || {
          ready: false,
          all: 0,
          denied: resultFilter === 'denied' ? activeCount : 0,
          failed: resultFilter === 'failed' ? activeCount : 0,
        };
        if (!cachedSummary && summaryResult) {
          const allTotal = extractTotal(summaryResult);
          const [deniedExtra, failedExtra] = await Promise.all([
            resultFilter === 'denied'
              ? Promise.resolve(null)
              : api.listAudit({ ...baseFilters, onlyDenied: true, ...countOpts }).catch(() => null),
            resultFilter === 'failed'
              ? Promise.resolve(null)
              : api.listAudit({ ...baseFilters, onlyFailed: true, ...countOpts }).catch(() => null),
          ]);
          const deniedLen = resultFilter === 'denied' ? activeCount : extractTotal(deniedExtra);
          const failedLen = resultFilter === 'failed' ? activeCount : extractTotal(failedExtra);
          nextCounts = {
            ready: true,
            all: allTotal,
            denied: deniedLen,
            failed: failedLen,
          };
          summaryCacheRef.current = { key: baseKey, counts: nextCounts };
        }
        if (seq === generation.current) {
          setEvents(items);
          setServerTotal(hasServerTotal ? result.total! : null);
          setAuditPage(targetPage);
          setSummaryCounts(nextCounts);
        }
      } else {
        const result = await api.listAudit({ ...fullFilters, ...pageOpts });
        const items = result.items || [];
        const hasServerTotal = typeof result.total === 'number';
        const allTotal = hasServerTotal ? result.total! : items.length;
        let nextCounts = cachedSummary;
        if (!nextCounts) {
          let deniedLen = items.filter((e) => e.denied).length;
          let failedLen = items.filter((e) => e.denied || e.statusCode >= 400).length;
          if (hasServerTotal ? allTotal > items.length : items.length >= AUDIT_PAGE_SIZE) {
            const [deniedExtra, failedExtra] = await Promise.all([
              api.listAudit({ ...baseFilters, onlyDenied: true, ...countOpts }).catch(() => null),
              api.listAudit({ ...baseFilters, onlyFailed: true, ...countOpts }).catch(() => null),
            ]);
            if (deniedExtra) deniedLen = extractTotal(deniedExtra);
            if (failedExtra) failedLen = extractTotal(failedExtra);
          }
          nextCounts = {
            ready: true,
            all: allTotal,
            denied: deniedLen,
            failed: failedLen,
          };
          summaryCacheRef.current = { key: baseKey, counts: nextCounts };
        }
        if (seq === generation.current) {
          setEvents(items);
          setServerTotal(hasServerTotal ? result.total! : null);
          setAuditPage(targetPage);
          setSummaryCounts(nextCounts);
        }
      }
    } catch {
      if (seq === generation.current) {
        setEvents([]);
        setServerTotal(null);
        setSummaryCounts({ ready: false, all: 0, denied: 0, failed: 0 });
        setError(zh ? '加载失败，请检查审计权限并重试。' : 'Could not load audit. Check your audit permissions and retry.');
      }
    } finally {
      if (seq === generation.current) setLoading(false);
    }
  };

  useEffect(() => {
    if (initialMembers && initialMembers.length > 0) {
      setMembers(initialMembers);
      return;
    }
    let active = true;
    api.listMembers().then((r) => { if (active) setMembers(r.items || []); }).catch(() => {});
    return () => { active = false; };
  }, [initialMembers]);

  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (actorBoxRef.current && !actorBoxRef.current.contains(e.target as Node)) {
        setActorDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (detailOpen) {
        setDetailOpen(false);
        setDetail(null);
        setDetailError('');
      } else if (selectedEvent) {
        setSelectedEvent(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [detailOpen, selectedEvent]);

  useEffect(() => {
    let active = true;
    if (previousCluster.current !== selectedClusterId) setSpaceId('');
    previousCluster.current = selectedClusterId;
    ++generation.current;
    setTokenId('');
    setTokens([]);
    setDetail(null);
    setDetailOpen(false);
    setSelectedEvent(null);
    setEvents([]);
    if (initialSpaces && initialSpaces.length > 0) {
      setSpaces(selectedClusterId ? initialSpaces.filter((s) => s.clusterId === selectedClusterId) : initialSpaces);
      return () => { active = false; ++generation.current; };
    }
    api.listSpaces(selectedClusterId || undefined).then((r) => { if (active) setSpaces(r.items || []); }).catch(() => { if (active) setSpaces([]); });
    return () => { active = false; ++generation.current; };
  }, [selectedClusterId, initialSpaces]);

  useEffect(() => {
    setSpaceId(initialSpaceId);
    setResultFilter(initialDenied ? 'denied' : 'all');
    setTimeRange(parseAuditHoursParam(initialHours));
  }, [initialSpaceId, initialDenied, initialHours]);

  useEffect(() => {
    let active = true;
    setTokenId('');
    if (!spaceId) { setTokens([]); return; }
    api.listTokens(spaceId).then((r) => { if (active) setTokens(r.items || []); }).catch(() => { if (active) setTokens([]); });
    return () => { active = false; };
  }, [spaceId]);

  useEffect(() => {
    load();
  }, [selectedClusterId, timeRange, spaceId, tokenId, debouncedTaskId, debouncedUsername, actionGroup, resultFilter, sourceFilter, resetVersion]);

  const openTask = async (space: string, credential: string, task: string) => {
    if (!space || !credential || !task) return;
    const seq = ++detailGen.current;
    setDetailOpen(true);
    setDetailLoading(true);
    setDetail(null);
    setDetailError('');
    try {
      const result = await api.getAuditTask(space, credential, task);
      if (seq === detailGen.current) setDetail(result);
    } catch {
      if (seq === detailGen.current) setDetailError(zh ? '任务不可用或无访问权限。' : 'Task unavailable or access denied.');
    } finally {
      if (seq === detailGen.current) setDetailLoading(false);
    }
  };

  const closeTaskModal = () => {
    ++detailGen.current;
    setDetailOpen(false);
    setDetail(null);
    setDetailError('');
    setDetailLoading(false);
  };

  const resetFilters = () => {
    setLoading(true);
    setTimeRange('all');
    setSpaceId('');
    setTokenId('');
    setTaskId('');
    setDebouncedTaskId('');
    setUsername('');
    setDebouncedUsername('');
    setActorDropdownOpen(false);
    setActionGroup('all');
    setResultFilter('all');
    setSourceFilter('all');
    setFocus(undefined);
    setResetVersion((v) => v + 1);
    if (typeof window !== 'undefined' && window.location.hash.startsWith('#/audit') && window.location.hash.includes('?')) {
      setEvents([]);
      window.location.hash = '#/audit';
    }
  };

  const fullDateFmt = useMemo(() => new Intl.DateTimeFormat(zh ? 'zh-CN' : 'en-GB', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23', timeZoneName: 'short',
  }), [zh]);

  const compactTime = (iso: string) => {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return '—';
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };

  const fullTime = (iso: string) => (Number.isFinite(Date.parse(iso)) ? fullDateFmt.format(new Date(iso)) : '—');
  const verbLabel = (v: string) => (zh ? verbLabels[v] || shortLabel(v) : v === 'verify_service' ? 'Verify' : shortLabel(v));
  const resourceLabel = (r?: string) => (zh ? resourceLabels[r?.toLowerCase() || ''] || shortLabel(r) : shortLabel(r));

  const sourceBadge = (source?: string) => {
    if (source === 'proxy') return { label: 'AI·kubectl', cls: 'text-indigo-700 dark:text-indigo-300 bg-indigo-50 dark:bg-indigo-500/15' };
    if (source === 'mcp') return { label: 'AI·MCP', cls: 'text-cyan-700 dark:text-cyan-300 bg-cyan-50 dark:bg-cyan-500/15' };
    if (source === 'console') return { label: zh ? '控制台' : 'Console', cls: 'text-slate-600 dark:text-zinc-300 bg-slate-100 dark:bg-zinc-800' };
    return { label: zh ? '其他' : 'Other', cls: 'text-slate-500 dark:text-zinc-400 bg-slate-100 dark:bg-zinc-800' };
  };

  const hasBaseScopeFilters = Boolean(
    timeRange !== 'all' || spaceId || tokenId || taskId.trim() || username.trim() || actionGroup !== 'all' || sourceFilter !== 'all'
  );
  const hasActiveFilters = Boolean(
    hasBaseScopeFilters || resultFilter !== 'all' || focus
  );
  const advancedCount = Number(Boolean(tokenId)) + Number(Boolean(taskId.trim()));
  const spaceById = useMemo(() => new Map(spaces.map((space) => [space.id, space])), [spaces]);
  const visibleEvents = useMemo(() => events.filter((ev) => !focus || String(ev.id) === focus), [events, focus]);

  const timeline = detail ? [
    ...detail.timeline.map((e) => ({ ...e, id: shortLabel(e.id), key: e.kind + '-' + e.id })),
    ...detail.items.map((e) => ({
      key: 'operation-' + e.id,
      kind: 'operation',
      id: [verbLabel(e.verb), resourceLabel(e.resource), e.name && shortLabel(e.name)].filter(Boolean).join(' · '),
      status: resultLabel(e, zh) + ' · HTTP ' + e.statusCode,
      actor: e.username,
      currentStatus: undefined,
      createdAt: e.createdAt,
    })),
  ].sort((a, b) => a.createdAt.localeCompare(b.createdAt)) : [];

  const kinds: Record<string, string> = {
    request: zh ? '申请' : 'Request',
    approval: zh ? '审批' : 'Approval',
    lease_expiry: zh ? '临时访问到期' : 'Lease elapsed',
    build: zh ? '构建' : 'Build',
    operation: zh ? '操作' : 'Operation',
  };
  const statuses: Record<string, string> = {
    submitted: zh ? '已提交' : 'Submitted',
    approved: zh ? '已批准' : 'Approved',
    rejected: zh ? '已驳回' : 'Rejected',
    lease_elapsed_not_reclamation: zh ? '租约到期，资源是否回收待确认' : 'Lease elapsed, reclamation unverified',
    pending: zh ? '待处理' : 'Pending',
    expired: zh ? '已到期' : 'Expired',
    succeeded: zh ? '成功' : 'Succeeded',
    failed: zh ? '失败' : 'Failed',
    running: zh ? '进行中' : 'Running',
    executing: zh ? '执行中' : 'Executing',
  };

  const fmtAuditCount = (n: number) => (n >= 200 ? '200+' : String(n));
  const blockedCount = focus
    ? visibleEvents.filter((e) => e.denied).length
    : resultFilter === 'denied'
      ? visibleEvents.length
      : summaryCounts.denied;
  const blockedCountLabel = fmtAuditCount(blockedCount);

  return (
    <div className="space-y-3.5 min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight">
            {zh ? '操作审计' : 'Operation Audit'}
          </h1>
          {!loading && !error && blockedCount > 0 && (
            <button
              type="button"
              onClick={() => { setFocus(undefined); setResultFilter(resultFilter === 'denied' ? 'all' : 'denied'); }}
              className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-200/70 dark:border-rose-400/25 cursor-pointer hover:border-rose-400"
            >
              {hasBaseScopeFilters
                ? (zh ? `当前筛选 ${blockedCountLabel} 次拦截` : `${blockedCountLabel} blocked in filter`)
                : (zh ? `${blockedCountLabel} 次拦截` : `${blockedCountLabel} blocked`)}
            </button>
          )}
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            className="kb-btn-secondary text-xs"
            onClick={async () => {
              try {
                const res = await api.exportAuditCSV(buildFilters());
                if (res?.truncated) {
                  setError(zh ? '导出已达 2000 条上限，请缩小筛选范围后重试。' : 'Export reached 2000-row cap.');
                }
              } catch {
                setError(zh ? '导出失败，请重试。' : 'Export failed.');
              }
            }}
          >
            <Download className="w-3.5 h-3.5" />
            {zh ? '导出 CSV' : 'Export CSV'}
          </button>
          <button type="button" className="kb-btn-secondary text-xs" onClick={() => load(undefined, true)} disabled={loading}>
            <RefreshCw className={'w-3.5 h-3.5 ' + (loading ? 'animate-spin motion-reduce:animate-none' : '')} />
            {zh ? '刷新' : 'Refresh'}
          </button>
        </div>
      </div>

      {/* Compact Single-Strip Filter Toolbar */}
      <div className="kb-card px-3.5 py-2.5 space-y-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <div className="w-[116px] shrink-0">
            <select
              aria-label={zh ? '时间范围' : 'Time range'}
              className="kb-input !w-full py-1.5 text-xs"
              value={timeRange}
              onChange={(e) => { setFocus(undefined); setTimeRange(e.target.value as TimeRange); }}
            >
              <option value="all">{zh ? '全部时间' : 'All time'}</option>
              <option value="24">{zh ? '近 24 小时' : 'Last 24h'}</option>
              <option value="168">{zh ? '近 7 天' : 'Last 7d'}</option>
              <option value="720">{zh ? '近 30 天' : 'Last 30d'}</option>
            </select>
          </div>

          <div className="w-[152px] shrink-0">
            <select
              aria-label={zh ? '项目空间' : 'Project space'}
              className="kb-input !w-full py-1.5 text-xs"
              value={spaceId}
              onChange={(e) => { setFocus(undefined); setSpaceId(e.target.value); }}
            >
              <option value="">{zh ? '全部项目空间' : 'All spaces'}</option>
              {spaceId && !spaceById.has(spaceId) && <option value={spaceId}>{zh ? '指定空间' : 'Selected space'}</option>}
              {spaces.map((s) => (
                <option key={s.id} value={s.id}>
                  {shortLabel(s.name)}
                </option>
              ))}
            </select>
          </div>

          <div className="w-[162px] shrink-0">
            <select
              aria-label={zh ? '操作分类' : 'Action category'}
              className="kb-input !w-full py-1.5 text-xs"
              value={actionGroup}
              onChange={(e) => { setFocus(undefined); setActionGroup(e.target.value as ActionGroup); }}
            >
              <option value="all">{zh ? '全部操作' : 'All actions'}</option>
              <option value="mutate">{zh ? '资源创建与修改' : 'Create & update'}</option>
              <option value="delete">{zh ? '删除资源（高危）' : 'Delete (high-risk)'}</option>
              <option value="ops">{zh ? '审批与生产运维' : 'Approvals & ops'}</option>
              <option value="debug">{zh ? '容器调试（Exec/转发）' : 'Container debug'}</option>
              <option value="mcp">{zh ? 'AI MCP 调用' : 'AI MCP calls'}</option>
            </select>
          </div>

          <div className="w-[116px] shrink-0">
            <select
              aria-label={zh ? '来源' : 'Source'}
              className="kb-input !w-full py-1.5 text-xs"
              value={sourceFilter}
              onChange={(e) => { setFocus(undefined); setSourceFilter(e.target.value as SourceFilter); }}
            >
              <option value="all">{zh ? '全部来源' : 'All sources'}</option>
              <option value="ai">{zh ? '全部 AI 调用 (MCP + kubectl)' : 'All AI (MCP + kubectl)'}</option>
              <option value="proxy">AI · kubectl</option>
              <option value="mcp">AI · MCP</option>
              <option value="console">{zh ? '控制台' : 'Console'}</option>
            </select>
          </div>

          <div className="relative flex-1 min-w-[160px] max-w-[230px]" ref={actorBoxRef}>
            <input
              aria-label={zh ? '操作者' : 'Actor'}
              className="kb-input !w-full py-1.5 text-xs"
              value={username}
              autoComplete="off"
              onFocus={() => setActorDropdownOpen(true)}
              onChange={(e) => { setFocus(undefined); setUsername(e.target.value); setActorDropdownOpen(true); }}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); setActorDropdownOpen(false); setDebouncedUsername(username.trim()); load(username.trim()); } }}
              placeholder={zh ? '按操作者姓名/账号筛选…' : 'Filter actor…'}
            />
            {actorDropdownOpen && actorSuggestions.length > 0 && (
              <ul
                role="listbox"
                className="absolute z-30 left-0 right-0 mt-1 max-h-56 overflow-y-auto rounded-xl border border-slate-200 dark:border-white/15 bg-white dark:bg-zinc-900 shadow-lg py-1 text-xs"
              >
                {actorSuggestions.map((s) => (
                  <li key={s.username}>
                    <button
                      type="button"
                      className="w-full text-left px-3 py-1.5 hover:bg-indigo-50 dark:hover:bg-indigo-500/15 flex items-center justify-between gap-2 cursor-pointer"
                      onClick={() => {
                        setUsername(s.username);
                        setDebouncedUsername(s.username);
                        setActorDropdownOpen(false);
                        setFocus(undefined);
                        load(s.username);
                      }}
                    >
                      <span className="font-medium text-slate-800 dark:text-zinc-100 truncate">{s.displayName}</span>
                      <span className="kb-mono text-slate-400 dark:text-zinc-400 shrink-0">@{s.username}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="flex items-center gap-1 ml-auto" role="group" aria-label={zh ? '结果状态' : 'Result'}>
            {([
              {
                id: 'all',
                label: `${zh ? '全部' : 'All'}${!loading && !error && summaryCounts.ready ? ` (${fmtAuditCount(summaryCounts.all)})` : ''}`,
              },
              {
                id: 'denied',
                label: `${zh ? '仅拦截' : 'Blocked'}${
                  !loading && !error && (summaryCounts.ready || resultFilter === 'denied')
                    ? ` (${fmtAuditCount(resultFilter === 'denied' && !summaryCounts.ready ? events.length : summaryCounts.denied)})`
                    : ''
                }`,
              },
              {
                id: 'failed',
                label: `${zh ? '异常' : 'Errors'}${
                  !loading && !error && (summaryCounts.ready || resultFilter === 'failed')
                    ? ` (${fmtAuditCount(resultFilter === 'failed' && !summaryCounts.ready ? events.length : summaryCounts.failed)})`
                    : ''
                }`,
              },
            ] as const).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => { setFocus(undefined); setResultFilter(item.id); }}
                className={`px-2.5 py-1 rounded-lg border font-medium transition-colors cursor-pointer whitespace-nowrap ${
                  resultFilter === item.id
                    ? item.id === 'denied'
                      ? 'bg-rose-600 text-white border-rose-600'
                      : item.id === 'failed'
                        ? 'bg-rose-600 text-white border-rose-600'
                        : 'bg-slate-900 dark:bg-white text-white dark:text-slate-900 border-slate-900 dark:border-white'
                    : 'bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 border-slate-200 dark:border-white/10 hover:border-slate-300'
                }`}
              >
                {item.label}
              </button>
            ))}
            {hasActiveFilters && (
              <button type="button" className="px-2 py-1 text-slate-500 hover:text-indigo-600 cursor-pointer whitespace-nowrap" onClick={resetFilters}>
                {zh ? '重置' : 'Reset'}
              </button>
            )}
          </div>
        </div>

        <details>
          <summary className="cursor-pointer text-[11px] text-slate-400 dark:text-zinc-500 hover:text-indigo-600 dark:hover:text-indigo-300 select-none">
            {zh ? '高级追踪（按 AI 接入凭据 / 任务编号）' : 'Trace by credential / task ID'}
            {advancedCount > 0 && ` (${advancedCount})`}
          </summary>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 mt-2 pt-2 border-t border-slate-100 dark:border-white/10">
            <select
              aria-label={zh ? 'AI 接入凭据' : 'Credential'}
              className="kb-input w-full py-1.5 text-xs"
              value={tokenId}
              onChange={(e) => setTokenId(e.target.value)}
              disabled={!spaceId}
            >
              <option value="">
                {!spaceId ? (zh ? '选择项目空间后可筛凭据' : 'Select space first') : (zh ? '该空间全部凭据' : 'All credentials')}
              </option>
              {tokens.map((t) => (
                <option key={t.id} value={t.id}>
                  {shortLabel(t.name)} · {actorShortName(t.username)}
                </option>
              ))}
            </select>
            <input
              aria-label={zh ? '任务编号' : 'Task ID'}
              className="kb-input w-full py-1.5 text-xs kb-mono"
              value={taskId}
              maxLength={64}
              pattern="[A-Za-z0-9][A-Za-z0-9._-]{0,63}"
              onChange={(e) => setTaskId(e.target.value)}
              placeholder={zh ? '任务编号（如 task-42）' : 'Task ID (e.g. task-42)'}
            />
            <div className="flex items-center">
              <button
                className="kb-btn-secondary py-1 px-2.5 text-xs"
                type="button"
                disabled={!spaceId || !tokenId || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(taskId.trim())}
                onClick={() => openTask(spaceId, tokenId, taskId.trim())}
              >
                {zh ? '查看任务时间线' : 'Open task timeline'}
              </button>
            </div>
          </div>
        </details>
      </div>

      {/* Single-Line Dense Enterprise Table */}
      <div className="kb-card overflow-hidden" aria-busy={loading}>
        <div className="px-4 py-2 border-b border-slate-100 dark:border-white/10 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-zinc-400">
          <span role="status">
            {loading
              ? (zh ? '加载中…' : 'Loading…')
              : error
                ? (zh ? '审计记录读取失败' : 'Audit records unavailable')
                : hasActiveFilters
                  ? (zh
                      ? `筛选结果 ${serverTotal !== null && !focus ? serverTotal : visibleEvents.length} 条`
                      : `Showing ${serverTotal !== null && !focus ? serverTotal : visibleEvents.length} matching records`)
                  : (zh
                      ? `共 ${serverTotal !== null && !focus ? serverTotal : visibleEvents.length} 条记录`
                      : `${serverTotal !== null && !focus ? serverTotal : visibleEvents.length} records`)}
          </span>
          {focus && !loading && !error && (
            <div className="flex items-center gap-2 text-indigo-700 dark:text-indigo-300">
              <span>{events.some((ev) => String(ev.id) === focus) ? (zh ? '已定位所选记录' : 'Focused record') : (zh ? '不在最近 200 条内' : 'Outside latest 200')}</span>
              <button type="button" className="underline cursor-pointer" onClick={() => setFocus(undefined)}>{zh ? '显示全部' : 'Show all'}</button>
            </div>
          )}
        </div>

        {!loading && error ? (
          <div role="alert" className="py-10 px-4 text-center space-y-3">
            <p className="text-sm font-medium text-rose-700 dark:text-rose-300">{error}</p>
            <button type="button" onClick={() => load(undefined, true)} className="kb-btn-secondary text-xs">
              <RefreshCw className="w-3.5 h-3.5" />
              {zh ? '重试' : 'Retry'}
            </button>
          </div>
        ) : !loading && visibleEvents.length === 0 ? (
          <div className="py-10 px-4 text-center space-y-2">
            <p className="text-sm font-medium text-slate-700 dark:text-zinc-200">
              {hasActiveFilters ? (zh ? '没有匹配的操作记录' : 'No matching records') : (zh ? '暂无操作记录' : 'No records yet')}
            </p>
            {hasActiveFilters && (
              <button type="button" onClick={resetFilters} className="kb-btn-secondary text-xs">
                {zh ? '重置筛选' : 'Reset filters'}
              </button>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200/80 dark:border-white/10 bg-slate-50/80 dark:bg-zinc-900/80 text-[11px] font-semibold text-slate-500 dark:text-zinc-400 whitespace-nowrap">
                  <th className="py-2 pl-4 pr-2.5">{zh ? '时间' : 'Time'}</th>
                  <th className="py-2 px-2.5">{zh ? '操作者' : 'Actor'}</th>
                  <th className="py-2 px-2.5">{zh ? '来源' : 'Source'}</th>
                  <th className="py-2 px-2.5">{zh ? '空间' : 'Space'}</th>
                  <th className="py-2 px-2.5">{zh ? '动作' : 'Action'}</th>
                  <th className="py-2 px-2.5">{zh ? '操作对象' : 'Target'}</th>
                  <th className="py-2 px-2.5">{zh ? '结果' : 'Result'}</th>
                  <th className="py-2 px-2.5">{zh ? '说明' : 'Summary'}</th>
                  <th className="py-2 pl-2.5 pr-4 text-right">{zh ? '操作' : 'View'}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-white/5">
                {(serverTotal !== null && !focus
                  ? visibleEvents
                  : visibleEvents.slice(
                      (Math.min(auditPage, Math.max(1, Math.ceil(visibleEvents.length / AUDIT_PAGE_SIZE))) - 1) * AUDIT_PAGE_SIZE,
                      Math.min(auditPage, Math.max(1, Math.ceil(visibleEvents.length / AUDIT_PAGE_SIZE))) * AUDIT_PAGE_SIZE
                    )
                ).map((ev) => {
                  const space = spaceById.get(ev.spaceId);
                  const src = sourceBadge(ev.source);
                  const reason = safeReason(ev, zh);
                  const outcome = auditOutcome(ev, zh);
                  const Icon = ev.denied ? ShieldAlert : outcome.tone === 'danger' ? CircleAlert : outcome.tone === 'good' ? CircleCheck : Clock3;
                  const toneCls = ev.denied
                    ? 'bg-rose-100/90 dark:bg-rose-500/20 text-rose-700 dark:text-rose-300 font-semibold'
                    : outcome.tone === 'danger'
                      ? 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300'
                      : outcome.tone === 'good'
                        ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        : 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300';
                  const targetFull = [resourceLabel(ev.resource), ev.name].filter(Boolean).join(' / ');
                  const spaceDisplay = space ? shortLabel(space.name) : (ev.namespace ? shortLabel(ev.namespace) : '—');
                  const spaceTitle = space ? `${space.name} (${space.clusterName ? space.clusterName + ' · ' : ''}ns/${space.namespace})` : (ev.namespace || '');
                  const isFocused = String(ev.id) === focus;
                  return (
                    <tr
                      key={ev.id}
                      className={`h-10 align-middle transition-colors whitespace-nowrap ${
                        isFocused
                          ? 'bg-indigo-50/60 dark:bg-indigo-500/10'
                          : ev.denied
                            ? 'bg-rose-50/45 dark:bg-rose-500/[0.07] hover:bg-rose-50/80 dark:hover:bg-rose-500/[0.12]'
                            : 'hover:bg-slate-50/80 dark:hover:bg-white/[0.025]'
                      }`}
                    >
                      <td className={`py-2 pl-4 pr-2.5 ${ev.denied ? 'border-l-2 border-l-rose-500' : ''}`}>
                        <time className="kb-mono text-[11px] text-slate-500 dark:text-zinc-400" dateTime={ev.createdAt} title={fullTime(ev.createdAt)}>
                          {compactTime(ev.createdAt)}
                        </time>
                      </td>
                      <td className="py-2 px-2.5 font-medium text-slate-900 dark:text-white max-w-[115px] truncate" title={formatMemberLabel(ev.username, actorNames)}>
                        {actorShortName(ev.username)}
                      </td>
                      <td className="py-2 px-2.5">
                        <span className={`inline-flex px-1.5 py-0.5 rounded text-[10px] font-medium ${src.cls}`}>
                          {src.label}
                        </span>
                      </td>
                      <td className="py-2 px-2.5 text-slate-700 dark:text-zinc-200 max-w-[135px] truncate" title={spaceTitle}>
                        {spaceDisplay}
                      </td>
                      <td className="py-2 px-2.5">
                        <span className={`inline-flex px-1.5 py-0.5 rounded text-[10px] font-semibold ${verbTone(ev.verb)}`}>
                          {verbLabel(ev.verb)}
                        </span>
                      </td>
                      <td className="py-2 px-2.5 max-w-[210px] truncate" title={targetFull}>
                        <span className="text-slate-500 dark:text-zinc-400">{resourceLabel(ev.resource)}</span>
                        {ev.name && (
                          <>
                            <span className="text-slate-300 dark:text-zinc-600 mx-1">/</span>
                            <span className="kb-mono text-slate-800 dark:text-zinc-100">{shortLabel(ev.name)}</span>
                          </>
                        )}
                      </td>
                      <td className="py-2 px-2.5">
                        <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium ${toneCls}`}>
                          <Icon size={11} />
                          {resultLabel(ev, zh)}
                        </span>
                      </td>
                      <td className="py-2 px-2.5 text-slate-500 dark:text-zinc-400 max-w-[230px] truncate" title={reason || ''}>
                        {reason || '—'}
                      </td>
                      <td className="py-2 pl-2.5 pr-4 text-right">
                        <div className="inline-flex items-center gap-2">
                          {ev.taskId && ev.spaceId && ev.tokenId && (
                            <button
                              type="button"
                              onClick={() => openTask(ev.spaceId, ev.tokenId, ev.taskId!)}
                              className="text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer font-medium"
                            >
                              {zh ? '任务' : 'Task'}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setSelectedEvent(ev)}
                            className="text-slate-600 dark:text-zinc-300 hover:text-indigo-600 dark:hover:text-indigo-300 hover:underline cursor-pointer font-medium"
                          >
                            {zh ? '详情' : 'Details'}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {!loading && !error && visibleEvents.length > 0 && (
          <PaginationBar
            page={auditPage}
            totalItems={serverTotal !== null && !focus ? serverTotal : visibleEvents.length}
            pageSize={AUDIT_PAGE_SIZE}
            onPageChange={(nextPage) => {
              if (serverTotal !== null && !focus) {
                void load(undefined, false, nextPage);
              } else {
                setAuditPage(nextPage);
              }
            }}
            zh={zh}
          />
        )}
      </div>

      {/* Operation Detail Modal */}
      {selectedEvent && (() => {
        const sp = spaceById.get(selectedEvent.spaceId);
        const src = sourceBadge(selectedEvent.source);
        const reason = safeReason(selectedEvent, zh);
        return (
          <div
            role="dialog"
            aria-modal="true"
            aria-label={zh ? '操作审计详情' : 'Operation details'}
            className="fixed inset-0 z-50 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
            onClick={(e) => { if (e.target === e.currentTarget) setSelectedEvent(null); }}
          >
            <div className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-lg max-h-[85vh] overflow-y-auto p-5 space-y-4 shadow-2xl text-xs">
              <div className="flex items-start justify-between gap-3">
                <div className="space-y-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className={`px-2 py-0.5 rounded text-[11px] font-semibold ${verbTone(selectedEvent.verb)}`}>
                      {verbLabel(selectedEvent.verb)}
                    </span>
                    <span className="text-base font-semibold text-slate-900 dark:text-white">
                      {resourceLabel(selectedEvent.resource)}
                    </span>
                  </div>
                  {selectedEvent.name && (
                    <div className="kb-mono text-slate-500 dark:text-zinc-400 break-all">{selectedEvent.name}</div>
                  )}
                </div>
                <button
                  type="button"
                  aria-label={zh ? '关闭弹窗' : 'Close'}
                  onClick={() => setSelectedEvent(null)}
                  className="p-1 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="grid grid-cols-2 gap-3 bg-slate-50 dark:bg-zinc-950/60 border border-slate-200/80 dark:border-white/10 rounded-xl p-3.5">
                <div>
                  <div className="text-slate-400 dark:text-zinc-500">{zh ? '操作者' : 'Actor'}</div>
                  <div className="font-semibold text-slate-900 dark:text-white mt-0.5">{formatMemberLabel(selectedEvent.username, actorNames)}</div>
                </div>
                <div>
                  <div className="text-slate-400 dark:text-zinc-500">{zh ? '操作来源' : 'Source'}</div>
                  <div className="mt-0.5">
                    <span className={`inline-flex px-1.5 py-0.5 rounded text-[11px] font-medium ${src.cls}`}>{src.label}</span>
                  </div>
                </div>
                <div>
                  <div className="text-slate-400 dark:text-zinc-500">{zh ? '发生时间' : 'Timestamp'}</div>
                  <div className="kb-mono text-slate-800 dark:text-zinc-200 mt-0.5">{fullTime(selectedEvent.createdAt)}</div>
                </div>
                <div>
                  <div className="text-slate-400 dark:text-zinc-500">{zh ? '执行结果' : 'Outcome'}</div>
                  <div className="font-medium text-slate-800 dark:text-zinc-200 mt-0.5">
                    {resultLabel(selectedEvent, zh)} · {selectedEvent.source === 'mcp' ? (zh ? '状态' : 'Code') : 'HTTP'} {selectedEvent.statusCode} · {selectedEvent.durationMs} ms
                  </div>
                </div>
                <div>
                  <div className="text-slate-400 dark:text-zinc-500">{zh ? '项目空间 / 命名空间' : 'Space / Namespace'}</div>
                  <div className="text-slate-800 dark:text-zinc-200 mt-0.5">
                    {sp ? `${sp.name} (${sp.namespace})` : (selectedEvent.namespace || '—')}
                  </div>
                </div>
                <div>
                  <div className="text-slate-400 dark:text-zinc-500">{zh ? 'AI 接入凭据' : 'Credential'}</div>
                  <div className="kb-mono text-slate-800 dark:text-zinc-200 mt-0.5 break-all">
                    {selectedEvent.tokenName ? shortLabel(selectedEvent.tokenName) : '—'}
                  </div>
                </div>
              </div>

              <div className="space-y-1">
                <div className="text-slate-400 dark:text-zinc-500 font-medium">{zh ? '原因与说明' : 'Explanation'}</div>
                <p className="text-slate-700 dark:text-zinc-200 leading-relaxed bg-slate-50/70 dark:bg-white/[0.03] rounded-xl p-3 border border-slate-100 dark:border-white/10">
                  {reason || (zh ? '无额外说明。' : 'No additional details recorded.')}
                </p>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-100 dark:border-white/10">
                <div className="flex flex-wrap items-center gap-3">
                  {isApprovalRequestId(selectedEvent.requestId) && (
                    <a
                      href={'#/approvals/history?q=' + encodeURIComponent(selectedEvent.requestId!)}
                      onClick={() => setSelectedEvent(null)}
                      className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium"
                    >
                      {zh ? `查看关联审批单 (${shortLabel(selectedEvent.requestId)}) →` : `View Request (${shortLabel(selectedEvent.requestId)}) →`}
                    </a>
                  )}
                  {selectedEvent.taskId && selectedEvent.spaceId && selectedEvent.tokenId && (
                    <button
                      type="button"
                      className="text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer font-medium"
                      onClick={() => {
                        const ev = selectedEvent;
                        setSelectedEvent(null);
                        openTask(ev.spaceId, ev.tokenId, ev.taskId!);
                      }}
                    >
                      {zh ? '查看整次任务时间线 →' : 'Open task timeline →'}
                    </button>
                  )}
                </div>
                <button type="button" onClick={() => setSelectedEvent(null)} className="kb-btn-secondary py-1.5 px-3 text-xs">
                  {zh ? '关闭' : 'Close'}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Task Timeline Modal */}
      {detailOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={zh ? '任务时间线详情' : 'Task timeline details'}
          className="fixed inset-0 z-50 bg-slate-950/45 dark:bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={(e) => { if (e.target === e.currentTarget) closeTaskModal(); }}
        >
          <div className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-white/15 w-full max-w-2xl max-h-[85vh] overflow-y-auto p-5 space-y-4 shadow-2xl">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h2 className="text-base font-semibold text-slate-900 dark:text-white break-all">
                  {zh ? '任务时间线' : 'Task timeline'}
                  {detail?.taskId && ` · ${shortLabel(detail.taskId)}`}
                </h2>
                {detail && (
                  <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5 break-all">
                    {shortLabel(spaceById.get(detail.spaceId)?.name || detail.spaceId)} · {shortLabel(tokens.find((t) => t.id === detail.tokenId)?.name || detail.tokenId)}
                  </p>
                )}
              </div>
              <button
                type="button"
                aria-label={zh ? '关闭弹窗' : 'Close'}
                onClick={closeTaskModal}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {detailLoading ? (
              <div className="py-10 text-center text-sm text-slate-500 dark:text-zinc-400 flex items-center justify-center gap-2">
                <RefreshCw className="w-4 h-4 animate-spin" />
                {zh ? '正在加载任务时间线…' : 'Loading task timeline…'}
              </div>
            ) : detailError ? (
              <p role="alert" className="text-sm text-rose-700 dark:text-rose-300 py-4">{detailError}</p>
            ) : detail ? (
              <>
                <p className="text-xs text-slate-500 dark:text-zinc-400">
                  {zh ? '最多显示 500 条操作，构建记录取自项目空间最近 100 条。审批显示当时的决定，申请另列当前状态。' : 'Up to 500 operations and builds from the latest 100 space records.'}
                </p>
                {timeline.length === 0 ? (
                  <p className="text-sm text-slate-600 dark:text-zinc-300 py-4">{zh ? '没有与此任务明确关联的记录。' : 'No explicitly linked records found.'}</p>
                ) : (
                  <ol className="space-y-3">
                    {timeline.map((e) => (
                      <li key={e.key} className="border-l-2 border-indigo-400 dark:border-indigo-500 pl-3.5 py-0.5 text-sm break-words">
                        <time className="text-xs text-slate-500 dark:text-zinc-400 kb-mono">{fullTime(e.createdAt)}</time>
                        <div className="font-medium text-slate-800 dark:text-zinc-100">{kinds[e.kind] || shortLabel(e.kind)} · {e.id}</div>
                        <div className="text-xs text-slate-600 dark:text-zinc-300 mt-0.5">
                          {statuses[e.status] || e.status} · {formatMemberLabel(e.actor, actorNames)}
                        </div>
                        {e.currentStatus && (
                          <div className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                            {zh ? '申请当前状态' : 'Current request status'} · {statuses[e.currentStatus] || shortLabel(e.currentStatus)}
                          </div>
                        )}
                      </li>
                    ))}
                  </ol>
                )}
              </>
            ) : null}

            <div className="flex justify-end pt-2 border-t border-slate-100 dark:border-white/10">
              <button type="button" className="kb-btn-secondary text-xs" onClick={closeTaskModal}>
                {zh ? '关闭' : 'Close'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
