import { auditOutcome } from './workbench';
import { verbLabels, resourceLabels, shortLabel } from './auditLabels';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, ShieldAlert, CircleCheck, CircleAlert, Clock3, X } from 'lucide-react';
import { api, AuditEvent, AuditTaskDetail, Space, KubeconfigToken, Member } from '../api';
import { useI18n } from '../i18n';
import { formatMemberLabel } from '../memberDisplay';

interface Props {
  selectedClusterId: string;
  memberNames?: Record<string, string>;
  initialSpaceId?: string;
  initialEvent?: string;
  initialDenied?: boolean;
}

const filterVerbs = ['create', 'update', 'patch', 'delete', 'exec', 'portforward', 'reuse', 'restart', 'scale', 'restore', 'call', 'verify_service'];
const environmentLabels: Record<string, string> = { dev: '开发', test: '测试', staging: '预发布', prod: '生产' };

// Command text and arbitrary proxy diagnostics may include private addresses or credentials.
const safeReason = (event: AuditEvent, zh: boolean) => {
  const reason = event.detail?.trim();
  if (!reason) return '';
  if (event.denied) {
    if (/production lock|is frozen|生产锁|限制直接写入/i.test(reason)) {
      return zh ? '生产空间限制直接写入，请从版本发布申请变更。' : 'Direct production changes are restricted. Request a release instead.';
    }
    if (/deleting stateful resource/i.test(reason)) {
      return zh ? '禁止直接删除有状态资源，请联系管理员核实。' : 'Stateful resource deletion is restricted. Contact an administrator.';
    }
    if (/persistentvolumeclaim|\bpvc\b|managed storage|存储卷/i.test(reason)) {
      return zh ? '请先申请存储卷，获批后再挂载。' : 'Request a storage volume and mount it after approval.';
    }
    if (/external route|external exposure|managed gateway route|nodeport|loadbalancer|对外访问/i.test(reason)) {
      return zh ? '禁止直接开放外部访问，请先申请访问入口。' : 'Direct exposure is restricted. Request an external route first.';
    }
    if (/invalid task identifier/i.test(reason)) {
      return zh ? '任务标识格式无效，请核对后重试。' : 'Check the task ID format and try again.';
    }
    if (/disabled for this grant/i.test(reason)) {
      return zh ? '当前授权不允许此操作，请联系团队管理员。' : 'This grant does not allow the operation. Contact your team administrator.';
    }
    if (/access (scoped|restricted) to/i.test(reason)) {
      return zh ? '操作超出授权空间范围，请核对目标命名空间。' : 'The operation is outside the granted space. Check the target namespace.';
    }
    if (/secret vault guard/i.test(reason)) {
      return zh ? '禁止直接读写密钥明文，请使用密钥引用。' : 'Plaintext secret access is restricted. Use a secret reference.';
    }
  }
  if (event.isExec || event.verb === 'exec' || event.subresource === 'exec' || event.subresource === 'attach') {
    return zh ? '已隐藏命令内容。' : 'Command text hidden.';
  }
  // Only display short, plain-language explanations. Never put raw details in tooltips or hidden DOM.
  const plain = reason.replace(/^(\d{1,6})\/(\d{1,6}) · /, zh ? '已应用 $1 项，共 $2 项 · ' : 'Applied $1 of $2 · ');
  if (
    /localhost|(?:\d{1,3}\.){3}\d{1,3}|[a-z0-9_-]{48,}/i.test(plain) ||
    /password|passwd|secret|token|credential|api[ _-]?key|authorization|bearer|cookie|口令|密码|令牌|密钥|凭据|命令|脚本/i.test(plain) ||
    /\b(?:kubectl|curl|wget|bash|sh|sudo|exec|command|docker|powershell|ssh|env|echo|printenv|printf|cat|eval)\b|--\w/i.test(plain) ||
    !/^[\p{L}\p{N} ._,，。；：！？、（）()·→!%/:@#+-]{1,180}$/u.test(plain)
  ) return zh ? '详细内容可能包含敏感信息，已隐藏。' : 'Potentially sensitive details hidden.';
  return plain;
};

const resultLabel = (event: AuditEvent, zh: boolean) => {
  if (event.denied) return zh ? '已拦截' : 'Denied';
  if (event.source === 'mcp' || event.verb === 'verify_service') return auditOutcome(event, zh).label;
  if (event.source === 'console') {
    if (event.statusCode === 202) return zh ? '已受理' : 'Accepted';
    if (event.statusCode === 200) return zh ? '请求已下发，业务状态待验证' : 'Request sent, service health unverified';
    if (event.statusCode >= 500) return zh ? '执行未完成，请核对实际资源' : 'Execution incomplete. Inspect live resources.';
  }
  if (event.statusCode >= 400) return zh ? '请求失败' : 'Request failed';
  if (event.statusCode >= 200 && event.statusCode < 300) return zh ? '请求成功' : 'Request succeeded';
  return zh ? '已记录' : 'Recorded';
};

export const AuditView: React.FC<Props> = ({ selectedClusterId, memberNames, initialSpaceId = '', initialDenied = false, initialEvent }) => {
  const { lang } = useI18n();
  const zh = lang === 'zh';
  const [focus, setFocus] = useState(initialEvent);
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [tokens, setTokens] = useState<KubeconfigToken[]>([]);
  const [spaceId, setSpaceId] = useState(initialSpaceId);
  const [tokenId, setTokenId] = useState('');
  const [taskId, setTaskId] = useState('');
  const [username, setUsername] = useState('');
  const [actorDropdownOpen, setActorDropdownOpen] = useState(false);
  const actorBoxRef = useRef<HTMLDivElement | null>(null);
  const [verb, setVerb] = useState('');
  const [onlyExec, setOnlyExec] = useState(false);
  const [onlyDenied, setOnlyDenied] = useState(initialDenied);
  const [resetVersion, setResetVersion] = useState(0);
  const previousCluster = useRef(selectedClusterId);
  const [detail, setDetail] = useState<AuditTaskDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState('');
  const [detailOpen, setDetailOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const generation = useRef(0);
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

  const filters = {
    clusterId: selectedClusterId || undefined,
    spaceId: spaceId || undefined,
    tokenId: tokenId || undefined,
    taskId: taskId || undefined,
    username: username.trim() || undefined,
    verb: verb || undefined,
    onlyExec,
    onlyDenied,
  };

  const load = async (overrideUsername?: string) => {
    const seq = ++generation.current;
    setLoading(true);
    setError('');
    const effectiveFilters = overrideUsername !== undefined
      ? { ...filters, username: overrideUsername.trim() || undefined }
      : filters;
    try {
      const result = await api.listAudit({ ...effectiveFilters, limit: 200 });
      if (seq === generation.current) setEvents(result.items || []);
    } catch {
      if (seq === generation.current) {
        setEvents([]);
        setError(zh ? '加载失败，请检查审计权限并重试。' : 'Could not load audit. Check your audit permissions and retry.');
      }
    } finally {
      if (seq === generation.current) setLoading(false);
    }
  };

  useEffect(() => {
    let active = true;
    api.listMembers().then((r) => { if (active) setMembers(r.items || []); }).catch(() => {});
    return () => { active = false; };
  }, []);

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
    if (!detailOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setDetailOpen(false);
        setDetail(null);
        setDetailError('');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [detailOpen]);

  useEffect(() => {
    let active = true;
    if (previousCluster.current !== selectedClusterId) setSpaceId('');
    previousCluster.current = selectedClusterId;
    ++generation.current;
    setTokenId('');
    setTokens([]);
    setDetail(null);
    setDetailOpen(false);
    setEvents([]);
    api.listSpaces(selectedClusterId || undefined).then((r) => { if (active) setSpaces(r.items || []); }).catch(() => { if (active) setSpaces([]); });
    return () => { active = false; ++generation.current; };
  }, [selectedClusterId]);

  useEffect(() => {
    setSpaceId(initialSpaceId);
    setOnlyDenied(initialDenied);
  }, [initialSpaceId, initialDenied]);

  useEffect(() => {
    let active = true;
    setTokenId('');
    if (!spaceId) { setTokens([]); return; }
    api.listTokens(spaceId).then((r) => { if (active) setTokens(r.items || []); }).catch(() => { if (active) setTokens([]); });
    return () => { active = false; };
  }, [spaceId]);

  useEffect(() => { load(); }, [selectedClusterId, spaceId, tokenId, verb, onlyExec, onlyDenied, resetVersion]);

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
    setSpaceId('');
    setTokenId('');
    setTaskId('');
    setUsername('');
    setActorDropdownOpen(false);
    setVerb('');
    setOnlyExec(false);
    setOnlyDenied(false);
    setFocus(undefined);
    setResetVersion((v) => v + 1);
  };

  const formatDate = new Intl.DateTimeFormat(zh ? 'zh-CN' : 'en-GB', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23', timeZoneName: 'short',
  });
  const auditTime = (iso: string) => (Number.isFinite(Date.parse(iso)) ? formatDate.format(new Date(iso)) : '—');
  const filterVerbLabels: Record<string, string> = {
    create: '创建资源',
    update: '更新完整配置',
    patch: '局部修改',
    delete: '删除资源',
    exec: '容器内执行命令',
    portforward: '本地端口转发',
    reuse: '复用已有申请',
    restart: '滚动重启',
    scale: '调整副本数',
    restore: '恢复配置快照',
    call: 'MCP 工具调用',
    verify_service: '人工业务验收',
  };
  const verbLabel = (v: string) => (zh ? verbLabels[v] || shortLabel(v) : v === 'verify_service' ? 'Verify Service' : shortLabel(v));
  const filterVerbLabel = (v: string) => (zh ? filterVerbLabels[v] || verbLabel(v) : verbLabel(v));
  const hasActiveFilters = Boolean(spaceId || tokenId || taskId.trim() || username.trim() || verb || onlyExec || onlyDenied);
  const operation = (event: AuditEvent) => {
    const resource = zh ? resourceLabels[event.resource?.toLowerCase()] || shortLabel(event.resource) : shortLabel(event.resource);
    return [verbLabel(event.verb), resource, event.name && shortLabel(event.name)].filter(Boolean).join(' · ');
  };
  const spaceById = new Map(spaces.map((space) => [space.id, space]));
  const timeline = detail ? [
    ...detail.timeline.map((e) => ({ ...e, id: shortLabel(e.id), key: e.kind + '-' + e.id })),
    ...detail.items.map((e) => ({
      key: 'operation-' + e.id, kind: 'operation', id: operation(e),
      status: resultLabel(e, zh) + ' · HTTP ' + e.statusCode, actor: e.username, currentStatus: undefined, createdAt: e.createdAt,
    })),
  ].sort((a, b) => a.createdAt.localeCompare(b.createdAt)) : [];
  const kinds: Record<string, string> = {
    request: zh ? '申请' : 'Request', approval: zh ? '审批' : 'Approval',
    lease_expiry: zh ? '临时访问到期' : 'Lease elapsed', build: zh ? '构建' : 'Build', operation: zh ? '操作' : 'Operation',
  };
  const statuses: Record<string, string> = {
    submitted: zh ? '已提交' : 'Submitted', approved: zh ? '已批准' : 'Approved', rejected: zh ? '已拒绝' : 'Rejected',
    lease_elapsed_not_reclamation: zh ? '租约到期，资源是否回收待确认' : 'Lease elapsed, reclamation unverified',
    pending: zh ? '待处理' : 'Pending', expired: zh ? '已到期' : 'Expired', succeeded: zh ? '成功' : 'Succeeded',
    failed: zh ? '失败' : 'Failed', running: zh ? '进行中' : 'Running', executing: zh ? '执行中' : 'Executing',
  };
  const advancedCount = Number(!!tokenId) + Number(!!taskId) + Number(onlyExec);

  return <div className="space-y-5 min-w-0">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h1 className="text-xl font-bold text-slate-900 dark:text-white flex items-center gap-2">
          {zh ? '操作审计' : 'Operation audit'}
        </h1>
        <p className="text-sm text-slate-600 dark:text-zinc-300 mt-1">
          {zh
            ? '记录 AI 编程助手与成员对项目空间（1 个空间对应 1 个 K8s Namespace）内应用、存储与路由的操作、护栏拦截及生产变更。'
            : 'Trace AI agent and member operations, guardrail blocks and production changes across project spaces (each maps to one K8s Namespace).'}
        </p>
      </div>
      <div className="flex gap-2 flex-wrap">
        <button className="kb-btn-secondary" onClick={async () => {
          try {
            const res = await api.exportAuditCSV(filters);
            if (res?.truncated) {
              setError(zh ? '导出结果已达单次上限（2000 条），请缩小筛选范围后重新导出。' : 'Export reached the 2000-row cap. Narrow your filters to export older events.');
            }
          }
          catch { setError(zh ? '导出失败，请重试。' : 'Export failed. Please retry.'); }
        }}>{zh ? '导出 CSV' : 'Export CSV'}</button>
        <button className="kb-btn-secondary" onClick={() => load()} disabled={loading}>
          <RefreshCw className={'w-4 h-4 ' + (loading ? 'animate-spin motion-reduce:animate-none' : '')} />{zh ? '刷新' : 'Refresh'}
        </button>
      </div>
    </div>

    <form className="kb-card kb-audit-controls text-sm" onSubmit={(e) => { e.preventDefault(); setActorDropdownOpen(false); setFocus(undefined); load(); }}>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <label className="min-w-0">{zh ? '项目空间（Namespace）' : 'Project Space (Namespace)'}
          <select className="kb-input w-full mt-1" value={spaceId} onChange={(e) => { setFocus(undefined); setSpaceId(e.target.value); }}>
            <option value="">{zh ? '所有可见项目空间' : 'All visible project spaces'}</option>
            {spaceId && !spaceById.has(spaceId) && <option value={spaceId}>{zh ? '指定项目空间' : 'Selected space'}</option>}
            {spaces.map((s) => (
              <option key={s.id} value={s.id}>
                {shortLabel(s.name)} ({shortLabel(s.namespace)}){s.clusterName && ' · ' + shortLabel(s.clusterName)}
              </option>
            ))}
          </select>
        </label>

        <div className="relative min-w-0" ref={actorBoxRef}>
          <label className="block">{zh ? '操作者（姓名或用户名，模糊查询）' : 'Actor (name or username)'}
            <input
              className="kb-input w-full mt-1"
              value={username}
              autoComplete="off"
              onFocus={() => setActorDropdownOpen(true)}
              onChange={(e) => {
                setUsername(e.target.value);
                setActorDropdownOpen(true);
              }}
              placeholder={zh ? '输入姓名或用户名，如 林开发 / lin' : 'Type name or username'}
            />
          </label>
          {actorDropdownOpen && actorSuggestions.length > 0 && (
            <ul
              role="listbox"
              aria-label={zh ? '匹配的操作者' : 'Matching actors'}
              className="absolute z-30 left-0 right-0 mt-1 max-h-56 overflow-y-auto rounded-xl border border-slate-200 dark:border-white/15 bg-white dark:bg-zinc-900 shadow-lg py-1 text-xs"
            >
              {actorSuggestions.map((s) => (
                <li key={s.username}>
                  <button
                    type="button"
                    className="w-full text-left px-3 py-2 hover:bg-indigo-50 dark:hover:bg-indigo-500/15 flex items-center justify-between gap-2 cursor-pointer"
                    onClick={() => {
                      setUsername(s.username);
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

        <label>{zh ? '操作类型' : 'Action'}
          <select className="kb-input w-full mt-1" value={verb} onChange={(e) => { setFocus(undefined); setVerb(e.target.value); }}>
            <option value="">{zh ? '全部操作' : 'All actions'}</option>
            {filterVerbs.map((v) => <option key={v} value={v}>{filterVerbLabel(v)}</option>)}
          </select>
        </label>
      </div>
      <details className="text-sm">
        <summary className="cursor-pointer text-slate-600 dark:text-zinc-300">
          {zh ? '高级筛选（按 AI 接入凭据 / 单次任务追踪）' : 'Advanced filters'}{advancedCount > 0 && ' (' + advancedCount + ')'}
        </summary>
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-3 mt-3">
          <label className="min-w-0">{zh ? 'AI 接入凭据' : 'Credential'}
            <select className="kb-input w-full mt-1" value={tokenId} onChange={(e) => setTokenId(e.target.value)} disabled={!spaceId}>
              <option value="">{!spaceId ? (zh ? '请先在上方选择一个项目空间' : 'Select a space above first') : (zh ? '该空间下的全部凭据' : 'All visible credentials')}</option>
              {tokens.map((t) => <option key={t.id} value={t.id}>{shortLabel(t.name)} · {formatMemberLabel(t.username, actorNames)} · {shortLabel(t.id)}</option>)}
            </select>
          </label>
          <label>{zh ? '任务编号（选填）' : 'Task ID (optional)'}
            <input className="kb-input w-full mt-1" value={taskId} maxLength={64} pattern="[A-Za-z0-9][A-Za-z0-9._-]{0,63}" onChange={(e) => setTaskId(e.target.value)} placeholder={zh ? '例如 task-42（勿填密码或正文）' : 'e.g. task-42'} />
          </label>
          <div className="flex flex-wrap gap-3 items-end">
            <label className="inline-flex gap-2 items-center py-2 cursor-pointer">
              <input type="checkbox" checked={onlyExec} onChange={(e) => setOnlyExec(e.target.checked)} />{zh ? '仅看容器内命令' : 'Container commands only'}
            </label>
            <button
              className="kb-btn-secondary"
              type="button"
              disabled={!spaceId || !tokenId || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(taskId)}
              title={!spaceId || !tokenId || !taskId ? (zh ? '请同时选定项目空间、接入凭据并输入任务编号后再查看任务时间线' : 'Select space, credential and enter task ID to open task timeline') : ''}
              onClick={() => openTask(spaceId, tokenId, taskId)}
            >
              {zh ? '查看任务时间线' : 'Task timeline'}
            </button>
          </div>
        </div>
        <p className="text-xs mt-2 text-slate-500 dark:text-zinc-400">
          {zh ? '说明：当 AI 助手调用 MCP/kubectl 时附带同一个任务编号，你可以直接点记录里的「任务详情」或在这里输入编号，在弹窗中复盘整次任务的完整步骤。' : 'Click Task details on any row or enter a task ID here to inspect the correlated timeline in a modal.'}
        </p>
      </details>
      <div className="flex items-center flex-wrap justify-between gap-3">
        <label className="inline-flex gap-2 items-center cursor-pointer">
          <input type="checkbox" checked={onlyDenied} onChange={(e) => { setFocus(undefined); setOnlyDenied(e.target.checked); }} />{zh ? '仅看已拦截' : 'Denied only'}
        </label>
        <div className="flex gap-2">
          <button className="kb-btn-secondary" type="button" onClick={resetFilters}>{zh ? '重置筛选' : 'Reset filters'}</button>
          <button className="kb-btn-primary" type="submit" disabled={loading}>{zh ? '查询操作' : 'Search operations'}</button>
        </div>
      </div>
    </form>

    {error && <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">{error}</p>}

    <div className="kb-card kb-audit-events" aria-busy={loading}>
      {!error && <p role="status" className="text-sm text-slate-600 dark:text-zinc-300">
        {loading ? (zh ? '加载中…' : 'Loading…')
          : zh ? '已显示 ' + events.length + ' 条匹配记录（最多显示最近 200 条）'
            : events.length + ' matching records shown (latest 200 at most)'}
      </p>}
      {!loading && !error && events.length === 0 && (
        <div className="py-8 px-4 text-center space-y-2.5">
          <p className="text-sm font-medium text-slate-700 dark:text-zinc-200">
            {hasActiveFilters
              ? (zh ? '当前筛选条件下没有匹配的操作记录' : 'No operations match your current filters')
              : (zh ? '暂无项目空间操作记录' : 'No space operations recorded yet')}
          </p>
          <p className="text-xs text-slate-500 dark:text-zinc-400 max-w-lg mx-auto leading-relaxed">
            {hasActiveFilters
              ? (zh ? '可以尝试放宽筛选条件，或点击下方重置全部筛选。' : 'Try broadening or resetting your filters.')
              : (zh
                  ? '这里记录 AI 编程助手或成员通过接入包对项目空间内应用/资源执行的操作、护栏拦截记录与生产变更。你在控制台新建团队、模板或成员等后台管理配置不会记入此处。'
                  : 'Records AI tool and member actions inside spaces (deployments, guardrail blocks, MCP calls, production changes). Admin setup actions like creating teams or templates are not listed here.')}
          </p>
          <div className="pt-1">
            {hasActiveFilters ? (
              <button type="button" onClick={resetFilters} className="kb-btn-secondary text-xs">
                {zh ? '重置筛选条件' : 'Reset filters'}
              </button>
            ) : (
              <a href="#/portal" className="kb-text-link text-xs">
                {zh ? '去「我的工作空间」领取沙盒并体验 AI 部署 →' : 'Open My Workspace to try a deployment →'}
              </a>
            )}
          </div>
        </div>
      )}
      {focus && !loading && !error && <div className="kb-context-filter">
        <span>{events.some((ev) => String(ev.id) === focus) ? (zh ? '已定位工作台选择的操作。' : 'Showing the selected operation.') :
          (zh ? '当前结果内未找到所选操作，可能已超出最近 200 条记录。' : 'The selected operation may have fallen outside the latest 200 matches.')}</span>
        <button type="button" className="kb-text-link" onClick={() => setFocus(undefined)}>{zh ? '查看其他记录' : 'See other matches'}</button>
      </div>}
      {events.filter((ev) => !focus || String(ev.id) === focus).map((ev) => {
        const space = spaceById.get(ev.spaceId);
        const source = ev.source === 'console'
          ? (zh ? '控制台操作' : 'Console operation')
          : ev.source === 'mcp' ? 'MCP'
          : ev.source === 'proxy' ? (zh ? '代理操作' : 'Proxy operation')
          : zh ? '来源未识别' : 'Unidentified source';
        const reason = safeReason(ev, zh);
        const outcome = auditOutcome(ev, zh);
        const Icon = ev.denied ? ShieldAlert : outcome.tone === 'danger' ? CircleAlert : outcome.tone === 'good' ? CircleCheck : Clock3;
        const scope = [space?.name || ev.namespace, space?.clusterName, space?.clusterEnv && (
          (zh ? '集群环境 ' : 'Cluster environment ') + (zh ? environmentLabels[space.clusterEnv] || space.clusterEnv : space.clusterEnv)
        )].filter(Boolean).map(shortLabel).join(' · ');
        return <article key={ev.id} data-tone={outcome.tone} className="kb-audit-event text-sm break-words">
          <span className="kb-event-icon"><Icon size={16} /></span>
          <div className="grid gap-2 lg:grid-cols-2">
            <div className="min-w-0 space-y-1">
              <p className="font-semibold break-words">{operation(ev)}</p>
              <p className="text-slate-600 dark:text-zinc-300">{formatMemberLabel(ev.username, actorNames)} · {source}{scope && ' · ' + scope}</p>
              <time className="text-xs text-slate-600 dark:text-zinc-300">{auditTime(ev.createdAt)}</time>
            </div>
            <div className="min-w-0 space-y-1">
              <p className="kb-audit-result">
                <span className="font-semibold">{resultLabel(ev, zh)}</span>
                {(ev.denied || ev.source === 'console') && reason && ' · ' + reason}
              </p>
              <details open={String(ev.id) === focus} className="text-sm text-slate-600 dark:text-zinc-300 space-y-1">
                <summary className="cursor-pointer text-indigo-700 dark:text-indigo-300">
                  {zh ? '操作详情' : 'Operation details'}
                </summary>
                <p>{ev.source === 'console' ? (zh ? '操作原因' : 'Reason') : (zh ? '说明' : 'Details')} · {reason || (zh ? '未记录' : 'Not recorded')}</p>
                <p>{ev.source === 'mcp' ? (zh ? '调用状态' : 'Tool status') : 'HTTP'} {ev.statusCode} · {ev.durationMs} {zh ? '毫秒' : 'ms'}</p>
                {ev.requestId && ev.verb !== 'verify_service' && <p>{zh ? '请求编号' : 'Request ID'} · {shortLabel(ev.requestId)}</p>}
                {ev.namespace && <p>{zh ? '命名空间' : 'Namespace'} · {shortLabel(ev.namespace)}</p>}
                {ev.tokenName && <p>{zh ? '接入凭据' : 'Credential'} · {shortLabel(ev.tokenName)}</p>}
              </details>
              {ev.taskId && ev.spaceId && ev.tokenId && (
                <button
                  type="button"
                  className="text-indigo-700 dark:text-indigo-300 underline cursor-pointer rounded focus-visible:outline focus-visible:outline-2"
                  onClick={() => openTask(ev.spaceId, ev.tokenId, ev.taskId!)}
                >
                  {zh ? '任务详情' : 'Task details'} · {shortLabel(ev.taskId)}
                </button>
              )}
            </div>
          </div>
        </article>;
      })}
    </div>

    {/* Centered Viewport Task Timeline Modal */}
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
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 hover:bg-slate-100 dark:hover:bg-white/10 cursor-pointer shrink-0"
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
                {zh ? '最多显示 500 条操作，构建记录取自项目空间最近 100 条。审批显示当时的决定，申请另列当前状态。' : 'Up to 500 operations and builds from the latest 100 space records. Approvals show historical decisions. Requests include their current state.'}
              </p>
              {timeline.length === 0 ? (
                <p className="text-sm text-slate-600 dark:text-zinc-300 py-4">{zh ? '没有与此任务明确关联的记录。' : 'No explicitly linked records found.'}</p>
              ) : (
                <ol className="space-y-3">
                  {timeline.map((e) => (
                    <li key={e.key} className="border-l-2 border-indigo-400 dark:border-indigo-500 pl-3.5 py-0.5 text-sm break-words">
                      <time className="text-xs text-slate-500 dark:text-zinc-400">{auditTime(e.createdAt)}</time>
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
  </div>;
};
