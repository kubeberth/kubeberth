import type { PortalReviewRelease, SpaceDiagnosis } from '../api';

export type TeamMembershipRoleOption = 'lead' | 'dev';

/**
 * Canonical non-duplicate role options for team membership dropdowns.
 * Legacy non-canonical values (qa/pm) normalize to 'dev' for display while
 * preserving their existing value unless the user explicitly changes it.
 */
export function teamMembershipRoleOptions(isGlobalAdmin: boolean): TeamMembershipRoleOption[] {
  return isGlobalAdmin ? ['lead', 'dev'] : ['dev'];
}

export interface PartitionedReviewReleases {
  current: PortalReviewRelease[];
  history: PortalReviewRelease[];
}

/**
 * Keep only the newest experienceable release per (track, stage) in the primary list,
 * and fold older acceptance records for the same track/stage into collapsible history.
 */
export function partitionPortalReviewReleases(
  releases: PortalReviewRelease[]
): PartitionedReviewReleases {
  if (!releases || releases.length === 0) return { current: [], history: [] };
  const indexed = releases.map((rel, idx) => ({
    rel,
    idx,
    ts: Number.isFinite(Date.parse(rel.updatedAt)) ? Date.parse(rel.updatedAt) : 0,
  }));
  indexed.sort((a, b) => b.ts - a.ts || a.idx - b.idx);

  const seen = new Set<string>();
  const current: PortalReviewRelease[] = [];
  const history: PortalReviewRelease[] = [];
  for (const item of indexed) {
    const key = `${item.rel.trackId || item.rel.trackName}::${item.rel.stage}`;
    if (!seen.has(key)) {
      seen.add(key);
      current.push(item.rel);
    } else {
      history.push(item.rel);
    }
  }
  return { current, history };
}

export interface PortalReleaseBadge {
  label: string;
  tone: 'emerald' | 'indigo' | 'amber' | 'rose' | 'slate';
}

/**
 * Honest status badge for Portal review/preview releases.
 * Never marks deploying, approval-pending, pending, failed, or rolled-back prod releases as "Live".
 */
export function describePortalReviewReleaseStatus(
  rel: PortalReviewRelease,
  zh: boolean
): PortalReleaseBadge {
  if (rel.stage === 'prod') {
    const ps = (rel.prodStatus || '').toLowerCase();
    if (ps === 'deployed') {
      return { label: zh ? '线上运行' : 'Live in Prod', tone: 'emerald' };
    }
    if (ps === 'approval_pending') {
      return { label: zh ? '生产审批中' : 'Prod approval pending', tone: 'amber' };
    }
    if (ps === 'failed') {
      return { label: zh ? '生产发布失败' : 'Prod failed', tone: 'rose' };
    }
    if (ps === 'rolled_back') {
      return { label: zh ? '生产已回滚' : 'Prod rolled back', tone: 'slate' };
    }
    return { label: zh ? '生产部署中' : 'Deploying to Prod', tone: 'amber' };
  }
  const ts = (rel.testStatus || '').toLowerCase();
  if (ts === 'failed') {
    return { label: zh ? '测试部署失败' : 'Test failed', tone: 'rose' };
  }
  if (ts === 'pending' || ts === 'deploying') {
    return { label: zh ? '测试部署中' : 'Deploying to Test', tone: 'amber' };
  }
  if (rel.testVerified) {
    return { label: zh ? '测试已通过' : 'Test verified', tone: 'indigo' };
  }
  return { label: zh ? '待测试验收' : 'Awaiting QA', tone: 'amber' };
}

export interface DiagnosisSummaryResult {
  tone: 'warning' | 'neutral' | 'healthy';
  text: string;
  replicaShortfall: boolean;
  desiredReplicas: number;
  readyReplicas: number;
}

/**
 * Summarize space diagnostics without letting created-Pod readiness (e.g. 1/1)
 * masquerade as desired workload replica readiness (e.g. 1/2 blocked by quota).
 */
export function summarizeSpaceDiagnosis(
  report: SpaceDiagnosis,
  workloads: Array<{ ready: number; desired: number }>,
  workloadError: boolean,
  zh: boolean,
  timeSuffix = ''
): DiagnosisSummaryResult {
  const active = (workloads || []).filter((w) => w.desired > 0);
  const desiredReplicas = active.reduce((sum, w) => sum + w.desired, 0);
  const readyReplicas = active.reduce((sum, w) => sum + w.ready, 0);
  const replicaShortfall = active.some((w) => w.ready < w.desired);
  const quotaBlocked = (report.warningEvents || []).some((ev) =>
    /FailedCreate|exceeded quota|quota/i.test(`${ev.reason || ''} ${ev.message || ''}`)
  );

  if (workloadError) {
    return {
      tone: 'warning',
      text: zh
        ? '实时状态读取失败，无法确认实例就绪情况，请先恢复集群连接。'
        : 'Live cluster status unavailable; pod readiness cannot be confirmed.',
      replicaShortfall,
      desiredReplicas,
      readyReplicas,
    };
  }

  if (replicaShortfall) {
    const quotaNote = quotaBlocked
      ? zh
        ? '，检测到配额不足或创建受阻事件'
        : ', quota/creation block detected'
      : '';
    return {
      tone: 'warning',
      text: zh
        ? `工作负载期望副本未达标（就绪 ${readyReplicas}/${desiredReplicas}；已创建 Pod 就绪 ${report.readyPods}/${report.totalPods}${quotaNote}）· 服务 ${report.services.length} · 告警事件 ${report.warningEvents.length}${timeSuffix}。`
        : `Desired workload replicas not met (${readyReplicas}/${desiredReplicas} ready; created Pods ready ${report.readyPods}/${report.totalPods}${quotaNote}) · ${report.services.length} Services · ${report.warningEvents.length} warning events${timeSuffix}.`,
      replicaShortfall: true,
      desiredReplicas,
      readyReplicas,
    };
  }

  if (report.totalPods === 0) {
    return {
      tone: report.healthy ? 'neutral' : 'warning',
      text: zh
        ? `当前空间暂无运行实例 (0 Pod) · 服务 ${report.services.length} · 告警事件 ${report.warningEvents.length}${timeSuffix}。`
        : `No running Pod instances (0 Pods) · ${report.services.length} Services · ${report.warningEvents.length} warning events${timeSuffix}.`,
      replicaShortfall: false,
      desiredReplicas,
      readyReplicas,
    };
  }

  const desiredPart =
    desiredReplicas > 0
      ? zh
        ? `（期望副本 ${readyReplicas}/${desiredReplicas} 达标）`
        : ` (desired replicas ${readyReplicas}/${desiredReplicas} met)`
      : '';
  return {
    tone: report.healthy ? 'healthy' : 'warning',
    text: zh
      ? `已创建 Pod 就绪 ${report.readyPods}/${report.totalPods}${desiredPart} · 服务 ${report.services.length} · 告警事件 ${report.warningEvents.length}${timeSuffix}。请另行核对存储绑定和业务访问。`
      : `Created Pods ready ${report.readyPods}/${report.totalPods}${desiredPart} · ${report.services.length} Services · ${report.warningEvents.length} warning events${timeSuffix}.`,
    replicaShortfall: false,
    desiredReplicas,
    readyReplicas,
  };
}
