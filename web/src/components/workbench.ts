import type {
  AppRelease,
  AuditEvent,
  Cluster,
  ProductionWorkload,
  ProductionStatus,
  ReleaseTrack,
  ResourceRequest,
  Space,
} from '../api';

export type Stage = 'dev' | 'test' | 'prod';
export type Tone = 'good' | 'attention' | 'danger' | 'neutral' | 'info';
export type LiveStatus = Record<string, ProductionWorkload[] | null | undefined>;
export type Reminder = {
  key: string;
  heading: string;
  context: string;
  timestamp?: string;
  action: string;
  href: string;
  tone: Tone;
};

export function shortTime(value?: string, includeDate = true) {
  if (!value || !Number.isFinite(Date.parse(value))) return '—';
  const at = new Date(value);
  const two = (n: number) => String(n).padStart(2, '0');
  const day =
    (at.getFullYear() === new Date().getFullYear() ? '' : at.getFullYear() + '-') +
    two(at.getMonth() + 1) +
    '-' +
    two(at.getDate());
  return (
    (includeDate ? day + ' ' : '') +
    two(at.getHours()) +
    ':' +
    two(at.getMinutes()) +
    (includeDate ? '' : ':' + two(at.getSeconds()))
  );
}

const timestamp = (value?: string) => (value ? Date.parse(value) || 0 : 0);
const byRecent = (a: AppRelease, b: AppRelease) =>
  timestamp(b.updatedAt || b.createdAt) - timestamp(a.updatedAt || a.createdAt);
function collectTrackSummaryReleases(track: ReleaseTrack): AppRelease[] {
  const byId = new Map<string, AppRelease>();
  const add = (r?: AppRelease) => {
    if (r && r.id && !byId.has(r.id)) byId.set(r.id, r);
  };
  for (const r of track.releases || []) add(r);
  add(track.latestRelease);
  add(track.activeProdRelease);
  add(track.deployingProdRelease);
  add(track.releaseSummary?.latestTestRelease);
  add(track.releaseSummary?.latestProdAttempt);
  add(track.releaseSummary?.deployingProdRelease);
  add(track.releaseSummary?.pendingApprovalRelease);
  add(track.releaseSummary?.failedRelease);
  add(track.releaseSummary?.testPendingVerifyRelease);
  return Array.from(byId.values());
}

export function tracksForScope(tracks: ReleaseTrack[], spaces: Space[], scoped: boolean) {
  const ids = new Set(spaces.map((s) => s.id));
  return tracks
    .filter((t) => !scoped || [t.devSpaceId, t.testSpaceId, t.prodSpaceId].some((id) => id && ids.has(id)))
    .map((t) => ({ ...t, releases: [...(t.releases || [])].sort(byRecent) }))
    .sort(
      (a, b) =>
        timestamp(b.releaseSummary?.latestActivityAt || b.latestRelease?.updatedAt || b.latestRelease?.createdAt || b.releases[0]?.updatedAt || b.updatedAt) -
        timestamp(a.releaseSummary?.latestActivityAt || a.latestRelease?.updatedAt || a.latestRelease?.createdAt || a.releases[0]?.updatedAt || a.updatedAt)
    );
}

// The latest production record can be older than the release currently under test.
export function lastProductionRun(t: ReleaseTrack) {
  if (t.releaseSummary?.latestProdAttempt) return t.releaseSummary.latestProdAttempt;
  return collectTrackSummaryReleases(t)
    .filter((r) => ['deploying', 'deployed', 'failed', 'rolled_back'].includes(r.prodStatus))
    .sort((a, b) => timestamp(b.prodDeployedAt || b.updatedAt) - timestamp(a.prodDeployedAt || a.updatedAt))[0];
}

export interface TrackReleaseSummary {
  latestRelease?: AppRelease;
  testRelease?: AppRelease;
  liveProdRelease?: AppRelease;
  deployingRelease?: AppRelease;
  pendingApprovalRelease?: AppRelease;
  latestProdAttempt?: AppRelease;
}

