import test from 'node:test';
import assert from 'node:assert/strict';
import {
  auditOutcome,
  grantActive,
  hasConsoleAccess,
  buildReminders,
  computeTeamBudget,
  describeTrackNextStep,
  formatAIKitSummary,
  formatAudit24hWindow,
  formatCpuMilli,
  formatMemBytes,
  formatSpaceRuntimeCell,
  isTokenExpiringSoon,
  lastProductionRun,
  parseAuditHoursParam,
  pendingForScope,
  scopeHealth,
  serviceSummary,
  shortTime,
  stageStatus,
  summarizeTrackReleases,
  tracksForScope,
} from '../src/components/workbench.ts';
import { resourceLabels, shortLabel } from '../src/components/auditLabels.ts';

test('grant guidance ignores revoked, expired and malformed grants', () => {
  const then = Date.parse('2026-12-20T01:00:00Z');
  assert.equal(grantActive({}, then), true);
  assert.equal(grantActive({revoked:true}, then), false);
  assert.equal(grantActive({expiresAt:'unknown'}, then), false);
  assert.equal(grantActive({expiresAt:new Date(then).toISOString()}, then), false);
  assert.equal(grantActive({expiresAt:new Date(then+1).toISOString()}, then), true);
});

test('operator checks distinguish the recorded result from the recording request', () => {
  const event = {verb:'verify_service', source:'console', statusCode:201, subresource:'passed'};
  for (const zh of [true,false]) {
    assert.equal(auditOutcome(event,zh).tone, 'good');
    assert.equal(auditOutcome({...event,subresource:'failed'},zh).tone, 'danger');
    assert.equal(auditOutcome({...event,denied:true},zh).tone, 'danger');
    assert.equal(auditOutcome({...event,subresource:''},zh).tone, 'neutral');
    assert.equal(auditOutcome({...event,statusCode:0},zh).tone, 'neutral');
    assert.equal(auditOutcome({...event,statusCode:503},zh).label, zh ? '验证结果未登记' : 'Check not recorded');
  }
});

const initial = {
  id: 'r1',
  version: '1.0',
  prodStatus: 'deployed',
  testStatus: 'verified',
  prodDeployedAt: '2026-12-15T05:15:01Z',
  updatedAt: '2026-12-15T05:15:01Z',
};
const latest = {
  id: 'r2',
  version: '2.0',
  prodStatus: 'pending',
  testStatus: 'deployed',
  updatedAt: '2026-12-16T05:15:01Z',
};
const tr = {
  id: 't',
  name: 'app',
  devSpaceId: 'd',
  testSpaceId: 's',
  prodSpaceId: 'p',
  releases: [initial, latest],
};
const prod = { id: 'p', name: 'prod', namespace: 'demo' };
const reminders = (track = tr, live = {}, spaces = [prod]) =>
  buildReminders(spaces, [track], live, [], {}, true, true);

