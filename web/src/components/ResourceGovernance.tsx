import React, { useEffect, useRef, useState } from 'react';
import { api, GovernanceReport, GovernanceSpace } from '../api';
import { useI18n } from '../i18n';
import { formatBytes, formatCPU } from '../utils';

const candidateLabels: Record<string, [string, string]> = {
  unmounted_volume: ['未被活动 Pod 引用的卷：核查备份和预留用途', 'Volume unreferenced by active pods: check backups and reservations'],
  no_running_instances: ['无运行实例：核查待调度或失败的应用', 'No running instances: check pending or failed applications'],
  sleeping: ['已休眠：核查唤醒计划与配额', 'Sleeping: review wake schedule and quota'],
  no_recent_recorded_activity: ['30 天无近期平台活动记录：联系负责人核查；不代表无业务流量', 'No recent recorded platform activity for 30 days: ask owner; this does not measure traffic'],
};
const missingLabels: Record<string, [string, string]> = {
  namespace: ['空间命名空间', 'Space namespace'], sleep_baseline: ['休眠前副本基线', 'Pre-sleep replica baseline'],
  pods: ['Pod', 'Pods'], persistentvolumeclaims: ['持久卷', 'PVCs'], cluster_connection: ['集群连接', 'Cluster connection'],
  activity_history: ['活动记录（未知）', 'Activity history (unknown)'], sleep_deployments: ['休眠 Deployment', 'Sleeping deployments'], sleep_statefulsets: ['休眠 StatefulSet', 'Sleeping StatefulSets'],
};
export function ResourceGovernance({ clusterId }: { clusterId: string }) {
  const { lang } = useI18n(); const en = lang === 'en';
  const tr = (zh: string, english: string) => en ? english : zh;
  const [report, setReport] = useState<GovernanceReport | null>(null);
  const [prices, setPrices] = useState({ cpuPrice: '', memoryPrice: '', storagePrice: '' });
  const [group, setGroup] = useState<'space' | 'team' | 'member'>('space');
  const [busy, setBusy] = useState(false); const [error, setError] = useState(false);
  const request = useRef(0);
  const load = async () => {
    const id = ++request.current; setBusy(true); setError(false); setReport(null);
    try { const data = await api.governance(clusterId || undefined, prices); if (id === request.current) setReport(data); }
    catch { if (id === request.current) setError(true); }
    finally { if (id === request.current) setBusy(false); }
  };
  useEffect(() => { void load(); return () => { request.current++; }; }, [clusterId]);
  const money = (v: number | null) => v === null ? '—' : v.toLocaleString(en ? 'en-US' : 'zh-CN', { maximumFractionDigits: 2 });
  const rows = new Map<string, GovernanceSpace[]>();
  for (const space of report?.spaces ?? []) {
    const key = group === 'space' ? space.spaceId : group === 'team' ? space.teamId : space.memberId;
    rows.set(key, [...(rows.get(key) ?? []), space]);
  }
  const field = 'w-full rounded-lg border border-slate-300 bg-white p-2 text-sm text-slate-900 dark:border-zinc-600 dark:bg-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-indigo-500';
  return <section aria-label={tr('资源治理', 'Resource governance')} className="min-w-0 rounded-2xl border border-slate-200 bg-white p-4 text-slate-700 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 space-y-4">
    <h2 className="text-base font-semibold">{tr('资源治理与费用估算', 'Resource governance and estimates')}</h2>
    <p className="text-xs">{tr('授权空间的请求量快照，按空间负责人归属成员。不是实际云账单；不含网络、平台开销、折扣和历史运行时长。未填价格不生成费用。', 'Request snapshots for authorized spaces, attributed to space owners. Not an actual cloud bill; excludes network, platform overhead, discounts and historical runtime. Blank prices produce no cost estimate.')}</p>
    <form onSubmit={e => { e.preventDefault(); void load(); }} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 items-end">
      {(['cpuPrice', 'memoryPrice', 'storagePrice'] as const).map((key, i) => <label key={key} className="text-xs space-y-1 block">
        <span>{[tr('CPU 单价 / 核·小时', 'CPU price / core-hour'), tr('内存单价 / GiB·小时', 'Memory price / GiB-hour'), tr('存储单价 / GiB·月', 'Storage price / GiB-month')][i]}</span>
        <input type="number" min="0" max="1000000000000" step="any" value={prices[key]} onChange={e => setPrices(p => ({ ...p, [key]: e.target.value }))} className={field} />
      </label>)}
      <button disabled={busy} className="rounded-lg bg-indigo-600 px-3 py-2 text-sm text-white hover:bg-indigo-700 focus:ring-2 focus:ring-indigo-500 disabled:opacity-60 cursor-pointer">{busy ? tr('采集中…', 'Collecting…') : tr('刷新 / 估算', 'Refresh / estimate')}</button>
    </form>
    <p className="text-xs break-words">{tr('使用同一币种：月估算 = CPU 核 × 730 × CPU 单价 + 内存 GiB × 730 × 内存单价 + PVC 申请 GiB × 存储单价。休眠减少 = 已保存副本 × 当前零副本模板请求量 × 730 × 计算单价（假设整月休眠，非历史节省）。', 'Use one currency: monthly estimate = CPU cores × 730 × CPU price + memory GiB × 730 × memory price + PVC requested GiB × storage price. Sleep reduction = saved replicas × current zero-scaled template requests × 730 × compute prices (assumes a full month asleep; not historical savings).')}</p>
    {error && <p role="alert">{tr('采集失败，请重试。', 'Collection failed. Please retry.')}</p>}
    {report && <>
      <div className="flex flex-wrap gap-3 items-center text-xs">
        <span>{tr('采样完成', 'Collection completed')}: {new Date(report.sampledAt).toLocaleString()}</span>
        <label>{tr('汇总方式', 'Group by')} <select value={group} onChange={e => setGroup(e.target.value as typeof group)} className={field}>
          <option value="space">{tr('空间', 'Space')}</option><option value="team">{tr('团队', 'Team')}</option><option value="member">{tr('成员（空间负责人）', 'Member (space owner)')}</option>
        </select></label>
        <span>{tr('Pod 与持久卷采集覆盖', 'Pod and PVC coverage')}: {report.spaces.filter(s => !s.missing.some(m => ['pods', 'persistentvolumeclaims', 'cluster_connection'].includes(m))).length}/{report.spaces.length}</span>
      </div>
      <div className="overflow-x-auto"><table className="w-full text-xs text-left">
        <thead><tr>{[tr('归属', 'Scope'), 'CPU', tr('内存', 'Memory'), tr('存储', 'Storage'), tr('运行 Pod / 休眠空间', 'Running pods / sleeping spaces'), tr('月估算 / 休眠减少', 'Monthly / sleep reduction')].map(h => <th key={h} className="p-2 whitespace-nowrap">{h}</th>)}</tr></thead>
        <tbody>{[...rows].map(([key, list]) => {
          const complete = !list.some(s => s.missing.some(m => ['pods', 'persistentvolumeclaims', 'cluster_connection'].includes(m)));
          const sum = (f: (s: GovernanceSpace) => number) => list.reduce((n, s) => n + f(s), 0);
          const cost = list.every(s => s.monthlyEstimate !== null) ? sum(s => s.monthlyEstimate!) : null;
          const sleeping = list.filter(s => s.sleeping);
          const reduction = sleeping.length && sleeping.every(s => s.monthlySleepingReduction !== null) ? sleeping.reduce((n,s) => n+s.monthlySleepingReduction!,0) : null;
          return <tr key={key} className="border-t border-slate-200 dark:border-zinc-700">
            <td className="p-2 break-all">{group === 'space' ? list[0].name : key || tr('未归属', 'Unassigned')}{!complete && <span> · {tr('部分数据', 'Partial')}</span>}</td>
            <td className="p-2 whitespace-nowrap">{formatCPU(sum(s => s.usage.cpuRequestMilli))}</td><td className="p-2 whitespace-nowrap">{formatBytes(sum(s => s.usage.memRequestBytes))}</td><td className="p-2 whitespace-nowrap">{formatBytes(sum(s => s.usage.storageBytes))}</td>
            <td className="p-2">{sum(s => s.usage.runningPods)} / {sleeping.length}</td><td className="p-2 whitespace-nowrap">{money(cost)} / {money(reduction)}</td>
          </tr>;
        })}</tbody>
      </table></div>
      {!report.spaces.length && <p>{tr('此范围没有可见空间。', 'No visible spaces in this scope.')}</p>}
      <details><summary className="cursor-pointer text-sm font-medium">{tr('排查候选、证据与缺失数据', 'Review candidates, evidence and missing data')}</summary>
        <p className="text-xs my-2">{tr('候选不代表可删除。卷仅检查活动 Pod 引用；长期活动仅检查平台记录，缺失记录不判定闲置。请进入空间核查后使用已有休眠、唤醒和配额功能。', 'Candidates are not deletion recommendations. Volumes are checked against active pod references; activity checks cover platform records only. Missing records do not imply idleness. Review in the space before using existing sleep, wake and quota controls.')}</p>
        <ul className="space-y-3">{report.spaces.map(s => <li key={s.spaceId} className="rounded-lg border border-slate-200 dark:border-zinc-700 p-3 text-xs space-y-1 break-words">
          <a href={`#/spaces/${encodeURIComponent(s.spaceId)}`} className="text-indigo-700 underline dark:text-indigo-300 focus:ring-2 focus:ring-indigo-500">{s.name} → {tr('打开空间', 'Open space')}</a>
          <p>{s.clusterId} · {new Date(s.sampledAt).toLocaleString()}</p>
          {s.candidates.map((c,i) => <p key={i}>{candidateLabels[c.kind]?.[en ? 1 : 0] ?? c.kind}{c.resource ? ` (${c.resource})` : ''} · {new Date(c.evidenceAt).toLocaleString()}</p>)}
          {!s.candidates.length && <p>{tr('当前无有证据的候选。', 'No evidenced candidates in this snapshot.')}</p>}
          {!!s.missing.length && <p>{tr('缺失', 'Missing')}: {s.missing.map(m => missingLabels[m]?.[en ? 1 : 0] ?? m).join(', ')}</p>}
        </li>)}</ul>
      </details>
    </>}
  </section>;
}