export function summarizeTrackReleases(track: ReleaseTrack): TrackReleaseSummary {
  const rels = collectTrackSummaryReleases(track).sort(
    (a, b) =>
      timestamp(b.createdAt || b.updatedAt) - timestamp(a.createdAt || a.updatedAt) ||
      timestamp(b.updatedAt) - timestamp(a.updatedAt)
  );
  const latestRelease = track.latestRelease || rels[0];
  const inTest = rels
    .filter((r) => r.testStatus === 'deployed' || r.testStatus === 'verified')
    .sort(
      (a, b) =>
        timestamp(b.testVerifiedAt || b.updatedAt || b.createdAt) -
        timestamp(a.testVerifiedAt || a.updatedAt || a.createdAt)
    );
  const testRelease = track.releaseSummary?.latestTestRelease || inTest[0] || latestRelease;
  const liveProdRelease =
    track.activeProdRelease?.prodStatus === 'deployed'
      ? track.activeProdRelease
      : rels
          .filter((r) => r.prodStatus === 'deployed')
          .sort(
            (a, b) =>
              timestamp(b.prodDeployedAt || b.updatedAt || b.createdAt) -
              timestamp(a.prodDeployedAt || a.updatedAt || a.createdAt)
          )[0];
  const deployingRelease =
    track.deployingProdRelease ||
    track.releaseSummary?.deployingProdRelease ||
    rels
      .filter((r) => r.prodStatus === 'deploying')
      .sort((a, b) => timestamp(b.prodDeployStartedAt || b.updatedAt || b.createdAt) - timestamp(a.prodDeployStartedAt || a.updatedAt || a.createdAt))[0];
  const pendingApprovalRelease =
    track.releaseSummary?.pendingApprovalRelease ||
    rels
      .filter((r) => r.prodStatus === 'approval_pending')
      .sort((a, b) => timestamp(b.updatedAt || b.createdAt) - timestamp(a.updatedAt || a.createdAt))[0];
  const latestProdAttempt = lastProductionRun(track);
  return {
    latestRelease,
    testRelease,
    liveProdRelease,
    deployingRelease,
    pendingApprovalRelease,
    latestProdAttempt,
  };
}

export interface TrackWorkbenchRowSummary {
  liveText: string;
  hasLive: boolean;
  primaryVersion?: string;
  primaryStageLabel: string;
  primaryHighlight: 'none' | 'approval' | 'danger';
  secondaryCandidateText?: string;
  secondaryHighlight?: 'none' | 'danger';
  actionLabel: string;
}

function describeCandidateStage(
  track: ReleaseTrack,
  rel: AppRelease,
  zh: boolean
): { stage: string; highlight: 'none' | 'danger'; action: string } {
  if (rel.prodStatus === 'deploying') {
    return {
      stage: zh ? '生产部署中（未就绪）' : 'Prod deploying (not ready)',
      highlight: 'none',
      action: zh ? '查看进度' : 'Track rollout',
    };
  }
  if (rel.prodStatus === 'failed') {
    return {
      stage: zh ? '生产发布失败' : 'Prod release failed',
      highlight: 'danger',
      action: zh ? '排查失败' : 'Inspect failure',
    };
  }
  if (track.testSpaceId && rel.testStatus === 'failed') {
    return {
      stage: zh ? '测试部署失败' : 'Test deploy failed',
      highlight: 'danger',
      action: zh ? '排查失败' : 'Inspect failure',
    };
  }
  if (rel.prodStatus === 'rolled_back') {
    return {
      stage: zh ? '生产已回滚' : 'Prod rolled back',
      highlight: 'none',
      action: zh ? '查看通道' : 'Open track',
    };
  }
  if (track.testSpaceId) {
    if (rel.testStatus === 'deployed') {
      return {
        stage: zh ? '测试待验收' : 'Test awaiting sign-off',
        highlight: 'none',
        action: zh ? '前往验收' : 'Verify test',
      };
    }
    if (rel.testStatus === 'verified') {
      return {
        stage: track.prodSpaceId
          ? zh
            ? '测试已验收 · 待发生产'
            : 'Test verified · ready for prod'
          : zh
            ? '测试已验收'
            : 'Test verified',
        highlight: 'none',
        action: track.prodSpaceId ? (zh ? '申请上线' : 'Promote') : zh ? '查看通道' : 'Open track',
      };
    }
    return {
      stage: zh ? '开发已打包 · 待推测试' : 'Cut in dev · ready for test',
      highlight: 'none',
      action: zh ? '部署测试' : 'Deploy test',
    };
  }
  return {
    stage: track.prodSpaceId
      ? zh
        ? '开发已打包 · 待发生产'
        : 'Cut in dev · ready for prod'
      : zh
        ? '开发已打包'
        : 'Cut in dev',
    highlight: 'none',
    action: track.prodSpaceId ? (zh ? '申请上线' : 'Promote') : zh ? '查看通道' : 'Open track',
  };
}