test('tracks respect every linked environment and never mutate API data', () => {
  const unrelated = { id: 'other', devSpaceId: 'other', releases: [] };
  for (const id of ['d', 's', 'p'])
    assert.deepEqual(
      tracksForScope([tr, unrelated], [{ id }], true).map((x) => x.id),
      ['t']
    );
  assert.equal(tracksForScope([tr], [], true).length, 0);
  assert.equal(tracksForScope([tr, unrelated], [], false).length, 2);
  assert.equal(tracksForScope([tr], [prod], true)[0].releases[0].id, 'r2');
  assert.equal(tr.releases[0].id, 'r1');
});
test('a new test does not hide missing recovery evidence on a prior production attempt', () => {
  assert.equal(lastProductionRun(tr), initial);
  assert.equal(stageStatus('prod', tr, latest, true).label, '未发布');
  assert.equal(stageStatus('test', tr, latest, true).label, '待验收');
  assert.equal(reminders()[0].href, '#/spaces/p?view=restore');
  // Without a bound production space, only the pending test verification reminder appears.
  assert.deepEqual(reminders(tr, {}, []).map((x) => x.key), ['verify-test-r2']);
  assert.deepEqual(reminders({ ...tr, releases: [{ ...initial, prodPreSnapshotId: 'valid' }] }), []);
});
test('rolled back, pending review and failed are distinct states', () => {
  const review = { ...latest, prodStatus: 'approval_pending' };
  assert.equal(stageStatus('prod', tr, review, false).label, 'In review');
  assert.equal(lastProductionRun({ ...tr, releases: [review, initial] }), initial);
  assert.equal(stageStatus('prod', tr, { ...initial, prodStatus: 'rolled_back' }, true).label, '已恢复配置');
  assert.equal(
    reminders({ ...tr, releases: [{ ...latest, prodStatus: 'failed' }, initial] })[0].href,
    '#/spaces/p?view=diagnosis'
  );
});
test('missing or unlinked environments do not assert deployment or successful verification', () => {
  assert.equal(stageStatus('prod', { ...tr, prodSpaceId: undefined }, initial, true).label, '未关联');
  assert.equal(stageStatus('prod', tr, { ...initial, prodStatus: 'other' }, true).label, '状态未知');
  assert.equal(stageStatus('test', tr, undefined, true).tone, 'neutral');
  assert.equal(stageStatus('dev', tr, undefined, true).label, '待创建版本');
  assert.equal(shortTime('invalid date'), '—');
});
test('readiness applies to the space, with missing measurements, no workloads and stopped workloads distinguished', () => {
  assert.match(
    scopeHealth(
      [
        { ready: 1, desired: 1 },
        { ready: 1, desired: 3 },
      ],
      true
    ),
    /空间就绪副本 2\/4/
  );
  const values = [
    scopeHealth(null, true),
    scopeHealth(undefined, true),
    scopeHealth([], true),
    scopeHealth([{ ready: 0, desired: 0 }], true),
  ];
  assert.equal(new Set(values).size, 4);
  assert.ok(!values.join(' ').includes('就绪'));
  assert.ok(reminders(tr, { p: null }).some((x) => x.key === 'space-p'));
  assert.equal(reminders(tr, { p: [{ ready: 0, desired: 1, status: 'updating' }] })[0].tone, 'danger');
});
const orders = { name: 'orders', status: 'ready', ready: 1 };
const billing = { name: 'billing', status: 'ready', ready: 2 };
const noBackends = { ...orders, status: 'no_backends', ready: 0 };
const unknown = { ...billing, status: 'unknown', ready: 0 };
const passed = { result: 'passed' };
const failed = { result: 'failed' };
const observed = (services, verifications = {}) => ({
  serviceStatus: 'observed',
  verificationStatus: 'observed',
  services,
  verifications,
});
const unavailable = ['服务检查未完成', 'Service checks unavailable'];
const needsCheck = ['业务访问需另行验证', 'Verify app access separately'];
const noServices = ['当前空间暂无服务', 'No Services in this space'];

