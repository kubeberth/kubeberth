import React, { useEffect, useState } from 'react';
import { Activity, AlertTriangle, CheckCircle2, Clock, ExternalLink, FileText, RefreshCw, ShieldAlert, X } from 'lucide-react';
import { api, AuditEvent, PortalSpaceOverviewResponse, ResourceItem, ResourceRequest } from '../api';
import { formatTime } from '../utils';
import { resourceLabels, shortLabel, verbLabels } from './auditLabels';

interface Props {
  spaceId: string;
  spaceName: string;
  zh: boolean;
  onClose: () => void;
}

type DrawerTab = 'services' | 'requests' | 'blocked';

export const PortalSpaceInspector: React.FC<Props> = ({ spaceId, spaceName, zh, onClose }) => {
  const [tab, setTab] = useState<DrawerTab>('services');
  const [data, setData] = useState<PortalSpaceOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [errMsg, setErrMsg] = useState('');
  const [logPod, setLogPod] = useState<string | null>(null);
  const [logText, setLogText] = useState('');
  const [logLoading, setLogLoading] = useState(false);

  const load = async () => {
    setLoading(true);
    setErrMsg('');
    try {
      const res = await api.portalSpaceOverview(spaceId);
      setData(res);
    } catch (e: any) {
      setErrMsg(e.message || (zh ? '加载失败' : 'Failed to load'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, [spaceId]);

  const openLogs = async (podName: string) => {
    setLogPod(podName);
    setLogLoading(true);
    setLogText('');
    try {
      const res = await api.portalPodLogs(spaceId, podName);
      setLogText(res.logs || (zh ? '暂无日志输出' : 'No log output yet'));
    } catch (e: any) {
      setLogText(e.message || (zh ? '读取日志失败' : 'Failed to load logs'));
    } finally {
      setLogLoading(false);
    }
  };

  const resources = data?.resources || [];
  const workloads = resources.filter((r) => ['Deployment', 'StatefulSet', 'DaemonSet'].includes(r.kind));
  const services = resources.filter((r) => r.kind === 'Service');
  const pods = resources.filter((r) => r.kind === 'Pod');
  const requests = data?.requests || [];
  const blocked = data?.blockedEvents || [];

  const statusTone = (status?: string) => {
    const s = (status || '').toLowerCase();
    if (s.includes('running') || s.includes('ready') || s.includes('active') || s.includes('1/1') || s.includes('2/2') || s.includes('available') || s === 'healthy') {
      return 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300';
    }
    if (s.includes('fail') || s.includes('error') || s.includes('crash') || s.includes('oom') || s.includes('backoff')) {
      return 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300';
    }
    return 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300';
  };

  const reqTypeLabel = (type: string) => {
    const map: Record<string, string> = zh
      ? { storage: '存储卷申请', route: '访问入口申请', nodeport: '外部端口申请', quota: '配额调整', release_prod: '生产发布', production_change: '生产变更' }
      : { storage: 'Storage', route: 'Route', nodeport: 'NodePort', quota: 'Quota', release_prod: 'Prod Release', production_change: 'Prod Change' };
    return map[type] || type;
  };

  const reqStatusBadge = (rq: ResourceRequest) => {
    if (rq.status === 'approved') return { label: zh ? '已通过' : 'Approved', cls: 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' };
    if (rq.status === 'rejected') return { label: zh ? '已拒绝' : 'Rejected', cls: 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300' };
    if (rq.status === 'expired') return { label: zh ? '已过期' : 'Expired', cls: 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300' };
    return { label: zh ? '待审批' : 'Pending', cls: 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300' };
  };

  const renderEventTitle = (ev: AuditEvent) => {
    const verb = zh ? verbLabels[ev.verb] || shortLabel(ev.verb) : shortLabel(ev.verb);
    const res = zh ? resourceLabels[ev.resource?.toLowerCase()] || shortLabel(ev.resource) : shortLabel(ev.resource);
    return `${verb} ${res}${ev.name ? ` · ${ev.name}` : ''}`;
  };

  const renderResourceRow = (r: ResourceItem) => (
    <div
      key={`${r.kind}-${r.name}`}
      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-lg bg-slate-50/80 dark:bg-zinc-900/70 border border-slate-200/70 dark:border-white/10 text-xs"
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="px-1.5 py-0.5 rounded bg-slate-200/70 dark:bg-white/10 text-[10px] kb-mono text-slate-700 dark:text-zinc-300">
            {r.kind}
          </span>
          <span className="font-semibold text-slate-900 dark:text-white kb-mono truncate">{r.name}</span>
          {r.status && (
            <span className={`px-2 py-0.5 rounded-full text-[10px] font-medium ${statusTone(r.status)}`}>
              {r.status}
            </span>
          )}
        </div>
        {(r.ready || (r.images && r.images.length > 0) || (r.ports && r.ports.length > 0)) && (
          <div className="text-[11px] text-slate-500 dark:text-zinc-400 kb-mono mt-0.5 truncate">
            {[
              r.ready ? `${zh ? '就绪' : 'Ready'} ${r.ready}` : '',
              r.ports && r.ports.length > 0 ? `${zh ? '端口' : 'Ports'} ${r.ports.join(', ')}` : '',
              r.images && r.images.length > 0 ? r.images.join(', ') : '',
            ].filter(Boolean).join(' · ')}
          </div>
        )}
      </div>
      {r.kind === 'Pod' && (
        <button
          type="button"
          onClick={() => openLogs(r.name)}
          className="kb-btn-secondary py-1 px-2 text-[11px] shrink-0"
        >
          <FileText className="w-3 h-3" />
          {zh ? '查看日志' : 'Logs'}
        </button>
      )}
    </div>
  );

  return (
    <div className="mt-3 rounded-xl bg-white dark:bg-zinc-950 border border-slate-200/90 dark:border-white/10 p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-100 dark:border-white/10">
        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            onClick={() => setTab('services')}
            className={`px-2.5 py-1 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
              tab === 'services'
                ? 'bg-indigo-600 text-white'
                : 'text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-white/10'
            }`}
          >
            <Activity className="inline w-3.5 h-3.5 mr-1" />
            {zh ? `服务与实例 (${workloads.length + pods.length})` : `Services & Pods (${workloads.length + pods.length})`}
          </button>
          <button
            type="button"
            onClick={() => setTab('requests')}
            className={`px-2.5 py-1 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
              tab === 'requests'
                ? 'bg-indigo-600 text-white'
                : 'text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-white/10'
            }`}
          >
            <Clock className="inline w-3.5 h-3.5 mr-1" />
            {zh ? `申请进度 (${requests.length})` : `Requests (${requests.length})`}
          </button>
          <button
            type="button"
            onClick={() => setTab('blocked')}
            className={`px-2.5 py-1 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
              tab === 'blocked'
                ? 'bg-indigo-600 text-white'
                : 'text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-white/10'
            }`}
          >
            <ShieldAlert className="inline w-3.5 h-3.5 mr-1" />
            {zh ? `护栏拦截 (${blocked.length})` : `Blocked (${blocked.length})`}
          </button>
        </div>
        <div className="flex items-center gap-1.5">
          <button type="button" onClick={load} disabled={loading} className="kb-btn-secondary py-1 px-2 text-[11px]">
            <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
            {zh ? '刷新' : 'Refresh'}
          </button>
          <button type="button" onClick={onClose} aria-label={zh ? '收起' : 'Close'} className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {errMsg && (
        <div className="text-xs text-rose-600 dark:text-rose-300 bg-rose-50 dark:bg-rose-500/10 rounded-lg p-2.5">
          {errMsg}
        </div>
      )}

      {loading && !data ? (
        <div className="text-xs text-slate-400 py-4 text-center">{zh ? `正在读取 ${spaceName} 实时状态…` : `Loading ${spaceName} status…`}</div>
      ) : tab === 'services' ? (
        <div className="space-y-3">
          {data?.clusterError && (
            <div className="text-xs text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-500/10 rounded-lg p-2.5 flex items-center gap-2">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              <span>{zh ? `暂时无法连接集群获取实时资源：${data.clusterError}` : `Unable to reach cluster: ${data.clusterError}`}</span>
            </div>
          )}

          {data?.accessUrls && data.accessUrls.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 text-xs bg-emerald-50/70 dark:bg-emerald-500/10 border border-emerald-200/70 dark:border-emerald-400/20 rounded-lg px-3 py-2">
              <span className="font-medium text-emerald-800 dark:text-emerald-200">{zh ? '已批准访问地址：' : 'Access URLs:'}</span>
              {data.accessUrls.map((u) => (
                <a key={u} href={u} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 kb-mono text-emerald-700 dark:text-emerald-300 hover:underline">
                  {u}
                  <ExternalLink className="w-3 h-3" />
                </a>
              ))}
            </div>
          )}

          {workloads.length === 0 && pods.length === 0 && services.length === 0 ? (
            <div className="text-xs text-slate-500 dark:text-zinc-400 py-4 text-center">
              {zh
                ? '这个空间暂时还没有运行中的服务。使用「连接指引」接入 AI 工具后部署的应用会实时显示在这里。'
                : 'No running services in this space yet. Deploy an app via your AI tool to inspect it here.'}
            </div>
          ) : (
            <div className="space-y-2">
              {workloads.map(renderResourceRow)}
              {services.map(renderResourceRow)}
              {pods.map(renderResourceRow)}
            </div>
          )}

          {logPod && (
            <div className="rounded-xl bg-slate-950 text-slate-100 p-3 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="kb-mono text-cyan-300">{zh ? `实例日志 · ${logPod}` : `Pod logs · ${logPod}`}</span>
                <div className="flex items-center gap-2">
                  <button type="button" onClick={() => openLogs(logPod)} className="text-slate-300 hover:text-white cursor-pointer">
                    {zh ? '刷新日志' : 'Refresh'}
                  </button>
                  <button type="button" onClick={() => setLogPod(null)} className="text-slate-400 hover:text-white cursor-pointer">
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
              <pre className="text-[11px] leading-relaxed kb-mono max-h-64 overflow-auto whitespace-pre-wrap break-all">
                {logLoading ? (zh ? '日志加载中…' : 'Loading logs…') : logText}
              </pre>
            </div>
          )}
        </div>
      ) : tab === 'requests' ? (
        requests.length === 0 ? (
          <div className="text-xs text-slate-500 dark:text-zinc-400 py-4 text-center">
            {zh ? '该空间暂无资源或变更申请记录。' : 'No resource requests for this space yet.'}
          </div>
        ) : (
          <div className="space-y-2">
            {requests.map((rq) => {
              const badge = reqStatusBadge(rq);
              return (
                <div key={rq.id} className="p-3 rounded-lg bg-slate-50/80 dark:bg-zinc-900/70 border border-slate-200/70 dark:border-white/10 text-xs space-y-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-slate-900 dark:text-white">
                        {reqTypeLabel(rq.type)}
                        {rq.volumeName || rq.serviceName || rq.resourceName ? ` · ${rq.volumeName || rq.serviceName || rq.resourceName}` : ''}
                        {rq.size ? ` · ${rq.size}` : ''}
                      </span>
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-medium ${badge.cls}`}>{badge.label}</span>
                    </div>
                    <span className="kb-mono text-[11px] text-slate-400 whitespace-nowrap">{formatTime(rq.createdAt)}</span>
                  </div>
                  {rq.reason && <div className="text-slate-600 dark:text-zinc-300">{zh ? `用途：${rq.reason}` : `Reason: ${rq.reason}`}</div>}
                  {rq.rejectReason && (
                    <div className="text-rose-600 dark:text-rose-300">
                      {zh ? `拒绝原因：${rq.rejectReason}` : `Rejected reason: ${rq.rejectReason}`}
                    </div>
                  )}
                  {rq.reviewedBy && (
                    <div className="text-slate-500 dark:text-zinc-400">
                      {zh ? `处理人：${rq.reviewedBy}` : `Reviewed by: ${rq.reviewedBy}`}
                    </div>
                  )}
                  {rq.accessUrl && (
                    <a href={rq.accessUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 kb-mono text-indigo-600 dark:text-indigo-400 hover:underline">
                      {rq.accessUrl}
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  )}
                </div>
              );
            })}
          </div>
        )
      ) : blocked.length === 0 ? (
        <div className="text-xs text-slate-500 dark:text-zinc-400 py-4 text-center flex items-center justify-center gap-1.5">
          <CheckCircle2 className="w-4 h-4 text-emerald-500" />
          {zh ? '近期没有被安全护栏拦截的操作。' : 'No blocked operations recently.'}
        </div>
      ) : (
        <div className="space-y-2">
          {blocked.map((ev) => (
            <div key={ev.id} className="p-3 rounded-lg bg-rose-50/60 dark:bg-rose-500/10 border border-rose-200/70 dark:border-rose-400/20 text-xs space-y-1">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-rose-800 dark:text-rose-200">{renderEventTitle(ev)}</span>
                <span className="kb-mono text-[11px] text-rose-600/80 dark:text-rose-300/80 whitespace-nowrap">{formatTime(ev.createdAt)}</span>
              </div>
              {ev.detail && <div className="text-rose-700 dark:text-rose-300 break-words">{ev.detail}</div>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