export function describeTrackNextStep(track: ReleaseTrack, zh: boolean): TrackWorkbenchRowSummary {
  const { latestRelease, liveProdRelease, deployingRelease, pendingApprovalRelease, latestProdAttempt } =
    summarizeTrackReleases(track);
  const hasLive = Boolean(track.prodSpaceId && liveProdRelease);
  const liveText = !track.prodSpaceId
    ? zh
      ? '未关联生产'
      : 'Prod unlinked'
    : liveProdRelease
      ? liveProdRelease.version
      : zh
        ? '尚未上线'
        : 'Not live';

  if (deployingRelease) {
    const secondary =
      pendingApprovalRelease && pendingApprovalRelease.id !== deployingRelease.id
        ? pendingApprovalRelease
        : undefined;
    return {
      liveText,
      hasLive,
      primaryVersion: deployingRelease.version,
      primaryStageLabel: zh ? '生产部署中（未就绪）' : 'Prod deploying (not ready)',
      primaryHighlight: 'none',
      secondaryCandidateText: secondary
        ? zh
          ? `另有待批 ${secondary.version}`
          : `Pending approval ${secondary.version}`
        : undefined,
      actionLabel: zh ? '查看进度' : 'Track rollout',
    };
  }

  if (pendingApprovalRelease) {
    const newerCandidate =
      latestRelease &&
      latestRelease.id !== pendingApprovalRelease.id &&
      latestRelease.id !== liveProdRelease?.id &&
      timestamp(latestRelease.createdAt || latestRelease.updatedAt) >=
        timestamp(pendingApprovalRelease.createdAt || pendingApprovalRelease.updatedAt)
        ? latestRelease
        : undefined;
    const cand = newerCandidate ? describeCandidateStage(track, newerCandidate, zh) : undefined;
    return {
      liveText,
      hasLive,
      primaryVersion: pendingApprovalRelease.version,
      primaryStageLabel: zh ? '待生产审批' : 'Prod approval pending',
      primaryHighlight: 'approval',
      secondaryCandidateText:
        newerCandidate && cand
          ? zh
            ? `另有候选 ${newerCandidate.version}（${cand.stage}）`
            : `Newer candidate ${newerCandidate.version} (${cand.stage})`
          : undefined,
      secondaryHighlight: cand?.highlight,
      actionLabel: zh ? '处理审批' : 'Review',
    };
  }

  const activeCandidate =
    latestRelease && latestRelease.id !== liveProdRelease?.id
      ? latestRelease
      : latestProdAttempt && latestProdAttempt.id !== liveProdRelease?.id
        ? latestProdAttempt
        : undefined;

  if (activeCandidate) {
    const cand = describeCandidateStage(track, activeCandidate, zh);
    return {
      liveText,
      hasLive,
      primaryVersion: activeCandidate.version,
      primaryStageLabel: cand.stage,
      primaryHighlight: cand.highlight,
      actionLabel: cand.action,
    };
  }

  return {
    liveText,
    hasLive,
    primaryStageLabel: liveProdRelease
      ? zh
        ? '无待推进版本'
        : 'No pending version'
      : zh
        ? '尚未创建版本'
        : 'No version yet',
    primaryHighlight: 'none',
    actionLabel: liveProdRelease ? (zh ? '查看通道' : 'Open track') : zh ? '创建版本' : 'Cut version',
  };
}

export type AuditHoursRange = 'all' | '24' | '168' | '720';
export function parseAuditHoursParam(raw?: string | null): AuditHoursRange {
  const v = (raw || '').trim();
  if (v === '24' || v === '168' || v === '720') return v;
  return 'all';
}

export interface Audit24hWindowSummary {
  state: 'unknown' | 'error' | 'empty' | 'zero' | 'value';
  value: string;
  totalLabel: string;
  subtitle: string;
  blockedCount: number | null;
}