for (const { name, report, summary, tone, affected = [] } of [
  {
    name: 'a missing report does not imply an outage',
    report: undefined,
    summary: ['服务后端待核实', 'Check service backends'],
  },
  {
    name: 'unreadable service data prompts a check, not an outage alert',
    report: { serviceStatus: 'unknown' },
    summary: ['服务后端待核实', 'Check service backends'],
    tone: 'attention',
  },
  {
    name: 'unreadable verification history is distinct from a failed check',
    report: { ...observed([orders]), verificationStatus: 'unknown' },
    summary: ['人工验证记录不可用', 'Verification history unavailable'],
    tone: 'attention',
  },
  {
    name: 'an empty space ignores past failures for removed services',
    report: observed([], { orders: failed }),
    summary: noServices,
  },
  {
    name: 'an observed empty space needs no service checks even when history is unavailable',
    report: { ...observed([]), verificationStatus: 'unknown' },
    summary: noServices,
  },
  {
    name: 'ready backends alone do not prove app access',
    report: observed([orders], { removed: failed }),
    summary: needsCheck,
  },
  {
    name: 'unknown readiness is neither zero ready backends nor a confirmed pass',
    report: observed([unknown], { billing: passed }),
    summary: needsCheck,
  },
  {
    name: 'only ready services with a passing check count towards verification',
    report: observed([orders, unknown], { orders: passed, billing: passed }),
    summary: ['本次配置已人工验证 1/2', 'Operator verified 1/2'],
  },
  {
    name: 'all observed ready services can be verified without a reminder',
    report: observed([orders, billing], { orders: passed, billing: passed }),
    summary: ['本次配置已人工验证 2/2', 'Operator verified 2/2'],
  },
  {
    name: 'an operator failure is actionable even with all replicas and backends ready',
    report: observed([orders, billing], { orders: failed, billing: passed, removed: failed }),
    summary: ['人工验证发现异常', 'Operator reported an issue'],
    tone: 'danger',
    affected: ['orders'],
  },
  {
    name: 'a single service with no ready backends is actionable even without history',
    report: { ...observed([noBackends, billing]), verificationStatus: 'unknown' },
    summary: ['1 个服务无可用后端', '1 service without ready backends'],
    tone: 'danger',
    affected: ['orders'],
  },
  {
    name: 'missing backends take priority over manual results and list each affected service once',
    report: observed([noBackends, { ...billing, status: 'no_backends', ready: 0 }], {
      orders: passed,
      billing: failed,
    }),
    summary: ['2 个服务无可用后端', '2 services without ready backends'],
    tone: 'danger',
    affected: ['orders', 'billing'],
  },
]) {
  test('service checks: ' + name, () => {
    const live = { p: [{ name: 'orders', status: 'ready', ready: 1, desired: 1 }] };
    const reports = { p: report, unrelated: observed([noBackends], { orders: failed }) };
    for (const [zh, i] of [[true, 0], [false, 1]]) {
      assert.equal(serviceSummary(report, zh), summary[i]);
      const issues = buildReminders([prod], [], live, [], {}, zh, false, reports);
      if (!tone) {
        assert.deepEqual(issues, []);
        continue;
      }
      assert.deepEqual(issues, [
        {
          key: 'services-p',
          tone,
          heading: (tone === 'attention' ? unavailable : summary)[i],
          context: [prod.name, ...affected].join(' · '),
          action: zh ? '检查服务' : 'Review services',
          href: '#/spaces/p',
        },
      ]);
    }
  });
}

test('a failed service check is scoped to its production space even when service names match', () => {
  const other = { id: 'prod/east', name: 'east' };
  const reports = {
    p: observed([orders], { orders: passed }),
    [other.id]: observed([orders], { orders: failed }),
  };
  assert.deepEqual(buildReminders([prod], [], {}, [], {}, true, true, reports), []);
  const issues = buildReminders([prod, other], [], {}, [], {}, true, true, reports);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].context, 'east · orders');
  assert.equal(issues[0].href, '#/spaces/prod%2Feast');
});

test('only a recorded console service check reports a manual verification outcome', () => {
  const event = { verb: 'verify_service', source: 'console', statusCode: 201 };
  for (const [changes, tone, zh, en] of [
    [{ subresource: 'failed' }, 'danger', '人工验证异常', 'Reported issue'],
    [{ subresource: 'passed' }, 'good', '人工验证通过', 'Operator verified'],
    [{ subresource: 'passed', statusCode: 409 }, 'danger', '验证结果未登记', 'Check not recorded'],
    [{ subresource: 'failed', source: 'proxy' }, 'good', '已完成', 'Completed'],
    [{ subresource: 'passed', verb: 'create' }, 'good', '已完成', 'Completed'],
  ]) {
    assert.deepEqual(auditOutcome({ ...event, ...changes }, true), { tone, label: zh });
    assert.deepEqual(auditOutcome({ ...event, ...changes }, false), { tone, label: en });
  }
});

