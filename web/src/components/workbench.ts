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
export function tracksForScope(tracks: ReleaseTrack[], spaces: Space[], scoped: boolean) {
  const ids = new Set(spaces.map((s) => s.id));
  return tracks
    .filter((t) => !scoped || [t.devSpaceId, t.testSpaceId, t.prodSpaceId].some((id) => id && ids.has(id)))
    .map((t) => ({ ...t, releases: [...(t.releases || [])].sort(byRecent) }))
    .sort(
      (a, b) =>
        timestamp(b.releases[0]?.updatedAt || b.updatedAt) - timestamp(a.releases[0]?.updatedAt || a.updatedAt)
    );
}

// The latest production record can be older than the release currently under test.
export function lastProductionRun(t: ReleaseTrack) {
  return (t.releases || [])
    .filter((r) => ['deployed', 'failed', 'rolled_back'].includes(r.prodStatus))
    .sort((a, b) => timestamp(b.prodDeployedAt || b.updatedAt) - timestamp(a.prodDeployedAt || a.updatedAt))[0];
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
  if (items === undefined) return zh ? '请到生产应用页核对副本' : 'Check replicas in Production';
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
        href:'#/production/'+encodeURIComponent(sp.id), action:text('检查服务','Review services')})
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
        action: text('查看应用', 'Open production'),
        href: '#/production/' + sp.id,
      });
  }
  for (const tr of tracks) {
    const space = protectedSpaces.find((s) => s.id === tr.prodSpaceId);
    const r = space ? lastProductionRun(tr) : undefined;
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
          href: '#/production/' + space.id + '?view=' + (failure ? 'diagnosis' : 'restore'),
        });
      }
    }
    // Surface only the latest release deployed to test awaiting QA/lead verification (skip if superseded by a newer prod release).
    const sortedRels = [...(tr.releases || [])].sort((a, b) => timestamp(b.updatedAt || b.createdAt) - timestamp(a.updatedAt || a.createdAt));
    const latestProdAt = sortedRels
      .filter((rel) => rel.prodStatus === 'deployed')
      .reduce((max, rel) => Math.max(max, timestamp(rel.prodDeployedAt || rel.updatedAt || rel.createdAt)), 0);
    const testCandidate = sortedRels.find(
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