export function formatAudit24hWindow(
  denied: AuditEvent[] | null | undefined,
  totalSample: AuditEvent[] | null | undefined,
  zh: boolean,
  cap = 200
): Audit24hWindowSummary {
  if (denied === undefined) {
    return {
      state: 'unknown',
      value: '…',
      totalLabel: '…',
      subtitle: zh ? '正在读取近 24h 记录…' : 'Loading 24h audit…',
      blockedCount: null,
    };
  }
  if (denied === null) {
    return {
      state: 'error',
      value: zh ? '读取失败' : 'Unavailable',
      totalLabel: '',
      subtitle: zh ? '近 24h 审计读取失败' : '24h audit unavailable',
      blockedCount: null,
    };
  }
  const count = denied.length;
  if (count === 0) {
    if (totalSample != null && totalSample.length === 0) {
      return {
        state: 'empty',
        value: '0',
        totalLabel: '0',
        subtitle: zh ? '近 24h 暂无审计记录' : 'No audit events in 24h',
        blockedCount: 0,
      };
    }
    const totalLabel =
      totalSample === undefined
        ? '…'
        : totalSample === null
          ? '—'
          : totalSample.length >= cap
            ? `${cap}+`
            : String(totalSample.length);
    return {
      state: 'zero',
      value: '0',
      totalLabel,
      subtitle:
        totalSample === null
          ? zh
            ? '近 24h 未见拦截 · 总量未获取'
            : '0 blocked in 24h · total unavailable'
          : zh
            ? '近 24h 未见拦截'
            : '0 blocked in 24h',
      blockedCount: 0,
    };
  }
  const value = count >= cap ? `${cap}+` : String(count);
  const totalLabel =
    totalSample === undefined
      ? '…'
      : totalSample === null
        ? count >= cap
          ? `${cap}+`
          : '—'
        : totalSample.length >= cap || count >= cap
          ? `${cap}+`
          : String(Math.max(totalSample.length, count));
  return {
    state: 'value',
    value,
    totalLabel,
    subtitle: zh ? '点击查看近 24h 拦截明细' : 'Inspect 24h blocked events',
    blockedCount: count,
  };
}

export function formatAIKitSummary(
  summaries: Record<string, { skillCount: number; mcpCount: number }> | null | undefined,
  teamId: string | undefined,
  zh: boolean
): { state: 'unknown' | 'error' | 'missing' | 'zero' | 'value'; label: string; hasCustom: boolean } {
  if (summaries === undefined) {
    return { state: 'unknown', label: zh ? '读取中…' : 'Loading…', hasCustom: false };
  }
  if (summaries === null) {
    return { state: 'error', label: zh ? '读取失败' : 'Unavailable', hasCustom: false };
  }
  if (!teamId || !Object.prototype.hasOwnProperty.call(summaries, teamId)) {
    return { state: 'missing', label: zh ? '未获取' : 'Unknown', hasCustom: false };
  }
  const ks = summaries[teamId];
  if (ks.skillCount === 0 && ks.mcpCount === 0) {
    return { state: 'zero', label: '0 Skill · 0 MCP', hasCustom: false };
  }
  return {
    state: 'value',
    label: `${ks.skillCount} Skill · ${ks.mcpCount} MCP`,
    hasCustom: ks.skillCount > 4 || ks.mcpCount > 1,
  };
}

export function formatSpaceRuntimeCell(
  opts: {
    sleeping?: boolean;
    usageState: 'unknown' | 'error' | 'ready';
    usage?: { runningPods: number; podCount: number; workloadCount: number };
  },
  zh: boolean
): { tone: 'sleeping' | 'unknown' | 'error' | 'empty' | 'zero' | 'good' | 'attention'; label: string } {
  if (opts.sleeping) {
    return { tone: 'sleeping', label: zh ? '已休眠' : 'Sleeping' };
  }
  if (opts.usageState === 'unknown') {
    return { tone: 'unknown', label: zh ? '读取中…' : 'Loading…' };
  }
  if (opts.usageState === 'error') {
    return { tone: 'error', label: zh ? '读取失败' : 'Unavailable' };
  }
  const u = opts.usage;
  if (!u) {
    return { tone: 'unknown', label: zh ? '状态未知' : 'Unknown' };
  }
  if (u.podCount === 0 && u.workloadCount === 0) {
    return { tone: 'empty', label: zh ? '暂无负载' : 'No workloads' };
  }
  if (u.podCount === 0 && u.workloadCount > 0) {
    return { tone: 'zero', label: `0 Pod · ${u.workloadCount} ${zh ? '应用' : 'apps'}` };
  }
  const healthy = u.runningPods >= u.podCount;
  return {
    tone: healthy ? 'good' : 'attention',
    label: `${u.runningPods}/${u.podCount} Pod · ${u.workloadCount} ${zh ? '应用' : 'apps'}`,
  };
}