test('cluster issues link to the checked gateway, without offering lead-only viewers an administrator destination', () => {
  const clusters = [{ id: 'cluster-a', name: 'dev', status: 'connected' }];
  const checks = { 'cluster-a': 'missing' };
  assert.equal(buildReminders([], [], {}, clusters, checks, true, true)[0].href, '#/clusters/components?cluster=cluster-a');
  assert.deepEqual(buildReminders([], [], {}, clusters, checks, true, false), []);
});
test('pending requests are filtered by cluster and ordered oldest first', () => {
  const data = [
    { id: 'r3', status: 'pending', clusterId: 'c', createdAt: '2026-02-02' },
    { id: 'r1', status: 'pending', clusterId: 'c', createdAt: '2026-01-31' },
    { id: 'closed', status: 'approved', clusterId: 'c' },
    { id: 'r2', status: 'pending', clusterId: 'other' },
  ];
  assert.deepEqual(
    pendingForScope(data, 'c').map((x) => x.id),
    ['r1', 'r3']
  );
  assert.equal(pendingForScope(data, '').length, 3);
});
test('a denial alone is not proof of a production lock or of an available request path', () => {
  const e = { verb: 'create', resource: 'persistentvolumeclaims', denied: true, statusCode: 403 };
  assert.equal(auditOutcome(e, true).label, '已拦截');
  assert.equal(auditOutcome({ ...e, detail: 'managed storage required' }, true).label, '需先申请存储');
  assert.equal(auditOutcome({ ...e, detail: 'Production Lock' }, true).label, '拦截生产写入');
  assert.equal(auditOutcome({ ...e, detail: 'space frozen' }, true).label, '空间限制写入');
  assert.equal(auditOutcome({ statusCode: 202 }, true).label, '已受理');
  assert.equal(auditOutcome({ statusCode: 502 }, true).tone, 'danger');
  assert.equal(auditOutcome({ statusCode: 0 }, true).label, '结果未知');
});
test('activity labels disambiguate equal names and omit arbitrary address or command strings', () => {
  assert.notEqual(resourceLabels.services, resourceLabels.deployments);
  assert.equal(shortLabel('deploy-demo'), 'deploy-demo');
  assert.equal(shortLabel('https://example.test/?id=123'), '—');
  assert.equal(shortLabel('line1\nline2'), '—');
});

test('first_deploy prod release skips snapshot warning while missing snapshot warns and unverified test release reminds', () => {
  const firstTrack = {
    id: 'trk-1',
    name: 'order-desk',
    prodSpaceId: 'p',
    testSpaceName: 'order-desk-test',
    releases: [
      { id: 'r1', version: '1.0.0', prodStatus: 'deployed', prodPreSnapshotState: 'first_deploy', createdAt: '2026-12-22T01:00:00Z' },
    ],
  };
  assert.deepEqual(buildReminders([prod], [firstTrack], {}, [], {}, true, true), []);

  const missingSnapTrack = {
    id: 'trk-2',
    name: 'billing',
    prodSpaceId: 'p',
    releases: [
      { id: 'r2', version: '2.0.0', prodStatus: 'deployed', prodPreSnapshotState: 'missing', createdAt: '2026-12-22T02:00:00Z' },
    ],
  };
  const missingIssues = buildReminders([prod], [missingSnapTrack], {}, [], {}, true, true);
  assert.equal(missingIssues.length, 1);
  assert.equal(missingIssues[0].heading, '缺少发布前配置快照');

  const verifyTrack = {
    id: 'trk-3',
    name: 'crm',
    testSpaceName: 'crm-test',
    prodSpaceId: 'p',
    releases: [
      { id: 'r3', version: '1.1.0', testStatus: 'deployed', prodStatus: 'pending', updatedAt: '2026-12-22T03:00:00Z' },
    ],
  };
  const verifyIssues = buildReminders([prod], [verifyTrack], {}, [], {}, true, false);
  assert.equal(verifyIssues.length, 1);
  assert.equal(verifyIssues[0].heading, '版本待测试验收');
  assert.equal(verifyIssues[0].href, '#/releases?track=trk-3');
});

