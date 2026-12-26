import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  GovernanceReport,
  GovernanceResources,
  GovernanceSpace,
  ResourceQuotaSpec,
  Team,
  UsageSummary,
} from '../api';
import { formatEnvLabel } from '../envLabel';
import { useI18n } from '../i18n';
import { formatBytes, formatCPU } from '../utils';

const candidateLabels: Record<string, [string, string]> = {
  unmounted_volume: [
    '未被活动 Pod 引用的卷：核查备份和预留用途',
    'Volume unreferenced by active pods: check backups and reservations',
  ],
  no_running_instances: [
    '无运行实例：核查待调度或失败的应用',
    'No running instances: check pending or failed applications',
  ],
  sleeping: [
    '已休眠：核查唤醒计划与配额',
    'Sleeping: review wake schedule and quota',
  ],
  no_recent_recorded_activity: [
    '30 天无近期平台活动记录：联系负责人核查；不代表无业务流量',
    'No recent recorded platform activity for 30 days: ask owner; this does not measure traffic',
  ],
};

const missingLabels: Record<string, [string, string]> = {
  namespace: ['空间命名空间', 'Space namespace'],
  pods: ['Pod 清单', 'Pod inventory'],
  persistentvolumeclaims: ['PVC 清单', 'PVC inventory'],
  cluster_connection: ['集群连接', 'Cluster connection'],
  activity_history: ['活动记录', 'Activity history'],
  metrics: ['实际用量指标', 'Actual usage metrics'],
  cpu_metrics: ['CPU 指标不完整或过期', 'CPU metrics incomplete or stale'],
  memory_metrics: ['内存指标不完整或过期', 'Memory metrics incomplete or stale'],
};

type GroupMode = 'space' | 'team' | 'member' | 'creator';

interface Props {
  clusterId: string;
  teamNames?: Record<string, string>;
  ownerNames?: Record<string, string>;
  teams?: Team[];
}

function parseCpuMilli(raw?: string): number {
  if (!raw) return 0;
  const s = raw.trim().toLowerCase();
  if (!s) return 0;
  if (s.endsWith('m')) {
    const v = parseFloat(s.slice(0, -1));
    return Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
  }
  const v = parseFloat(s);
  return Number.isFinite(v) && v > 0 ? Math.round(v * 1000) : 0;
}

function parseQuotaBytes(raw?: string): number {
  if (!raw) return 0;
  const m = raw.trim().match(/^(\d+(?:\.\d+)?)\s*([a-zA-Z]*)$/);
  if (!m) return 0;
  const val = parseFloat(m[1]);
  if (!Number.isFinite(val) || val <= 0) return 0;
  const unit = (m[2] || '').toLowerCase();
  const Gi = 1024 ** 3;
  const Mi = 1024 ** 2;
  const Ki = 1024;
  if (unit === 'ti' || unit === 't') return val * 1024 * Gi;
  if (unit === 'gi' || unit === 'g' || unit === '') return val * Gi;
  if (unit === 'mi' || unit === 'm') return val * Mi;
  if (unit === 'ki' || unit === 'k') return val * Ki;
  return val;
}

function hasSpaceQuota(q?: ResourceQuotaSpec): boolean {
  if (!q) return false;
  return (
    parseCpuMilli(q.cpuLimit) > 0 ||
    parseQuotaBytes(q.memoryLimit) > 0 ||
    parseQuotaBytes(q.storageLimit) > 0 ||
    (q.maxPods || 0) > 0
  );
}