export function stageStatus(
  stage: Stage,
  track: ReleaseTrack,
  release: AppRelease | undefined,
  zh: boolean
): { label: string; tone: Tone } {
  const result = (tone: Tone, cn: string, en: string) => ({ tone, label: zh ? cn : en });
  if (!(stage === 'dev' ? track.devSpaceId : stage === 'test' ? track.testSpaceId : track.prodSpaceId))
    return result('neutral', '未关联', 'Not linked');
  if (!release)
    return stage === 'dev'
      ? result('neutral', '待创建版本', 'No version yet')
      : result('neutral', '等待版本', 'Awaiting version');
  if (stage === 'dev') return result('good', '已创建版本', 'Version created');
  if (stage === 'test') {
    switch (release.testStatus) {
      case 'verified':
        return result('good', '验收通过', 'Verified');
      case 'deployed':
        return result('info', '待验收', 'Awaiting review');
      case 'failed':
        return result('danger', '部署失败', 'Deploy failed');
      case 'pending':
        return result('neutral', '未部署', 'Not deployed');
      default:
        return result('neutral', '状态未知', 'Unknown');
    }
  }
  switch (release.prodStatus) {
    case 'deploying':
      return result('info', '部署中（未就绪）', 'Deploying (not ready)');
    case 'deployed':
      return result('info', '已下发', 'Applied');
    case 'rolled_back':
      return result('attention', '已恢复配置', 'Restored');
    case 'approval_pending':
      return result('attention', '等待审批', 'In review');
    case 'failed':
      return result('danger', '发布失败', 'Release failed');
    case 'pending':
      return result('neutral', '未发布', 'Not released');
    default:
      return result('neutral', '状态未知', 'Unknown');
  }
}

export function scopeHealth(items: ProductionWorkload[] | undefined | null, zh: boolean) {
  if (items === undefined) return zh ? '请到项目空间核对副本' : 'Check replicas in the space';
  if (items === null) return zh ? '空间运行状态未能读取' : 'Space status unavailable';
  if (!items.length) return zh ? '空间暂无可查询的工作负载' : 'No workloads in this space';
  const ready = items.reduce((n, w) => n + w.ready, 0);
  const total = items.reduce((n, w) => n + w.desired, 0);
  if (total === 0) return zh ? '空间期望副本数为 0' : 'Space scaled to zero';
  return (zh ? '空间就绪副本 ' : 'Ready replicas in space ') + ready + '/' + total;
}

export function grantActive(grant: { revoked?: boolean; expiresAt?: string }, now = Date.now()) {
  return !grant.revoked && (!grant.expiresAt || Date.parse(grant.expiresAt) > now);
}

export function hasConsoleAccess(
  user?: { role?: string; teamId?: string; memberships?: Array<{ teamId: string; role: string }> } | null
): boolean {
  if (!user) return false;
  if (user.role === 'admin' || user.role === 'ops') return true;
  if (user.memberships && user.memberships.length > 0) {
    return user.memberships.some((m) => Boolean(m.teamId) && m.role === 'lead');
  }
  return user.role === 'lead' && Boolean(user.teamId);
}

export function auditOutcome(ev: AuditEvent, zh: boolean): { tone: Tone; label: string } {
  if (ev.verb === 'verify_service' && ev.source === 'console') {
    if (ev.denied || ev.statusCode >= 400)
      return { tone: 'danger', label: zh ? '验证结果未登记' : 'Check not recorded' };
    if (ev.statusCode !== 201 || !['passed','failed'].includes(ev.subresource || ''))
      return { tone: 'neutral', label: zh ? '验证结果未知' : 'Check result unknown' };
    if(ev.subresource==='failed') return {tone:'danger',label:zh?'人工验证异常':'Reported issue'};
    if(ev.subresource==='passed') return {tone:'good',label:zh?'人工验证通过':'Operator verified'};
  }
  if (ev.denied) {
    if (/production lock|production space|生产锁/i.test(ev.detail || ''))
      return { tone: 'attention', label: zh ? '拦截生产写入' : 'Production write blocked' };
    if (/frozen|限制直接写入/i.test(ev.detail || ''))
      return { tone: 'attention', label: zh ? '空间限制写入' : 'Writes restricted' };
    if (
      ev.resource === 'persistentvolumeclaims' &&
      ev.verb === 'create' &&
      /managed storage|storage request|request (?:a )?(?:PVC|storage)|\/requests\b|先申请存储/i.test(
        ev.detail || ''
      )
    )
      return { tone: 'attention', label: zh ? '需先申请存储' : 'Request storage first' };
    return { tone: 'attention', label: zh ? '已拦截' : 'Blocked' };
  }
  if(ev.source==='mcp'&&ev.statusCode===102)return {tone:'info',label:zh?'开始调用':'Started'};
  if(ev.source==='mcp'&&ev.statusCode===200)return {tone:'good',label:zh?'调用完成':'Tool returned'};
  if (ev.statusCode === 202) return { tone: 'info', label: zh ? '已受理' : 'Accepted' };
  if (ev.statusCode >= 400) return { tone: 'danger', label: zh ? '执行失败' : 'Failed' };
  if (ev.statusCode >= 200 && ev.statusCode < 300) return { tone: 'good', label: zh ? '已完成' : 'Completed' };
  return { tone: 'neutral', label: ev.statusCode ? 'HTTP ' + ev.statusCode : zh ? '结果未知' : 'Unknown' };
}