test('resource formatters and team budget calculation handle units and limits cleanly', () => {
  assert.equal(formatCpuMilli(0), '0');
  assert.equal(formatCpuMilli(250), '250m');
  assert.equal(formatCpuMilli(1500), '1.5c');
  assert.equal(formatMemBytes(0), '0');
  assert.equal(formatMemBytes(512 * 1024 * 1024), '512Mi');
  assert.equal(formatMemBytes(2.5 * 1024 ** 3), '2.5Gi');

  const b = computeTeamBudget(
    { quota: { cpuLimit: '10', memoryLimit: '20Gi', storageLimit: '100Gi', maxPods: 50, maxSpaces: 5 } },
    [
      { quota: { cpuLimit: '2', memoryLimit: '4Gi', storageLimit: '20Gi', maxPods: 10 } },
      { quota: { cpuLimit: '6', memoryLimit: '8Gi', storageLimit: '30Gi', maxPods: 20 } },
    ]
  );
  assert.equal(b.spacesUsed, 2);
  assert.equal(b.cpuUsed, 8);
  assert.equal(b.memUsedGi, 12);
  assert.equal(b.storageUsedGi, 50);
  assert.equal(b.podsUsed, 30);
  assert.equal(b.peakPct, 80);
  assert.equal(b.peakDimension, 'cpu');

  const podPeak = computeTeamBudget(
    { quota: { cpuLimit: '8', memoryLimit: '16Gi', maxPods: 100 } },
    [{ quota: { cpuLimit: '7', memoryLimit: '14Gi', maxPods: 90 } }]
  );
  assert.equal(podPeak.peakPct, 90);
  assert.equal(podPeak.peakDimension, 'pods');

  const open = computeTeamBudget({ quota: {} }, [{ quota: { cpuLimit: '2' } }]);
  assert.equal(open.peakPct, null);
  assert.equal(open.peakDimension, null);
});

test('isTokenExpiringSoon flags active tokens within threshold and ignores revoked or expired', () => {
  const now = Date.parse('2026-12-24T00:00:00Z');
  assert.equal(isTokenExpiringSoon({ expiresAt: '2026-12-27T00:00:00Z' }, now, 7), true);
  assert.equal(isTokenExpiringSoon({ expiresAt: '2027-01-10T00:00:00Z' }, now, 7), false);
  assert.equal(isTokenExpiringSoon({ revoked: true, expiresAt: '2026-12-27T00:00:00Z' }, now, 7), false);
  assert.equal(isTokenExpiringSoon({ expiresAt: '2026-12-20T00:00:00Z' }, now, 7), false);
  assert.equal(isTokenExpiringSoon({}, now, 7), false);
});

test('summarizeTrackReleases separates live prod version, pending-approval version, and newer dev/test candidates', () => {
  const v100 = {
    id: 'rel-100',
    version: 'v1.0.0',
    testStatus: 'verified',
    prodStatus: 'deployed',
    createdAt: '2026-12-22T01:00:00Z',
    updatedAt: '2026-12-22T02:00:00Z',
    prodDeployedAt: '2026-12-22T02:00:00Z',
  };
  const v101 = {
    id: 'rel-101',
    version: 'v1.0.1',
    testStatus: 'verified',
    prodStatus: 'approval_pending',
    createdAt: '2026-12-23T01:00:00Z',
    updatedAt: '2026-12-23T03:00:00Z',
    testVerifiedAt: '2026-12-23T02:00:00Z',
  };
  const v102 = {
    id: 'rel-102',
    version: 'v1.0.2',
    testStatus: 'pending',
    prodStatus: 'pending',
    createdAt: '2026-12-24T01:00:00Z',
    updatedAt: '2026-12-24T01:00:00Z',
  };

  const summary = summarizeTrackReleases({
    id: 'trk-order',
    name: 'order-center',
    devSpaceId: 'sp-dev',
    testSpaceId: 'sp-test',
    prodSpaceId: 'sp-prod',
    releases: [v100, v101, v102],
  });
  assert.equal(summary.liveProdRelease?.version, 'v1.0.0');
  assert.equal(summary.pendingApprovalRelease?.version, 'v1.0.1');
  assert.equal(summary.latestRelease?.version, 'v1.0.2');
  assert.equal(summary.testRelease?.version, 'v1.0.1');

  // First production release awaiting approval with no prior live version
  const firstPending = summarizeTrackReleases({
    id: 'trk-first',
    name: 'new-service',
    devSpaceId: 'sp-dev',
    prodSpaceId: 'sp-prod',
    releases: [{ ...v101, id: 'rel-first', version: 'v0.1.0' }],
  });
  assert.equal(firstPending.liveProdRelease, undefined);
  assert.equal(firstPending.pendingApprovalRelease?.version, 'v0.1.0');
});

