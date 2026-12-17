import React, { useEffect, useState } from 'react';
import { Download, FileSpreadsheet, RefreshCw, ShieldAlert } from 'lucide-react';
import { api, AuditEvent } from '../api';
import { useI18n } from '../i18n';
import { formatTime } from '../utils';

interface Props {
  selectedClusterId: string;
}

export const AuditView: React.FC<Props> = ({ selectedClusterId }) => {
  const { lang, t } = useI18n();
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [username, setUsername] = useState('');
  const [verb, setVerb] = useState('');
  const [onlyDenied, setOnlyDenied] = useState(false);
  const [onlyExec, setOnlyExec] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const res = await api.listAudit({
        clusterId: selectedClusterId || undefined,
        username: username.trim() || undefined,
        verb: verb || undefined,
        onlyExec: onlyExec || undefined,
        limit: 200,
      });
      const list = res.items || [];
      setEvents(onlyDenied ? list.filter((e) => e.denied) : list);
    } catch {
      setEvents([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, [selectedClusterId, verb, onlyDenied, onlyExec]);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight flex items-center gap-2">
            <FileSpreadsheet className="w-5 h-5 text-indigo-500" />
            {lang === 'zh' ? '全局合规审计日志' : 'Global Compliance Audit Log'}
          </h1>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
            {lang === 'zh'
              ? '全量持久化记录每一次 AI Kubeconfig 写操作、护栏拦截与终端 Exec 行为，支持一键导出 CSV 留档'
              : 'Persistent audit trail of every AI Kubeconfig mutation, guardrail denial, and exec session with 1-click CSV export'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() =>
              api.exportAuditCSV({
                clusterId: selectedClusterId || undefined,
                username: username.trim() || undefined,
                verb: verb || undefined,
                onlyExec: onlyExec || undefined,
                onlyDenied: onlyDenied || undefined,
              })
            }
            className="kb-btn-primary"
          >
            <Download className="w-4 h-4" />
            {lang === 'zh' ? '导出 CSV 留档' : 'Export CSV'}
          </button>
          <button onClick={load} className="kb-btn-secondary">
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            {t.common.refresh}
          </button>
        </div>
      </div>

      {/* Filters */}
      <div className="kb-card p-4 flex flex-wrap items-center gap-3 text-xs">
        <input
          placeholder={lang === 'zh' ? '按用户名筛选 (如 alice)...' : 'Filter by username...'}
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && load()}
          className="kb-input w-48"
        />
        <select value={verb} onChange={(e) => setVerb(e.target.value)} className="kb-input w-36">
          <option value="">{lang === 'zh' ? '全部操作 (Verb)' : 'All Verbs'}</option>
          <option value="create">create</option>
          <option value="update">update</option>
          <option value="patch">patch</option>
          <option value="delete">delete</option>
          <option value="exec">exec</option>
        </select>
        <label className="inline-flex items-center gap-1.5 cursor-pointer text-slate-700 dark:text-zinc-300">
          <input type="checkbox" checked={onlyDenied} onChange={(e) => setOnlyDenied(e.target.checked)} />
          {lang === 'zh' ? '仅看护栏拦截 (Denied)' : 'Denied Only'}
        </label>
        <label className="inline-flex items-center gap-1.5 cursor-pointer text-slate-700 dark:text-zinc-300">
          <input type="checkbox" checked={onlyExec} onChange={(e) => setOnlyExec(e.target.checked)} />
          {lang === 'zh' ? '仅看容器 Exec' : 'Exec Only'}
        </label>
        <button onClick={load} className="kb-btn-secondary py-1.5 px-3">
          {lang === 'zh' ? '查询' : 'Search'}
        </button>
      </div>

      {/* Table */}
      <div className="kb-card p-4 overflow-x-auto">
        {events.length === 0 ? (
          <div className="text-xs text-slate-400 py-10 text-center">{t.common.empty}</div>
        ) : (
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-slate-500 border-b border-slate-200/70 dark:border-white/10">
                <th className="pb-2.5 pr-3">Time</th>
                <th className="pb-2.5 pr-3">Actor</th>
                <th className="pb-2.5 pr-3">Namespace</th>
                <th className="pb-2.5 pr-3">Action</th>
                <th className="pb-2.5 pr-3">Resource</th>
                <th className="pb-2.5 pr-3">Status</th>
                <th className="pb-2.5">Detail</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-white/5">
              {events.map((ev) => (
                <tr key={ev.id} className="hover:bg-slate-50/70 dark:hover:bg-white/[0.02]">
                  <td className="py-2.5 pr-3 kb-mono text-slate-500 whitespace-nowrap">{formatTime(ev.createdAt)}</td>
                  <td className="py-2.5 pr-3 whitespace-nowrap">
                    <span className="font-semibold text-slate-900 dark:text-white">@{ev.username}</span>
                    {ev.tokenName && <span className="text-slate-400 kb-mono ml-1 text-[10px]">({ev.tokenName})</span>}
                  </td>
                  <td className="py-2.5 pr-3 kb-mono text-slate-600 dark:text-zinc-300 whitespace-nowrap">ns/{ev.namespace || '-'}</td>
                  <td className="py-2.5 pr-3 whitespace-nowrap">
                    <span className="px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 kb-mono uppercase text-[10px]">
                      {ev.verb}
                    </span>
                  </td>
                  <td className="py-2.5 pr-3 kb-mono text-slate-700 dark:text-zinc-200 whitespace-nowrap">
                    {ev.resource}
                    {ev.name ? `/${ev.name}` : ''}
                  </td>
                  <td className="py-2.5 pr-3 whitespace-nowrap">
                    {ev.denied ? (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 font-semibold text-[10px]">
                        <ShieldAlert className="w-3 h-3" />
                        BLOCKED ({ev.statusCode})
                      </span>
                    ) : (
                      <span className="px-2 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 kb-mono text-[10px]">
                        {ev.statusCode} · {ev.durationMs}ms
                      </span>
                    )}
                  </td>
                  <td className="py-2.5 text-slate-500 dark:text-zinc-400 max-w-md truncate" title={ev.detail || ''}>
                    {ev.detail || '-'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
};