export function serviceSummary(report:ProductionStatus|undefined,zh:boolean) {
 if(!report || report.serviceStatus!=='observed') return zh?'服务后端待核实':'Check service backends';
 const services=report.services||[];
 if(!services.length)return zh?'当前空间暂无服务':'No Services in this space';
 const disconnected=services.filter(s=>s.status==='no_backends');
 if(disconnected.length)return zh?disconnected.length+' 个服务无可用后端':disconnected.length+(disconnected.length===1?' service without ready backends':' services without ready backends');
 if(report.verificationStatus!=='observed')return zh?'人工验证记录不可用':'Verification history unavailable';
 const reports=report.verifications||{};
 if(services.some(s=>reports[s.name]?.result==='failed')) return zh?'人工验证发现异常':'Operator reported an issue';
 const confirmed=services.filter(s=>s.status==='ready' && reports[s.name]?.result==='passed').length;
 if(confirmed>0)return (zh?'本次配置已人工验证 ':'Operator verified ')+confirmed+'/'+services.length;
 return zh?'业务访问需另行验证':'Verify app access separately';
}

export function buildReminders(
  protectedSpaces: Space[],
  tracks: ReleaseTrack[],
  live: LiveStatus,
  clusters: Cluster[],
  gatewayChecks: Record<string, 'missing' | 'unavailable' | 'ok'>,
  zh: boolean,
  admin: boolean,
  reports:Record<string,ProductionStatus|undefined>={}
) {
  const issues: Reminder[] = [];
  const text = (a: string, b: string) => (zh ? a : b);
  for (const sp of protectedSpaces) {
    const report=reports[sp.id]
    const services=report?.services||[]
    const affectedServices=services.filter(s=>s.status==='no_backends'||report?.verifications?.[s.name]?.result==='failed')
    if(report && (report.serviceStatus==='unknown'||(services.length>0&&report.verificationStatus==='unknown')||affectedServices.length)){
      const failed=affectedServices.length>0;
      issues.push({key:'services-'+sp.id,tone:failed?'danger':'attention',
        heading:failed?serviceSummary(report,zh):text('服务检查未完成','Service checks unavailable'),
        context:[sp.name,...affectedServices.map(s=>s.name)].join(' · '),
        href:'#/spaces/'+encodeURIComponent(sp.id), action:text('检查服务','Review services')})
    }
    const list = live[sp.id];
    const affected = list?.filter((w) => w.status !== 'ready');
    if (list === null || affected?.length || sp.sleeping)
      issues.push({
        key: 'space-' + sp.id,
        tone: list === null ? 'attention' : 'danger',
        heading:
          list === null
            ? text('无法读取生产状态', 'Production status unavailable')
            : sp.sleeping
              ? text('生产空间已暂停', 'Production space suspended')
              : text('检查生产副本', 'Review production replicas'),
        context: [sp.name, affected?.map((w) => w.name + ' ' + w.ready + '/' + w.desired).join(' · ')]
          .filter(Boolean)
          .join(' · '),
        action: text('查看应用', 'Open space'),
        href: '#/spaces/' + sp.id,
      });
  }
  for (const tr of tracks) {
    const space = protectedSpaces.find((s) => s.id === tr.prodSpaceId);
    const { deployingRelease } = summarizeTrackReleases(tr);
    const r = space ? lastProductionRun(tr) : undefined;
    if (space && deployingRelease) {
      issues.push({
        key: 'release-deploying-' + deployingRelease.id,
        tone: 'attention',
        heading: text('生产发布部署中（未就绪）', 'Production rollout in progress'),
        context: [tr.name, deployingRelease.version, space.name].join(' · '),
        action: text('查看进度', 'Track rollout'),
        href: '#/releases?track=' + encodeURIComponent(tr.id),
      });
    }
    if (space && r) {
      const failure = r.prodStatus === 'failed';
      if (failure || (r.prodStatus === 'deployed' && !r.prodPreSnapshotId && r.prodPreSnapshotState !== 'first_deploy')) {
        issues.push({
          key: 'release-' + r.id,
          tone: failure ? 'danger' : 'attention',
          heading: failure
            ? text('生产发布失败', 'Production release failed')
            : text('缺少发布前配置快照', 'No pre-release snapshot'),
          context: [tr.name, r.version, space.name].join(' · '),
          action: failure ? text('排查原因', 'Diagnose') : text('核对恢复范围', 'Check restore options'),
          href: '#/spaces/' + space.id + '?view=' + (failure ? 'diagnosis' : 'restore'),
        });
      }
    }
    // Surface only the latest release deployed to test awaiting QA/lead verification (skip if superseded by a newer prod release).
    const sortedRels = collectTrackSummaryReleases(tr).sort(
      (a, b) => timestamp(b.updatedAt || b.createdAt) - timestamp(a.updatedAt || a.createdAt)
    );
    const latestProdAt = sortedRels
      .filter((rel) => rel.prodStatus === 'deployed')
      .reduce((max, rel) => Math.max(max, timestamp(rel.prodDeployedAt || rel.updatedAt || rel.createdAt)), 0);
    const testCandidate =
      tr.releaseSummary?.testPendingVerifyRelease ||
      sortedRels.find(
        (rel) =>
          rel.testStatus === 'deployed' &&
          !rel.testVerifiedAt &&
          rel.prodStatus !== 'deployed' &&
          timestamp(rel.updatedAt || rel.createdAt) >= latestProdAt
      );
    if (testCandidate) {
      issues.push({
        key: 'verify-test-' + testCandidate.id,
        tone: 'attention',
        heading: text('版本待测试验收', 'Release awaiting test sign-off'),
        context: [tr.name, testCandidate.version, tr.testSpaceName || ''].filter(Boolean).join(' · '),
        action: text('前往验收', 'Open releases'),
        href: '#/releases?track=' + encodeURIComponent(tr.id),
      });
    }
  }
  if (admin)
    for (const c of clusters) {
      const failed = c.status === 'error';
      const check = gatewayChecks[c.id];
      if (failed || check === 'missing' || check === 'unavailable')
        issues.push({
          key: 'cluster-' + c.id,
          tone: failed ? 'danger' : 'attention',
          heading: failed
            ? text('集群连接异常', 'Cluster connection error')
            : check === 'unavailable'
              ? text('无法读取网关状态', 'Gateway status unavailable')
              : text('网关配置待确认', 'Check gateway setup'),
          context:
            c.name +
            (failed || check === 'unavailable' ? '' : text(' · 未发现网关或网关类', ' · Gateway or class missing')),
          action: failed ? text('检查连接', 'Check connection') : text('检查网关', 'Check gateway'),
          href: failed ? '#/clusters' : '#/clusters/components?cluster=' + encodeURIComponent(c.id),
        });
    }
  return issues.sort((a, b) => Number(b.tone === 'danger') - Number(a.tone === 'danger'));
}