test('parseAuditHoursParam and formatAudit24hWindow align 24h entry with AuditView and separate unknown, error, empty, zero, and 200+ cap', () => {
  assert.equal(parseAuditHoursParam('24'), '24');
  assert.equal(parseAuditHoursParam('168'), '168');
  assert.equal(parseAuditHoursParam('720'), '720');
  assert.equal(parseAuditHoursParam(''), 'all');
  assert.equal(parseAuditHoursParam(undefined), 'all');
  assert.equal(parseAuditHoursParam('999'), 'all');

  const unk = formatAudit24hWindow(undefined, undefined, true);
  const err = formatAudit24hWindow(null, null, true);
  const empty = formatAudit24hWindow([], [], true);
  const zero = formatAudit24hWindow([], [{ id: 1, denied: false }], true);
  const some = formatAudit24hWindow([{ id: 2, denied: true }], [{ id: 1, denied: false }, { id: 2, denied: true }], true);
  const capped = formatAudit24hWindow(
    Array.from({ length: 200 }, (_, i) => ({ id: i, denied: true })),
    Array.from({ length: 200 }, (_, i) => ({ id: i, denied: true })),
    false
  );

  assert.equal(unk.state, 'unknown');
  assert.equal(unk.blockedCount, null);
  assert.equal(err.state, 'error');
  assert.equal(err.blockedCount, null);
  assert.notEqual(err.value, '0');
  assert.equal(empty.state, 'empty');
  assert.notEqual(empty.subtitle, zero.subtitle);
  assert.equal(zero.state, 'zero');
  assert.equal(zero.value, '0');
  assert.equal(zero.totalLabel, '1');
  assert.equal(some.state, 'value');
  assert.equal(some.value, '1');
  assert.equal(some.totalLabel, '2');
  assert.equal(capped.value, '200+');
  assert.equal(capped.totalLabel, '200+');
});

test('formatAIKitSummary and formatSpaceRuntimeCell never fabricate 4 Skill · 1 MCP or Ready when data is unknown or failed', () => {
  for (const zh of [true, false]) {
    const u = formatAIKitSummary(undefined, 'team-a', zh);
    const e = formatAIKitSummary(null, 'team-a', zh);
    const m = formatAIKitSummary({}, 'team-a', zh);
    const z = formatAIKitSummary({ 'team-a': { teamId: 'team-a', skillCount: 0, mcpCount: 0 } }, 'team-a', zh);
    const v = formatAIKitSummary({ 'team-a': { teamId: 'team-a', skillCount: 5, mcpCount: 2 } }, 'team-a', zh);

    assert.equal(new Set([u.label, e.label, m.label, z.label, v.label]).size, 5);
    assert.ok(![u.label, e.label, m.label].some((lbl) => lbl.includes('4') || lbl.includes('1')));
    assert.equal(z.label, '0 Skill · 0 MCP');
    assert.equal(v.label, '5 Skill · 2 MCP');
    assert.equal(v.hasCustom, true);

    const rtUnknown = formatSpaceRuntimeCell({ usageState: 'unknown' }, zh);
    const rtError = formatSpaceRuntimeCell({ usageState: 'error' }, zh);
    const rtMissing = formatSpaceRuntimeCell({ usageState: 'ready', usage: undefined }, zh);
    const rtEmpty = formatSpaceRuntimeCell({ usageState: 'ready', usage: { runningPods: 0, podCount: 0, workloadCount: 0 } }, zh);
    const rtScaledZero = formatSpaceRuntimeCell({ usageState: 'ready', usage: { runningPods: 0, podCount: 0, workloadCount: 2 } }, zh);
    const rtDegraded = formatSpaceRuntimeCell({ usageState: 'ready', usage: { runningPods: 1, podCount: 3, workloadCount: 2 } }, zh);
    const rtGood = formatSpaceRuntimeCell({ usageState: 'ready', usage: { runningPods: 3, podCount: 3, workloadCount: 2 } }, zh);

    const nonHealthyLabels = [rtUnknown.label, rtError.label, rtMissing.label, rtEmpty.label, rtScaledZero.label];
    assert.equal(new Set(nonHealthyLabels).size, 5);
    assert.ok(!nonHealthyLabels.some((lbl) => /就绪|Ready/i.test(lbl)));
    assert.equal(rtDegraded.tone, 'attention');
    assert.equal(rtGood.tone, 'good');
  }
});