export function ResourceGovernance({ clusterId, teamNames, ownerNames, teams: teamsProp }: Props) {
  const { lang } = useI18n();
  const en = lang === 'en';
  const tr = (zh: string, english: string) => (en ? english : zh);

  const [report, setReport] = useState<GovernanceReport | null>(null);
  const [group, setGroup] = useState<GroupMode>('space');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const request = useRef(0);

  // Lazy secondary data: team budgets (only fetched when group === 'team' and teamsProp is not supplied)
  const [fetchedTeams, setFetchedTeams] = useState<Team[] | null>(null);
  const [teamsStatus, setTeamsStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [teamsReload, setTeamsReload] = useState(0);

  // Lazy secondary data: workload creator attribution (only fetched when group === 'creator')
  const [creatorSummary, setCreatorSummary] = useState<UsageSummary | null>(null);
  const [creatorStatus, setCreatorStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [creatorReload, setCreatorReload] = useState(0);

  const load = async () => {
    const id = ++request.current;
    setBusy(true);
    setError(false);
    setReport(null);
    if (group === 'team' && !teamsProp) setTeamsReload((n) => n + 1);
    if (group === 'creator') setCreatorReload((n) => n + 1);
    try {
      const data = await api.governance(clusterId || undefined);
      if (id === request.current) setReport(data);
    } catch {
      if (id === request.current) setError(true);
    } finally {
      if (id === request.current) setBusy(false);
    }
  };

  useEffect(() => {
    void load();
    return () => {
      request.current++;
    };
  }, [clusterId]);

  useEffect(() => {
    if (teamsProp) {
      setFetchedTeams(teamsProp);
      setTeamsStatus('ready');
      return;
    }
    if (group !== 'team') return;
    let active = true;
    setTeamsStatus('loading');
    api
      .listTeams()
      .then((res) => {
        if (!active) return;
        setFetchedTeams(res.items || []);
        setTeamsStatus('ready');
      })
      .catch(() => {
        if (!active) return;
        setFetchedTeams(null);
        setTeamsStatus('error');
      });
    return () => {
      active = false;
    };
  }, [group, teamsProp, teamsReload]);

  useEffect(() => {
    if (group !== 'creator') return;
    let active = true;
    setCreatorStatus('loading');
    api
      .usage(clusterId || undefined)
      .then((res) => {
        if (!active) return;
        setCreatorSummary(res);
        setCreatorStatus('ready');
      })
      .catch(() => {
        if (!active) return;
        setCreatorSummary(null);
        setCreatorStatus('error');
      });
    return () => {
      active = false;
    };
  }, [group, clusterId, creatorReload]);

  const unknown = tr('未知', 'Unknown');
  const unsetLabel = tr('未设', 'Unset');
  const unlimitedLabel = tr('不限', 'Unlimited');
  const noActivePodsConfirmed = tr('无活动 Pod（已确认）', 'No active pods (confirmed)');
  const formatCpuLocal = (n: number) => (en ? formatCPU(n) : formatCPU(n).replace(' Core', ' 核'));
  const value = (n: number | null, format: (n: number) => string) =>
    n === null ? unknown : en ? format(n) : format(n).replace(' Core', ' 核');

  const activeTeams = teamsProp ?? fetchedTeams;
  const teamById = useMemo(
    () => new Map((activeTeams || []).map((tm) => [tm.id, tm])),
    [activeTeams]
  );

  const resolveTeamName = (teamId: string) => {
    const raw = teamById.get(teamId)?.name || teamNames?.[teamId] || teamId;
    if (!en && raw === 'Default Team') return '默认团队';
    if (en && raw === '默认团队') return 'Default Team';
    return raw;
  };

  const uniqueSpaces = useMemo(() => {
    const seen = new Set<string>();
    const out: GovernanceSpace[] = [];
    for (const sp of report?.spaces ?? []) {
      if (seen.has(sp.spaceId)) continue;
      seen.add(sp.spaceId);
      out.push(sp);
    }
    return out;
  }, [report]);

  const rows = new Map<string, GovernanceSpace[]>();
  if (group !== 'creator') {
    for (const space of uniqueSpaces) {
      const key =
        group === 'space'
          ? space.spaceId
          : group === 'team'
            ? space.teamId
            : `${space.teamId}\0${space.memberId}`;
      rows.set(key, [...(rows.get(key) ?? []), space]);
    }
  }

  const total = (list: GovernanceSpace[], key: keyof GovernanceResources) =>
    list.some((s) => s.usage[key] === null) ? null : list.reduce((n, s) => n + s.usage[key]!, 0);

  const coverage = (list: GovernanceSpace[], cpu: boolean) => {
    if (list.some((s) => s.metricsCoverage.expectedPods === null)) return unknown;
    const expected = list.reduce((n, s) => n + s.metricsCoverage.expectedPods!, 0);
    if (!expected) return noActivePodsConfirmed;
    const measured = list.reduce(
      (n, s) => n + (cpu ? s.metricsCoverage.cpuMeasuredPods : s.metricsCoverage.memoryMeasuredPods),
      0
    );
    return `${measured}/${expected} Pod`;
  };

  const formatSpaceQuotaGroup = (
    list: GovernanceSpace[],
    pick: (q?: ResourceQuotaSpec) => number,
    fmt: (n: number) => string
  ) => {
    let sum = 0;
    let capped = 0;
    for (const s of list) {
      const v = pick(s.quota);
      if (v > 0) {
        sum += v;
        capped += 1;
      }
    }
    if (capped === 0) return unsetLabel;
    if (capped === list.length) return fmt(sum);
    return `${fmt(sum)} (${capped}/${list.length} ${tr('已设', 'capped')})`;
  };

  const formatTeamBudget = (
    teamId: string,
    pick: (q?: ResourceQuotaSpec) => number,
    fmt: (n: number) => string
  ) => {
    if (teamsStatus === 'loading') return tr('读取中…', 'Loading…');
    if (teamsStatus !== 'ready') return unknown;
    const tm = teamById.get(teamId);
    if (!tm) return unknown;
    const v = pick(tm.quota);
    return v > 0 ? fmt(v) : unlimitedLabel;
  };

  const describeSpaceQuotaLine = (q?: ResourceQuotaSpec) => {
    if (!hasSpaceQuota(q)) return tr('未设硬配额', 'No hard quota set');
    const parts: string[] = [];
    const cpu = parseCpuMilli(q?.cpuLimit);
    const mem = parseQuotaBytes(q?.memoryLimit);
    const pvc = parseQuotaBytes(q?.storageLimit);
    const pods = q?.maxPods || 0;
    parts.push(`CPU ${cpu > 0 ? formatCpuLocal(cpu) : unsetLabel}`);
    parts.push(`${tr('内存', 'Memory')} ${mem > 0 ? formatBytes(mem) : unsetLabel}`);
    parts.push(`PVC ${pvc > 0 ? formatBytes(pvc) : unsetLabel}`);
    parts.push(`Pod ${pods > 0 ? String(pods) : unsetLabel}`);
    return parts.join(' · ');
  };

  // Cross-check creator summary against governance space snapshots so missing cluster data or absent live metrics never disguise as zero
  const inventoryComplete =
    uniqueSpaces.length === 0 ||
    uniqueSpaces.every(
      (s) =>
        s.usage.cpuRequestMilli !== null &&
        s.usage.memRequestBytes !== null &&
        s.usage.pvcRequestBytes !== null &&
        s.usage.runningPods !== null &&
        s.usage.podCount !== null
    );
  const cpuLiveComplete =
    inventoryComplete &&
    Boolean(creatorSummary?.hasLiveMetrics) &&
    uniqueSpaces.every((s) => s.metricsCoverage.expectedPods === 0 || s.usage.cpuActualMilli !== null);
  const memLiveComplete =
    inventoryComplete &&
    Boolean(creatorSummary?.hasLiveMetrics) &&
    uniqueSpaces.every((s) => s.metricsCoverage.expectedPods === 0 || s.usage.memActualBytes !== null);

  const stamp = (iso: string) => new Date(iso).toLocaleString(en ? 'en-US' : 'zh-CN');
  const rowEntries = [...rows];
  const clusterCaps = report?.clusters ?? [];

  return (
    <section
      data-resource-summary
      aria-label={tr('资源治理', 'Resource governance')}
      className="min-w-0 rounded-2xl border border-slate-200 bg-white p-4 text-slate-700 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 space-y-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold">{tr('资源治理', 'Resource governance')}</h2>
        <button
          type="button"
          onClick={() => void load()}
          disabled={busy}
          className="kb-btn-secondary py-1.5 px-3 text-xs focus:ring-2 focus:ring-indigo-500 disabled:opacity-60 cursor-pointer"
        >
          {busy ? tr('采集中…', 'Collecting…') : tr('刷新资源', 'Refresh resources')}
        </button>
      </div>
      <p className="kb-governance-note">
        {tr(
          '实际用量只显示完整、有效的采样。存储卷显示申请容量。',
          'Actual usage requires complete, current measurements. Storage shows requested capacity.'
        )}
      </p>
      {error && <p role="alert">{tr('采集失败，请重试。', 'Collection failed. Please retry.')}</p>}
      {report && (
        <>
          <div className="kb-usage-controls">
            <span>
              {tr('清单采集完成', 'Inventory collected')}: {stamp(report.sampledAt)}
            </span>
            <label className="gap-2 max-w-full min-w-0">
              <span>{tr('汇总方式', 'Group by')}</span>
              <select
                value={group}
                onChange={(e) => setGroup(e.target.value as GroupMode)}
                className="kb-input w-auto max-w-full min-w-[11rem] py-1.5 text-sm cursor-pointer"
              >
                <option value="space">{tr('空间', 'Space')}</option>
                <option value="team">{tr('团队', 'Team')}</option>
                <option value="member">{tr('负责人（空间归属）', 'Owner (space attribution)')}</option>
                <option value="creator">{tr('创建人（工作负载归属）', 'Creator (workload attribution)')}</option>
              </select>
            </label>
          </div>

          {group !== 'creator' && rowEntries.length > 0 && (
            <table className="block w-full min-w-0 border-collapse">
              <tbody className="kb-usage-rows block min-w-0">
                {rowEntries.map(([key, list], idx) => {
                  const first = list[0];
                  const { name, teamId, memberId } = first;
                  const label =
                    group === 'space'
                      ? name
                      : group === 'team'
                        ? resolveTeamName(teamId)
                        : ownerNames?.[memberId] || memberId;
                  const oldest = list
                    .map((s) => s.metricsCoverage.oldestSampleAt)
                    .filter((x): x is string => !!x)
                    .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
                  const newest = list
                    .map((s) => s.metricsCoverage.newestSampleAt)
                    .filter((x): x is string => !!x)
                    .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
                  const confirmedZeroPods = list.every((s) => s.metricsCoverage.expectedPods === 0);
                  const anyQuota = list.some((s) => hasSpaceQuota(s.quota));
                  const teamRecord = group === 'team' && teamsStatus === 'ready' ? teamById.get(teamId) : undefined;
                  const maxSpacesCap = teamRecord?.quota?.maxSpaces || 0;
                  const isLast = idx === rowEntries.length - 1;

                  return (
                    <tr key={key} className="block min-w-0">
                      <td className="block min-w-0" style={{ padding: 0 }}>
                        <article
                          aria-label={label || tr('未归属', 'Unassigned')}
                          className={`kb-usage-row ${isLast ? '' : '!border-b-0'}`}
                        >
                          <div className="kb-usage-owner space-y-1">
                            <h3 className="font-semibold [overflow-wrap:anywhere]">
                              {label || tr('未归属', 'Unassigned')}
                            </h3>
                            <span className="block">
                              {list.length} {tr('空间', 'spaces')}
                              {group === 'team' && maxSpacesCap > 0
                                ? ` / ${tr('上限', 'cap')} ${maxSpacesCap}`
                                : ''}{' '}
                              · {tr('休眠', 'sleeping')}: {list.filter((s) => s.sleeping).length}
                            </span>
                            {group === 'space' && (first.environment || first.namespace) && (
                              <span className="block text-xs">
                                {first.environment ? formatEnvLabel(first.environment, !en) : ''}
                                {first.environment && first.namespace ? ' · ' : ''}
                                {first.namespace || ''}
                              </span>
                            )}
                            {group !== 'team' && !anyQuota && (
                              <span className="block text-xs">
                                {tr('硬配额', 'Hard quota')}: {unsetLabel}
                              </span>
                            )}
                            <div className="pt-0.5 flex flex-wrap gap-x-3 gap-y-1 text-xs">
                              {group === 'space' && (
                                <a
                                  href={`#/spaces/${encodeURIComponent(first.spaceId)}`}
                                  className="text-indigo-700 underline dark:text-indigo-300"
                                >
                                  {tr('进入空间', 'Open space')} →
                                </a>
                              )}
                              {group === 'team' && (
                                <a
                                  href="#/teams"
                                  className="text-indigo-700 underline dark:text-indigo-300"
                                >
                                  {tr('团队与预算管理', 'Manage team & budget')} →
                                </a>
                              )}
                              {group === 'member' &&
                                list.slice(0, 2).map((sp) => (
                                  <a
                                    key={sp.spaceId}
                                    href={`#/spaces/${encodeURIComponent(sp.spaceId)}`}
                                    className="text-indigo-700 underline dark:text-indigo-300"
                                  >
                                    {list.length === 1
                                      ? `${tr('进入空间', 'Open space')} →`
                                      : `${sp.name} →`}
                                  </a>
                                ))}
                            </div>
                          </div>

                          <div className="kb-usage-metrics">
                            <div className="space-y-1">
                              <h4 className="font-semibold">CPU</h4>
                              <p>
                                {tr('请求', 'Requested')}: {value(total(list, 'cpuRequestMilli'), formatCPU)}
                              </p>
                              <p>
                                {tr('实际', 'Actual')}:{' '}
                                <strong>{value(total(list, 'cpuActualMilli'), formatCPU)}</strong>
                              </p>
                              <p>
                                {tr('实际采样覆盖', 'Measurement coverage')}: {coverage(list, true)}
                              </p>
                              {(anyQuota || group === 'team') && (
                                <p className="text-xs text-slate-500 dark:text-zinc-400">
                                  {group === 'team' ? tr('空间配额', 'Space quotas') : tr('硬配额', 'Hard quota')}:{' '}
                                  {formatSpaceQuotaGroup(list, (q) => parseCpuMilli(q?.cpuLimit), formatCpuLocal)}
                                </p>
                              )}
                              {group === 'team' && (
                                <p className="text-xs text-slate-500 dark:text-zinc-400">
                                  {tr('团队预算', 'Team budget')}:{' '}
                                  {formatTeamBudget(teamId, (q) => parseCpuMilli(q?.cpuLimit), formatCpuLocal)}
                                </p>
                              )}
                            </div>

                            <div className="space-y-1">
                              <h4 className="font-semibold">{tr('内存', 'Memory')}</h4>
                              <p>
                                {tr('请求', 'Requested')}: {value(total(list, 'memRequestBytes'), formatBytes)}
                              </p>
                              <p>
                                {tr('实际', 'Actual')}:{' '}
                                <strong>{value(total(list, 'memActualBytes'), formatBytes)}</strong>
                              </p>
                              <p>
                                {tr('实际采样覆盖', 'Measurement coverage')}: {coverage(list, false)}
                              </p>
                              {(anyQuota || group === 'team') && (
                                <p className="text-xs text-slate-500 dark:text-zinc-400">
                                  {group === 'team' ? tr('空间配额', 'Space quotas') : tr('硬配额', 'Hard quota')}:{' '}
                                  {formatSpaceQuotaGroup(list, (q) => parseQuotaBytes(q?.memoryLimit), formatBytes)}
                                </p>
                              )}
                              {group === 'team' && (
                                <p className="text-xs text-slate-500 dark:text-zinc-400">
                                  {tr('团队预算', 'Team budget')}:{' '}
                                  {formatTeamBudget(teamId, (q) => parseQuotaBytes(q?.memoryLimit), formatBytes)}
                                </p>
                              )}
                            </div>

                            <div className="space-y-1">
                              <h4 className="font-semibold">{tr('PVC 申请容量', 'PVC requested capacity')}</h4>
                              <p>{value(total(list, 'pvcRequestBytes'), formatBytes)}</p>
                              {(anyQuota || group === 'team') && (
                                <p className="text-xs text-slate-500 dark:text-zinc-400">
                                  {group === 'team' ? tr('空间配额', 'Space quotas') : tr('配额上限', 'Quota cap')}:{' '}
                                  {formatSpaceQuotaGroup(list, (q) => parseQuotaBytes(q?.storageLimit), formatBytes)}
                                </p>
                              )}
                              {group === 'team' && (
                                <p className="text-xs text-slate-500 dark:text-zinc-400">
                                  {tr('团队预算', 'Team budget')}:{' '}
                                  {formatTeamBudget(teamId, (q) => parseQuotaBytes(q?.storageLimit), formatBytes)}
                                </p>
                              )}
                            </div>

                            <div className="space-y-1">
                              <h4 className="font-semibold">{tr('Pod 状态', 'Pod status')}</h4>
                              <p>
                                {tr('运行', 'Running')}: {value(total(list, 'runningPods'), String)}
                              </p>
                              <p>
                                {tr('活动总数', 'Active total')}: {value(total(list, 'podCount'), String)}
                              </p>
                              {(anyQuota || group === 'team') && (
                                <p className="text-xs text-slate-500 dark:text-zinc-400">
                                  {group === 'team' ? tr('空间配额', 'Space quotas') : tr('配额上限', 'Quota cap')}:{' '}
                                  {formatSpaceQuotaGroup(list, (q) => q?.maxPods || 0, String)}
                                </p>
                              )}
                              {group === 'team' && (
                                <p className="text-xs text-slate-500 dark:text-zinc-400">
                                  {tr('团队预算', 'Team budget')}:{' '}
                                  {formatTeamBudget(teamId, (q) => q?.maxPods || 0, String)}
                                </p>
                              )}
                            </div>
                          </div>

                          <p className="kb-measure-time">
                            {oldest
                              ? `${tr('指标时间', 'Metric timestamps')} · ${stamp(oldest)}${newest && newest !== oldest ? ` — ${stamp(newest)}` : ''}`
                              : confirmedZeroPods
                                ? noActivePodsConfirmed
                                : `${tr('指标时间', 'Metric timestamps')} · ${unknown}`}
                          </p>
                        </article>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}

          {group !== 'creator' && !report.spaces.length && (
            <p>{tr('此范围没有可见空间。', 'No visible spaces in this scope.')}</p>
          )}

          {group === 'creator' && (
            <div className="space-y-3">
              <p className="text-xs text-slate-500 dark:text-zinc-400">
                {tr(
                  '仅统计平台已记录创建人归属的工作负载（不把空间负责人当作创建人；集群内未记录创建人的负载不猜测归属）。',
                  'Counts only workloads with recorded creator attribution (space owners are never substituted as creators; unattributed workloads are not guessed).'
                )}
              </p>
              {creatorStatus === 'loading' && (
                <p role="status" className="text-xs text-slate-500 dark:text-zinc-400">
                  {tr('正在读取按创建人归属的工作负载…', 'Loading creator-attributed workloads…')}
                </p>
              )}
              {creatorStatus === 'error' && (
                <p role="alert">
                  {tr(
                    '按创建人统计读取失败或当前账号无权限，创建人用量未知。',
                    'Creator workload attribution unavailable or not permitted (Unknown).'
                  )}
                </p>
              )}
              {creatorStatus === 'ready' && (!creatorSummary || creatorSummary.members.length === 0) && (
                <p className="text-xs text-slate-500 dark:text-zinc-400">
                  {tr('暂无按创建人归属的工作负载记录。', 'No creator-attributed workload records.')}
                </p>
              )}
              {creatorStatus === 'ready' && creatorSummary && creatorSummary.members.length > 0 && (
                <table className="block w-full min-w-0 border-collapse">
                  <tbody className="kb-usage-rows block min-w-0">
                    {creatorSummary.members.map((m, idx) => {
                      const creatorName = m.displayName || ownerNames?.[m.memberId] || m.username || m.memberId;
                      const isLast = idx === creatorSummary.members.length - 1;
                      const actualCpuVal = !inventoryComplete
                        ? null
                        : m.usage.podCount === 0
                          ? 0
                          : cpuLiveComplete
                            ? m.usage.cpuActualMilli
                            : null;
                      const actualMemVal = !inventoryComplete
                        ? null
                        : m.usage.podCount === 0
                          ? 0
                          : memLiveComplete
                            ? m.usage.memActualBytes
                            : null;

                      return (
                        <tr key={m.memberId || m.username} className="block min-w-0">
                          <td className="block min-w-0" style={{ padding: 0 }}>
                            <article
                              aria-label={creatorName}
                              className={`kb-usage-row ${isLast ? '' : '!border-b-0'}`}
                            >
                              <div className="kb-usage-owner space-y-1">
                                <h3 className="font-semibold [overflow-wrap:anywhere]">{creatorName}</h3>
                                <span className="block">
                                  @{m.username} · {resolveTeamName(m.teamId || m.teamName)}
                                </span>
                                <span className="block text-xs">
                                  {tr('已归属工作负载', 'Attributed workloads')}:{' '}
                                  {inventoryComplete ? String(m.usage.workloadCount) : unknown}
                                </span>
                                <div className="pt-0.5 text-xs">
                                  <a
                                    href="#/teams/members"
                                    className="text-indigo-700 underline dark:text-indigo-300"
                                  >
                                    {tr('成员与权限管理', 'Manage members')} →
                                  </a>
                                </div>
                              </div>

                              <div className="kb-usage-metrics">
                                <div className="space-y-1">
                                  <h4 className="font-semibold">CPU</h4>
                                  <p>
                                    {tr('请求', 'Requested')}:{' '}
                                    {value(inventoryComplete ? m.usage.cpuRequestMilli : null, formatCPU)}
                                  </p>
                                  <p>
                                    {tr('实际', 'Actual')}: <strong>{value(actualCpuVal, formatCPU)}</strong>
                                  </p>
                                </div>

                                <div className="space-y-1">
                                  <h4 className="font-semibold">{tr('内存', 'Memory')}</h4>
                                  <p>
                                    {tr('请求', 'Requested')}:{' '}
                                    {value(inventoryComplete ? m.usage.memRequestBytes : null, formatBytes)}
                                  </p>
                                  <p>
                                    {tr('实际', 'Actual')}: <strong>{value(actualMemVal, formatBytes)}</strong>
                                  </p>
                                </div>

                                <div className="space-y-1">
                                  <h4 className="font-semibold">{tr('PVC 申请容量', 'PVC requested capacity')}</h4>
                                  <p>{value(inventoryComplete ? m.usage.storageBytes : null, formatBytes)}</p>
                                </div>

                                <div className="space-y-1">
                                  <h4 className="font-semibold">{tr('Pod 状态', 'Pod status')}</h4>
                                  <p>
                                    {tr('运行', 'Running')}:{' '}
                                    {value(inventoryComplete ? m.usage.runningPods : null, String)}
                                  </p>
                                  <p>
                                    {tr('活动总数', 'Active total')}:{' '}
                                    {value(inventoryComplete ? m.usage.podCount : null, String)}
                                  </p>
                                </div>
                              </div>

                              <p className="kb-measure-time">
                                {!inventoryComplete
                                  ? tr('部分空间集群清单未采集，创建人汇总为未知', 'Cluster inventory incomplete; creator totals unknown')
                                  : m.usage.podCount === 0
                                    ? noActivePodsConfirmed
                                    : cpuLiveComplete && memLiveComplete
                                      ? tr('实时采样完整', 'Live metrics complete')
                                      : tr('实时监控指标缺失或未覆盖全部空间，实际用量记为未知', 'Live metrics incomplete; actual usage shown as Unknown')}
                              </p>
                            </article>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          )}

          <details>
            <summary className="cursor-pointer text-sm font-medium">
              {tr(
                '采集说明、配额与节点容量、闲置候选与缺失数据',
                'Measurement details, quotas & node capacity, review candidates and missing data'
              )}
            </summary>

            <div className="my-2 rounded-lg border border-slate-200 dark:border-zinc-700 p-3 text-xs space-y-1">
              <div className="font-semibold text-slate-800 dark:text-zinc-100">
                {tr('集群节点可调度容量（Kubernetes Allocatable）', 'Cluster node allocatable capacity')}
              </div>
              {clusterCaps.length > 0 ? (
                clusterCaps.map((c) => (
                  <p key={c.clusterId} className="break-words">
                    {c.clusterName || c.clusterId}: {c.nodeCount} {tr('节点', 'node(s)')} · CPU{' '}
                    {c.allocatableCpuMilli > 0 ? formatCpuLocal(c.allocatableCpuMilli) : unknown} ·{' '}
                    {tr('内存', 'Memory')}{' '}
                    {c.allocatableMemBytes > 0 ? formatBytes(c.allocatableMemBytes) : unknown}
                    {c.allocatablePods > 0 ? ` · Pod ${c.allocatablePods}` : ''}
                  </p>
                ))
              ) : (
                <p>
                  {tr(
                    '未知（当前未采集到集群节点可调度容量，可能缺少节点读取权限或集群暂不可达）。',
                    'Unknown (cluster node allocatable capacity was not collected).'
                  )}
                </p>
              )}
            </div>

            <p className="text-xs leading-relaxed">
              {tr(
                '申请量来自活动 Pod 的资源请求。实际用量来自各授权命名空间的 metrics.k8s.io。PVC 仅显示申请容量，不代表已写入数据量。按空间负责人归属，每个空间只计一次。',
                'Requests come from active pod specifications. actual usage comes from metrics.k8s.io in authorized namespaces. PVC values are requested capacity, not stored data. Each space is counted once and attributed to its owner.'
              )}
            </p>
            <p className="text-xs leading-relaxed">
              {tr(
                '缺失、无权限、超过 5 分钟或覆盖不全的实际用量显示未知，不用请求量替代。汇总任一空间未知时，对应汇总也显示未知。确认无活动 Pod 时显示 0。',
                'Missing, forbidden, older than 5 minutes or incomplete measurements show Unknown. requests never substitute for actual usage. A grouped value is Unknown if any included space is unknown. Confirmed absence of active pods is zero.'
              )}
            </p>
            <p className="text-xs my-2">
              {tr(
                '候选不代表可删除。卷仅检查活动 Pod 引用；长期活动仅检查平台记录，缺失记录不判定闲置。请进入空间核查后使用已有休眠、唤醒和配额功能。',
                'Candidates are not deletion recommendations. Volumes are checked against active pod references; activity checks cover platform records only. Missing records do not imply idleness. Review in the space before using existing sleep, wake and quota controls.'
              )}
            </p>
            <ul className="space-y-3">
              {uniqueSpaces.map((s) => (
                <li
                  key={s.spaceId}
                  className="rounded-lg border border-slate-200 dark:border-zinc-700 p-3 text-xs space-y-1 break-words"
                >
                  <a
                    href={`#/spaces/${encodeURIComponent(s.spaceId)}`}
                    className="text-indigo-700 underline dark:text-indigo-300 focus:ring-2 focus:ring-indigo-500"
                  >
                    {s.name} → {tr('打开空间', 'Open space')}
                  </a>
                  <p>
                    {s.clusterId} · {tr('清单采样', 'Inventory sampled')}: {stamp(s.sampledAt)} ·{' '}
                    {tr('硬配额', 'Hard quota')}: {describeSpaceQuotaLine(s.quota)}
                  </p>
                  {s.candidates.map((c, i) => (
                    <p key={i}>
                      {candidateLabels[c.kind]?.[en ? 1 : 0] ?? tr('待核查候选', 'Review candidate')}
                      {c.resource ? ` (${c.resource})` : ''} · {stamp(c.evidenceAt)}
                    </p>
                  ))}
                  {!s.candidates.length && (
                    <p>{tr('当前无有证据的候选。', 'No evidenced candidates in this snapshot.')}</p>
                  )}
                  {!!s.missing.length && (
                    <p>
                      {tr('缺失或未知', 'Missing or unknown')}:{' '}
                      {s.missing
                        .map((m) => missingLabels[m]?.[en ? 1 : 0] ?? tr('未采集', 'Not collected'))
                        .join(', ')}
                    </p>
                  )}
                </li>
              ))}
            </ul>

            <p className="text-xs mt-3 pt-2 border-t border-slate-200 dark:border-zinc-700 flex flex-wrap gap-x-3 gap-y-1">
              <span>{tr('其他治理台账入口：', 'Other resource ledgers:')}</span>
              <a href="#/teams" className="text-indigo-700 underline dark:text-indigo-300">
                {tr('团队与总预算配置', 'Teams & budgets')}
              </a>
              <a href="#/clusters" className="text-indigo-700 underline dark:text-indigo-300">
                {tr('集群连接与网关策略', 'Clusters & gateway policies')}
              </a>
              <a href="#/pools/storage" className="text-indigo-700 underline dark:text-indigo-300">
                {tr('存储卷（PVC）台账', 'Storage (PVC) ledger')}
              </a>
              <a href="#/pools/routes" className="text-indigo-700 underline dark:text-indigo-300">
                {tr('访问路由台账', 'External routes ledger')}
              </a>
            </p>
          </details>
        </>
      )}
    </section>
  );
}