export function pendingForScope(requests: ResourceRequest[], cluster: string) {
  return requests
    .filter((r) => r.status === 'pending' && (!cluster || r.clusterId === cluster))
    .sort((a, b) => timestamp(a.createdAt) - timestamp(b.createdAt));
}

export function formatCpuMilli(milli?: number | null): string {
  if (!milli || !Number.isFinite(milli) || milli <= 0) return '0';
  if (milli < 1000) return `${Math.round(milli)}m`;
  const cores = milli / 1000;
  return `${Number(cores.toFixed(cores >= 10 ? 1 : 2))}c`;
}

export function formatMemBytes(bytes?: number | null): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '0';
  const gi = 1024 ** 3;
  const mi = 1024 ** 2;
  if (bytes >= gi) return `${Number((bytes / gi).toFixed(bytes >= 10 * gi ? 0 : 1))}Gi`;
  if (bytes >= mi) return `${Math.round(bytes / mi)}Mi`;
  return `${Math.max(1, Math.round(bytes / 1024))}Ki`;
}

export function parseCpuCores(raw?: string): number {
  const s = (raw || '').trim();
  if (!s) return 0;
  if (s.endsWith('m')) return Number(s.slice(0, -1)) / 1000 || 0;
  return Number(s) || 0;
}

export function parseBytesGi(raw?: string): number {
  const s = (raw || '').trim();
  if (!s) return 0;
  const m = s.match(/^([0-9]*\.?[0-9]+)\s*(Ki|Mi|Gi|Ti|K|M|G|T)?$/i);
  if (!m) return 0;
  const val = Number(m[1]) || 0;
  const unit = (m[2] || '').toLowerCase();
  if (unit === 'ti' || unit === 't') return val * 1024;
  if (unit === 'gi' || unit === 'g' || unit === '') return val;
  if (unit === 'mi' || unit === 'm') return val / 1024;
  if (unit === 'ki' || unit === 'k') return val / (1024 * 1024);
  return val;
}