test('hasConsoleAccess matches backend admin/lead authorization and routes ordinary members directly to portal', () => {
  assert.equal(hasConsoleAccess(null), false);
  assert.equal(hasConsoleAccess(undefined), false);
  assert.equal(hasConsoleAccess({ role: 'admin' }), true);
  assert.equal(hasConsoleAccess({ role: 'ops' }), true);
  assert.equal(hasConsoleAccess({ role: 'lead', teamId: 'order-team' }), true);
  // Multi-team user whose primary role is dev in default team, but lead in order-team
  assert.equal(
    hasConsoleAccess({
      role: 'dev',
      teamId: 'default',
      memberships: [
        { teamId: 'default', role: 'dev' },
        { teamId: 'order-team', role: 'lead' },
      ],
    }),
    true
  );
  // Ordinary members must not trigger console global member-directory requests
  assert.equal(
    hasConsoleAccess({
      role: 'dev',
      teamId: 'order-team',
      memberships: [{ teamId: 'order-team', role: 'dev' }],
    }),
    false
  );
  // Former lead removed from all teams (empty teamId / memberships) has no console lead scope
  assert.equal(hasConsoleAccess({ role: 'lead', teamId: '', memberships: [] }), false);
  assert.equal(
    hasConsoleAccess({ role: 'lead', teamId: 'order-team', memberships: [{ teamId: 'order-team', role: 'dev' }] }),
    false
  );
});

test('describeTrackNextStep highlights only approval or failure and distinguishes newer candidate alongside pending approval', () => {
  const dualTrack = {
    id: 'trk-dual',
    name: 'order-center',
    devSpaceId: 'sp-dev',
    testSpaceId: 'sp-test',
    prodSpaceId: 'sp-prod',
    releases: [
      { id: 'r3', version: 'v1.0.2', testStatus: 'deployed', prodStatus: 'pending', createdAt: '2026-12-25T07:00:00Z' },
      { id: 'r2', version: 'v1.0.1', testStatus: 'verified', prodStatus: 'approval_pending', createdAt: '2026-12-25T05:00:00Z' },
      { id: 'r1', version: 'v1.0.0', testStatus: 'verified', prodStatus: 'deployed', prodDeployedAt: '2026-12-23T06:00:00Z', createdAt: '2026-12-23T05:00:00Z' },
    ],
  };
  const dualZh = describeTrackNextStep(dualTrack, true);
  assert.equal(dualZh.liveText, 'v1.0.0');
  assert.equal(dualZh.hasLive, true);
  assert.equal(dualZh.primaryVersion, 'v1.0.1');
  assert.equal(dualZh.primaryStageLabel, '待生产审批');
  assert.equal(dualZh.primaryHighlight, 'approval');
  assert.equal(dualZh.secondaryCandidateText, '另有候选 v1.0.2（测试待验收）');
  assert.equal(dualZh.secondaryHighlight, 'none');
  assert.equal(dualZh.actionLabel, '处理审批');

  // Normal progression stays neutral (primaryHighlight === 'none')
  const normalTrack = {
    ...dualTrack,
    releases: [
      { id: 'r4', version: 'v2.4.0', testStatus: 'verified', prodStatus: 'pending', createdAt: '2026-12-25T08:00:00Z' },
      { id: 'r1', version: 'v2.3.0', testStatus: 'verified', prodStatus: 'deployed', prodDeployedAt: '2026-12-23T06:00:00Z', createdAt: '2026-12-23T05:00:00Z' },
    ],
  };
  const normalZh = describeTrackNextStep(normalTrack, true);
  assert.equal(normalZh.liveText, 'v2.3.0');
  assert.equal(normalZh.primaryVersion, 'v2.4.0');
  assert.equal(normalZh.primaryHighlight, 'none');
  assert.equal(normalZh.actionLabel, '申请上线');

  // Failed deploy highlights as danger
  const failedTrack = {
    ...dualTrack,
    releases: [
      { id: 'r5', version: 'v1.2.1', testStatus: 'verified', prodStatus: 'failed', createdAt: '2026-12-25T08:00:00Z' },
      { id: 'r1', version: 'v1.2.0', testStatus: 'verified', prodStatus: 'deployed', prodDeployedAt: '2026-12-23T06:00:00Z', createdAt: '2026-12-23T05:00:00Z' },
    ],
  };
  const failedEn = describeTrackNextStep(failedTrack, false);
  assert.equal(failedEn.liveText, 'v1.2.0');
  assert.equal(failedEn.primaryVersion, 'v1.2.1');
  assert.equal(failedEn.primaryHighlight, 'danger');
  assert.equal(failedEn.actionLabel, 'Inspect failure');
});

