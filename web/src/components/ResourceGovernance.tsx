import React, { useEffect, useRef, useState } from 'react';
import { api, GovernanceReport, GovernanceSpace, GovernanceResources } from '../api';
import { useI18n } from '../i18n';
import { formatBytes, formatCPU } from '../utils';

const candidateLabels: Record<string, [string, string]> = {
  unmounted_volume: ['未被活动 Pod 引用的卷：核查备份和预留用途', 'Volume unreferenced by active pods: check backups and reservations'],
  no_running_instances: ['无运行实例：核查待调度或失败的应用', 'No running instances: check pending or failed applications'],
  sleeping: ['已休眠：核查唤醒计划与配额', 'Sleeping: review wake schedule and quota'],
  no_recent_recorded_activity: ['30 天无近期平台活动记录：联系负责人核查；不代表无业务流量', 'No recent recorded platform activity for 30 days: ask owner; this does not measure traffic'],
};
const missingLabels: Record<string, [string, string]> = {
 namespace: ['空间命名空间', 'Space namespace'], pods: ['Pod 清单', 'Pod inventory'],
 persistentvolumeclaims: ['PVC 清单', 'PVC inventory'], cluster_connection: ['集群连接', 'Cluster connection'],
 activity_history: ['活动记录', 'Activity history'], metrics: ['实际用量指标', 'Actual usage metrics'],
 cpu_metrics: ['CPU 指标不完整或过期', 'CPU metrics incomplete or stale'], memory_metrics: ['内存指标不完整或过期', 'Memory metrics incomplete or stale'],
};
interface Props {
 clusterId: string;
 teamNames?: Record<string, string>;
 ownerNames?: Record<string, string>;
}