export function isTokenExpiringSoon(
  grant: { revoked?: boolean; expiresAt?: string },
  now = Date.now(),
  withinDays = 7
): boolean {
  if (!grantActive(grant, now) || !grant.expiresAt) return false;
  const exp = Date.parse(grant.expiresAt);
  return Number.isFinite(exp) && exp - now <= withinDays * 86400_000;
}

export type BudgetDimension = 'spaces' | 'cpu' | 'memory' | 'storage' | 'pods';

export interface TeamBudgetSnapshot {
  spacesUsed: number;
  spacesLimit: number;
  cpuUsed: number;
  cpuLimit: number;
  memUsedGi: number;
  memLimitGi: number;
  storageUsedGi: number;
  storageLimitGi: number;
  podsUsed: number;
  podsLimit: number;
  peakPct: number | null;
  peakDimension: BudgetDimension | null;
}

export function computeTeamBudget(
  team: { quota?: { cpuLimit?: string; memoryLimit?: string; storageLimit?: string; maxPods?: number; maxSpaces?: number } } | undefined,
  teamSpaces: Array<{ quota?: { cpuLimit?: string; memoryLimit?: string; storageLimit?: string; maxPods?: number } }>
): TeamBudgetSnapshot {
  const spacesUsed = teamSpaces.length;
  const cpuUsed = teamSpaces.reduce((sum, sp) => sum + parseCpuCores(sp.quota?.cpuLimit), 0);
  const memUsedGi = teamSpaces.reduce((sum, sp) => sum + parseBytesGi(sp.quota?.memoryLimit), 0);
  const storageUsedGi = teamSpaces.reduce((sum, sp) => sum + parseBytesGi(sp.quota?.storageLimit), 0);
  const podsUsed = teamSpaces.reduce((sum, sp) => sum + (sp.quota?.maxPods || 0), 0);

  const spacesLimit = team?.quota?.maxSpaces || 0;
  const cpuLimit = parseCpuCores(team?.quota?.cpuLimit);
  const memLimitGi = parseBytesGi(team?.quota?.memoryLimit);
  const storageLimitGi = parseBytesGi(team?.quota?.storageLimit);
  const podsLimit = team?.quota?.maxPods || 0;

  const entries: Array<{ dim: BudgetDimension; pct: number }> = [];
  if (spacesLimit > 0) entries.push({ dim: 'spaces', pct: Math.round((spacesUsed / spacesLimit) * 100) });
  if (cpuLimit > 0) entries.push({ dim: 'cpu', pct: Math.round((cpuUsed / cpuLimit) * 100) });
  if (memLimitGi > 0) entries.push({ dim: 'memory', pct: Math.round((memUsedGi / memLimitGi) * 100) });
  if (storageLimitGi > 0) entries.push({ dim: 'storage', pct: Math.round((storageUsedGi / storageLimitGi) * 100) });
  if (podsLimit > 0) entries.push({ dim: 'pods', pct: Math.round((podsUsed / podsLimit) * 100) });

  let peak: { dim: BudgetDimension; pct: number } | null = null;
  for (const e of entries) {
    if (!peak || e.pct > peak.pct) peak = e;
  }

  return {
    spacesUsed,
    spacesLimit,
    cpuUsed,
    cpuLimit,
    memUsedGi,
    memLimitGi,
    storageUsedGi,
    storageLimitGi,
    podsUsed,
    podsLimit,
    peakPct: peak ? peak.pct : null,
    peakDimension: peak ? peak.dim : null,
  };
}
