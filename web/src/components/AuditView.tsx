import React, { useEffect, useRef, useState } from 'react';
import { RefreshCw, FileSpreadsheet } from 'lucide-react';
import { api, AuditEvent, AuditTaskDetail, Space, KubeconfigToken } from '../api';
import { useI18n } from '../i18n';
import { formatTime } from '../utils';

export const AuditView: React.FC<{ selectedClusterId: string }> = ({ selectedClusterId }) => {
  const { lang } = useI18n();
  const zh = lang === 'zh';
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [tokens, setTokens] = useState<KubeconfigToken[]>([]);
  const [spaceId, setSpaceId] = useState('');
  const [tokenId, setTokenId] = useState('');
  const [taskId, setTaskId] = useState('');
  const [username, setUsername] = useState('');
  const [verb, setVerb] = useState('');
  const [onlyExec, setOnlyExec] = useState(false);
  const [onlyDenied, setOnlyDenied] = useState(false);
  const [detail, setDetail] = useState<AuditTaskDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const generation = useRef(0);
  const load = async () => {
    const seq = ++generation.current;
    setLoading(true); setError(''); setDetail(null);
    try {
      const result = await api.listAudit({ clusterId: selectedClusterId || undefined, spaceId: spaceId || undefined, tokenId: tokenId || undefined, taskId: taskId || undefined, username: username || undefined, verb: verb || undefined, onlyExec, onlyDenied, limit: 200 });
      if (seq === generation.current) setEvents(result.items || []);
    } catch { if (seq === generation.current) { setEvents([]); setError(zh ? '加载失败，请检查审计权限并重试。' : 'Could not load audit. Check your audit permissions and retry.'); } }
    finally { if (seq === generation.current) setLoading(false); }
  };
  useEffect(() => {
    let active = true;
    ++generation.current; setSpaceId(''); setTokenId(''); setTokens([]); setDetail(null); setEvents([]);
    api.listSpaces(selectedClusterId || undefined).then(r => { if (active) setSpaces(r.items || []); }).catch(() => { if (active) setSpaces([]); });
    return () => { active = false; ++generation.current; };
  }, [selectedClusterId]);
  useEffect(() => {
    let active = true;
    setTokenId(''); setDetail(null);
    if (!spaceId) { setTokens([]); return; }
    api.listTokens(spaceId).then(r => { if (active) setTokens(r.items || []); }).catch(() => { if (active) setTokens([]); });
    return () => { active = false; };
  }, [spaceId]);
  useEffect(() => { load(); }, [selectedClusterId, spaceId, tokenId, verb, onlyExec, onlyDenied]);
  const openTask = async (space: string, credential: string, task: string) => {
    if (!space || !credential || !task) return;
    const seq = ++generation.current;
    setLoading(true); setDetail(null); setError('');
    try { const result = await api.getAuditTask(space, credential, task); if (seq === generation.current) setDetail(result); }
    catch { if (seq === generation.current) setError(zh ? '任务不可用或无访问权限。' : 'Task unavailable or access denied.'); }
    finally { if (seq === generation.current) setLoading(false); }
  };
  const timeline = detail ? [
    ...detail.timeline.map(e => ({ ...e, key: `${e.kind}-${e.id}` })),
    ...detail.items.map(e => ({ key: `proxy-${e.id}`, kind: 'proxy', id: `${e.verb} ${e.resource}/${e.name || ''}`, status: `${e.denied ? (zh ? '拦截' : 'Denied') : (zh ? '结果' : 'Result')} ${e.statusCode}`, actor: e.username, currentStatus: undefined, createdAt: e.createdAt })),
  ].sort((a, b) => a.createdAt.localeCompare(b.createdAt)) : [];
  const kindLabel = (kind: string) => ({ request: zh ? '申请' : 'Request', approval: zh ? '审批' : 'Approval', lease_expiry: zh ? '租约到期（不代表回收）' : 'Lease elapsed (not reclamation)', build: zh ? '构建' : 'Build', proxy: zh ? '代理操作' : 'Proxy operation' }[kind] || kind);
  return <div className="space-y-5 min-w-0">
    <div className="flex flex-wrap justify-between gap-3">
      <div><h1 className="text-xl font-bold text-slate-900 dark:text-white flex items-center gap-2"><FileSpreadsheet className="w-5 h-5" />{zh ? '任务与操作审计' : 'Task & operation audit'}</h1>
        <p className="text-sm text-slate-600 dark:text-zinc-300 mt-1">{zh ? '仅按显式标识关联，同一空间内不同凭据的任务独立。历史无标识操作保留。' : 'Explicit correlation only. Tasks are isolated by Space and credential. Unlabelled history is preserved.'}</p></div>
      <button className="kb-btn-secondary" onClick={async () => { try { await api.exportAuditCSV({ clusterId: selectedClusterId || undefined, spaceId: spaceId || undefined, tokenId: tokenId || undefined, taskId: taskId || undefined, username: username || undefined, verb: verb || undefined, onlyExec, onlyDenied }); } catch { setError(zh ? '导出失败，请重试。' : 'Export failed. Please retry.'); } }}>{zh ? '导出操作 CSV' : 'Export operations CSV'}</button>
      <button className="kb-btn-secondary" onClick={load} disabled={loading}><RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin motion-reduce:animate-none' : ''}`} />{zh ? '刷新' : 'Refresh'}</button>
    </div>
    <form className="kb-card p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 text-sm" onSubmit={e => { e.preventDefault(); load(); }}>
      <label>{zh ? '空间' : 'Space'}<select className="kb-input w-full mt-1" value={spaceId} onChange={e => setSpaceId(e.target.value)}><option value="">{zh ? '所有可见空间' : 'All visible Spaces'}</option>{spaces.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
      <label>{zh ? '凭据' : 'Credential'}<select className="kb-input w-full mt-1" value={tokenId} onChange={e => setTokenId(e.target.value)} disabled={!spaceId}><option value="">{zh ? '所有可见凭据' : 'All visible credentials'}</option>{tokens.map(t => <option key={t.id} value={t.id}>{t.name} · {t.username} · {t.id}</option>)}</select></label>
      <label>{zh ? '任务标识（非敏感）' : 'Task ID (non-sensitive)'}<input className="kb-input w-full mt-1" value={taskId} maxLength={64} pattern="[A-Za-z0-9][A-Za-z0-9._-]{0,63}" onChange={e => { setTaskId(e.target.value); setDetail(null); }} placeholder="task-42" /></label>
      <label>{zh ? '操作者' : 'Actor'}<input className="kb-input w-full mt-1" value={username} onChange={e => setUsername(e.target.value)} /></label>
      <label>{zh ? '操作类型' : 'Verb'}<select className="kb-input w-full mt-1" value={verb} onChange={e => setVerb(e.target.value)}><option value="">{zh ? '全部操作' : 'All verbs'}</option>{['create', 'update', 'patch', 'delete', 'exec', 'portforward', 'reuse'].map(v => <option key={v} value={v}>{v}</option>)}</select></label>
      <label className="inline-flex gap-2 items-center cursor-pointer"><input type="checkbox" checked={onlyExec} onChange={e => setOnlyExec(e.target.checked)} />{zh ? '仅容器 Exec' : 'Exec only'}</label>
      <label className="inline-flex gap-2 items-center cursor-pointer"><input type="checkbox" checked={onlyDenied} onChange={e => setOnlyDenied(e.target.checked)} />{zh ? '仅拦截' : 'Denied only'}</label>
      <div className="flex flex-wrap gap-2 items-end"><button className="kb-btn-primary" type="submit" disabled={loading}>{zh ? '查询操作' : 'Search operations'}</button><button className="kb-btn-secondary" type="button" disabled={loading || !spaceId || !tokenId || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(taskId)} onClick={() => openTask(spaceId, tokenId, taskId)}>{zh ? '任务详情' : 'Task details'}</button></div>
    </form>
    {error && <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">{error}</p>}
    {detail && <section className="kb-card p-4 space-y-3" aria-label={zh ? '任务时间线' : 'Task timeline'}>
      <h2 className="font-semibold break-all">{zh ? '任务时间线' : 'Task timeline'} · {detail.taskId}</h2>
      <p className="text-xs text-slate-600 dark:text-zinc-300 break-all">{detail.spaceId} · {detail.tokenId}</p>
      <p className="text-xs text-slate-600 dark:text-zinc-300">{zh ? '操作最多 500 条；构建来自空间最近 100 条记录。审批展示真实历史决定；申请另列当前状态。' : 'Up to 500 operations; builds from the latest 100 Space records. Approvals show the recorded decision; requests also show their current state.'}</p>
      {timeline.length === 0 && <p className="text-sm">{zh ? '未找到该任务的显式关联记录。' : 'No explicitly linked records found.'}</p>}
      <ol className="space-y-3">{timeline.map(e => <li key={e.key} className="border-l-2 border-indigo-300 dark:border-indigo-500 pl-3 text-sm break-words"><time className="text-xs text-slate-600 dark:text-zinc-300">{formatTime(e.createdAt)}</time><div>{kindLabel(e.kind)} · {e.id}</div><div className="font-medium">{({ submitted: zh ? '已提交' : 'Submitted', approved: zh ? '曾批准' : 'Approved', rejected: zh ? '已拒绝' : 'Rejected', lease_elapsed_not_reclamation: zh ? '租约到期，不代表资源已回收' : 'Lease elapsed; resource reclamation is not confirmed' } as Record<string, string>)[e.status] || e.status} · {e.actor || '—'}</div>{e.currentStatus && <div className="text-xs text-slate-600 dark:text-zinc-300">{zh ? '申请当前状态' : 'Current request status'}: {e.currentStatus}</div>}</li>)}</ol>
    </section>}
    <div className="kb-card p-4 space-y-3" aria-busy={loading}>
      <p className="text-xs text-slate-600 dark:text-zinc-300">{zh ? '最近最多 200 条匹配操作；点击任务查看完整关联范围。仅申请或构建的任务可通过上方任务详情查询。' : 'Latest 200 matching operations. Select a task to inspect its links. For request/build-only tasks, use Task details above.'}</p>
      {!loading && events.length === 0 && <p className="text-sm py-6 text-center">{zh ? '没有匹配的操作记录。' : 'No matching operations.'}</p>}
      {events.map(ev => <article key={ev.id} className="border-t border-slate-200 dark:border-white/10 pt-3 grid sm:grid-cols-2 gap-2 text-sm break-words">
        <div><time className="text-xs text-slate-600 dark:text-zinc-300">{formatTime(ev.createdAt)}</time><div>{ev.username} · {ev.namespace || '—'}</div><div className="font-medium break-all">{ev.verb} {ev.resource}/{ev.name || '—'}</div></div>
        <div><span className={ev.statusCode >= 400 ? 'text-rose-700 dark:text-rose-300' : 'text-emerald-700 dark:text-emerald-300'}>{ev.denied ? (zh ? '拦截' : 'Denied') : (zh ? '结果' : 'Result')} {ev.statusCode} · {ev.durationMs}ms</span><div>{ev.taskId && ev.spaceId && ev.tokenId ? <button className="text-indigo-700 dark:text-indigo-300 underline cursor-pointer rounded focus-visible:outline focus-visible:outline-2" onClick={() => openTask(ev.spaceId, ev.tokenId, ev.taskId!)}>{ev.taskId} · {ev.tokenName || ev.tokenId}</button> : <span className="text-slate-600 dark:text-zinc-300">{zh ? '无任务标识' : 'No task ID'}</span>}</div></div>
      </article>)}
    </div>
  </div>;
};