export function ResourceGovernance({ clusterId, teamNames, ownerNames }: Props) {
 const { lang } = useI18n(); const en = lang === 'en';
 const tr = (zh: string, english: string) => en ? english : zh;
 const [report, setReport] = useState<GovernanceReport | null>(null);
 const [group, setGroup] = useState<'space' | 'team' | 'member'>('space');
 const [busy, setBusy] = useState(false); const [error, setError] = useState(false);
 const request = useRef(0);
 const load = async () => {
  const id = ++request.current; setBusy(true); setError(false); setReport(null);
  try { const data = await api.governance(clusterId || undefined); if (id === request.current) setReport(data); }
  catch { if (id === request.current) setError(true); }
  finally { if (id === request.current) setBusy(false); }
 };
 useEffect(() => { void load(); return () => { request.current++; }; }, [clusterId]);
 const unknown = tr('未知', 'Unknown');
 const value = (n: number | null, format: (n: number) => string) => n === null ? unknown : en ? format(n) : format(n).replace(' Core',' 核');
 const rows = new Map<string, GovernanceSpace[]>(); const seen = new Set<string>();
 for (const space of report?.spaces ?? []) {
  if (seen.has(space.spaceId)) continue; seen.add(space.spaceId);
  const key = group === 'space' ? space.spaceId : group === 'team' ? space.teamId : `${space.teamId}\0${space.memberId}`;
  rows.set(key, [...(rows.get(key) ?? []), space]);
 }
 const total = (list: GovernanceSpace[], key: keyof GovernanceResources) => list.some(s => s.usage[key] === null) ? null : list.reduce((n, s) => n + s.usage[key]!, 0);
 const coverage = (list: GovernanceSpace[], cpu: boolean) => {
  if (list.some(s => s.metricsCoverage.expectedPods === null)) return unknown;
  const expected = list.reduce((n,s) => n+s.metricsCoverage.expectedPods!,0);
  if (!expected) return tr('暂无运行中的容器', 'No running pods');
  const measured = list.reduce((n,s) => n+(cpu ? s.metricsCoverage.cpuMeasuredPods : s.metricsCoverage.memoryMeasuredPods),0);
  return `${measured}/${expected} Pod`;
 };
 const stamp = (iso: string) => new Date(iso).toLocaleString(en ? 'en-US' : 'zh-CN');
 return <section data-resource-summary aria-label={tr('资源治理', 'Resource governance')} className="min-w-0 rounded-2xl border border-slate-200 bg-white p-4 text-slate-700 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 space-y-4">
  <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="text-base font-semibold">{tr('资源治理', 'Resource governance')}</h2>
   <button onClick={() => void load()} disabled={busy} className="kb-btn-secondary py-1.5 px-3 text-xs focus:ring-2 focus:ring-indigo-500 disabled:opacity-60 cursor-pointer">{busy ? tr('采集中…', 'Collecting…') : tr('刷新资源', 'Refresh resources')}</button>
  </div>
  <p className="kb-governance-note">{tr('实际用量只显示完整、有效的采样。存储卷显示申请容量。', 'Actual usage requires complete, current measurements. Storage shows requested capacity.')}</p>
  {error && <p role="alert">{tr('采集失败，请重试。', 'Collection failed. Please retry.')}</p>}
  {report && <>
   <div className="kb-usage-controls">
    <span>{tr('清单采集完成', 'Inventory collected')}: {stamp(report.sampledAt)}</span>
    <label className="gap-2 whitespace-nowrap">
      <span>{tr('汇总方式', 'Group by')}</span>
      <select value={group} onChange={e => setGroup(e.target.value as typeof group)} className="kb-input w-auto min-w-[11.5rem] py-1.5 text-sm cursor-pointer">
        <option value="space">{tr('空间', 'Space')}</option><option value="team">{tr('团队', 'Team')}</option><option value="member">{tr('负责人（空间归属）', 'Owner (space attribution)')}</option>
      </select>
    </label>
   </div>
   <div className="kb-usage-rows">{[...rows].map(([key,list]) => {
    const { name, teamId, memberId } = list[0];
    const label = group === 'space' ? name : group === 'team' ? teamNames?.[teamId] || teamId : ownerNames?.[memberId] || memberId;
    const oldest = list.map(s => s.metricsCoverage.oldestSampleAt).filter((x): x is string => !!x).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
    const newest = list.map(s => s.metricsCoverage.newestSampleAt).filter((x): x is string => !!x).sort((a, b) => Date.parse(b) - Date.parse(a))[0];
    return <article key={key} aria-label={label || tr('未归属', 'Unassigned')} className="kb-usage-row">
     <div className="kb-usage-owner"><h3 className="font-semibold break-all">{label || tr('未归属', 'Unassigned')}</h3><span>{list.length} {tr('空间', 'spaces')} · {tr('休眠', 'sleeping')}: {list.filter(s => s.sleeping).length}</span></div>
     <div className="kb-usage-metrics">
      <div className="space-y-1"><h4 className="font-semibold">CPU</h4><p>{tr('请求', 'Requested')}: {value(total(list,'cpuRequestMilli'),formatCPU)}</p><p>{tr('实际', 'Actual')}: <strong>{value(total(list,'cpuActualMilli'),formatCPU)}</strong></p>{!list.every(s => s.metricsCoverage.expectedPods === 0) && <p>{tr('实际采样覆盖', 'Measurement coverage')}: {coverage(list,true)}</p>}</div>
      <div className="space-y-1"><h4 className="font-semibold">{tr('内存', 'Memory')}</h4><p>{tr('请求', 'Requested')}: {value(total(list,'memRequestBytes'),formatBytes)}</p><p>{tr('实际', 'Actual')}: <strong>{value(total(list,'memActualBytes'),formatBytes)}</strong></p>{!list.every(s => s.metricsCoverage.expectedPods === 0) && <p>{tr('实际采样覆盖', 'Measurement coverage')}: {coverage(list,false)}</p>}</div>
      <div className="space-y-1"><h4 className="font-semibold">{tr('PVC 申请容量', 'PVC requested capacity')}</h4><p>{value(total(list,'pvcRequestBytes'),formatBytes)}</p></div>
      <div className="space-y-1"><h4 className="font-semibold">{tr('Pod 状态', 'Pod status')}</h4><p>{tr('运行', 'Running')}: {value(total(list,'runningPods'),String)}</p><p>{tr('活动总数', 'Active total')}: {value(total(list,'podCount'),String)}</p>{list.every(s => s.metricsCoverage.expectedPods === 0) && <p className="text-xs text-slate-500 dark:text-zinc-400">{tr('暂无运行中的容器', 'No running pods')}</p>}</div>
     </div>
     <p className="kb-measure-time">{oldest ? `${tr('指标时间', 'Metric timestamps')} · ${stamp(oldest)}${newest && newest !== oldest ? ` — ${stamp(newest)}` : ''}` : tr('暂未产生运行指标', 'No runtime metrics yet')}</p>
    </article>;
   })}</div>
   {!report.spaces.length && <p>{tr('此范围没有可见空间。', 'No visible spaces in this scope.')}</p>}
   <details><summary className="cursor-pointer text-sm font-medium">{tr('采集说明、闲置候选与缺失数据', 'Measurement details, review candidates and missing data')}</summary>
  <p className="text-xs leading-relaxed">{tr('申请量来自活动 Pod 的资源请求。实际用量来自各授权命名空间的 metrics.k8s.io。PVC 仅显示申请容量，不代表已写入数据量。按空间负责人归属，每个空间只计一次。', 'Requests come from active pod specifications. actual usage comes from metrics.k8s.io in authorized namespaces. PVC values are requested capacity, not stored data. Each space is counted once and attributed to its owner.')}</p>
  <p className="text-xs leading-relaxed">{tr('缺失、无权限、超过 5 分钟或覆盖不全的实际用量显示未知，不用请求量替代。汇总任一空间未知时，对应汇总也显示未知。确认无活动 Pod 时显示 0。', 'Missing, forbidden, older than 5 minutes or incomplete measurements show Unknown. requests never substitute for actual usage. A grouped value is Unknown if any included space is unknown. Confirmed absence of active pods is zero.')}</p>
    <p className="text-xs my-2">{tr('候选不代表可删除。卷仅检查活动 Pod 引用；长期活动仅检查平台记录，缺失记录不判定闲置。请进入空间核查后使用已有休眠、唤醒和配额功能。', 'Candidates are not deletion recommendations. Volumes are checked against active pod references; activity checks cover platform records only. Missing records do not imply idleness. Review in the space before using existing sleep, wake and quota controls.')}</p>
    <ul className="space-y-3">{[...rows.values()].flat().map(s => <li key={s.spaceId} className="rounded-lg border border-slate-200 dark:border-zinc-700 p-3 text-xs space-y-1 break-words">
     <a href={`#${s.environment === 'prod' || s.environment === 'production' || s.environment === '生产' ? '/production/' : '/spaces/'}${encodeURIComponent(s.spaceId)}`} className="text-indigo-700 underline dark:text-indigo-300 focus:ring-2 focus:ring-indigo-500">{s.name} → {tr('打开空间', 'Open space')}</a>
     <p>{s.clusterId} · {tr('清单采样', 'Inventory sampled')}: {stamp(s.sampledAt)}</p>
     {s.candidates.map((c,i) => <p key={i}>{candidateLabels[c.kind]?.[en ? 1 : 0] ?? tr('待核查候选', 'Review candidate')}{c.resource ? ` (${c.resource})` : ''} · {stamp(c.evidenceAt)}</p>)}
     {!s.candidates.length && <p>{tr('当前无有证据的候选。', 'No evidenced candidates in this snapshot.')}</p>}
     {!!s.missing.length && <p>{tr('缺失或未知', 'Missing or unknown')}: {s.missing.map(m => missingLabels[m]?.[en ? 1 : 0] ?? tr('未采集', 'Not collected')).join(', ')}</p>}
    </li>)}</ul>
   </details>
  </>}
 </section>;
}