test('summarizeTrackReleases restores live, pending approval, candidate, and failed states from releaseLimit=0 summary', () => {
  const track = {
    id: 'trk-summary',
    name: 'Order API',
    description: '',
    teamId: 'team-1',
    devSpaceId: 'sp-dev',
    testSpaceId: 'sp-test',
    prodSpaceId: 'sp-prod',
    testOverlay: {},
    prodOverlay: {},
    requireTestPass: true,
    autoFreezeProd: true,
    createdBy: 'admin',
    createdAt: '2026-12-20T00:00:00Z',
    updatedAt: '2026-12-25T10:00:00Z',
    releaseTotal: 25,
    releasesHasMore: true,
    activeProdRelease: {
      id: 'r-1',
      trackId: 'trk-summary',
      version: 'v1.0.0',
      prodStatus: 'deployed',
      testStatus: 'verified',
      prodDeployedAt: '2026-12-21T00:00:00Z',
      createdAt: '2026-12-21T00:00:00Z',
      updatedAt: '2026-12-21T00:00:00Z',
    },
    latestRelease: {
      id: 'r-4',
      trackId: 'trk-summary',
      version: 'v1.3.0',
      prodStatus: 'pending',
      testStatus: 'verified',
      createdAt: '2026-12-25T10:00:00Z',
      updatedAt: '2026-12-25T10:00:00Z',
    },
    releaseSummary: {
      total: 25,
      pendingApproval: 1,
      testPendingVerify: 0,
      testVerified: 3,
      deployedProd: 1,
      failed: 1,
      hasPendingApproval: true,
      hasTestPendingVerify: false,
      hasFailed: true,
      pendingApprovalRelease: {
        id: 'r-3',
        trackId: 'trk-summary',
        version: 'v1.2.0',
        prodStatus: 'approval_pending',
        testStatus: 'verified',
        createdAt: '2026-12-24T10:00:00Z',
        updatedAt: '2026-12-24T10:00:00Z',
      },
      failedRelease: {
        id: 'r-2',
        trackId: 'trk-summary',
        version: 'v1.1.0',
        prodStatus: 'failed',
        testStatus: 'verified',
        createdAt: '2026-12-23T10:00:00Z',
        updatedAt: '2026-12-23T10:00:00Z',
      },
    },
    releases: [],
  };

  const sum = summarizeTrackReleases(track);
  assert.equal(sum.liveProdRelease?.version, 'v1.0.0');
  assert.equal(sum.pendingApprovalRelease?.version, 'v1.2.0');
  assert.equal(sum.latestRelease?.version, 'v1.3.0');
  assert.equal(sum.latestProdAttempt?.version, 'v1.1.0');
  assert.equal(sum.latestProdAttempt?.prodStatus, 'failed');

  const row = describeTrackNextStep(track, true);
  assert.equal(row.liveText, 'v1.0.0');
  assert.equal(row.primaryVersion, 'v1.2.0');
  assert.equal(row.primaryHighlight, 'approval');
  assert(row.secondaryCandidateText?.includes('v1.3.0'), 'newer candidate must remain distinct alongside pending approval');
});
