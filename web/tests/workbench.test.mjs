import test from 'node:test';
import assert from 'node:assert/strict';
import {
  auditOutcome,
  buildReminders,
  lastProductionRun,
  pendingForScope,
  scopeHealth,
  shortTime,
  stageStatus,
  tracksForScope,
} from '../src/components/workbench.ts';
import { resourceLabels, shortLabel } from '../src/components/auditLabels.ts';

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
  assert.equal(reminders()[0].href, '#/production/p?view=restore');
  assert.deepEqual(reminders(tr, {}, []), []);
  assert.deepEqual(reminders({ ...tr, releases: [{ ...initial, prodPreSnapshotId: 'valid' }] }), []);
});
test('rolled back, pending review and failed are distinct states', () => {
  const review = { ...latest, prodStatus: 'approval_pending' };
  assert.equal(stageStatus('prod', tr, review, false).label, 'In review');
  assert.equal(lastProductionRun({ ...tr, releases: [review, initial] }), initial);
  assert.equal(stageStatus('prod', tr, { ...initial, prodStatus: 'rolled_back' }, true).label, '已恢复配置');
  assert.equal(
    reminders({ ...tr, releases: [{ ...latest, prodStatus: 'failed' }, initial] })[0].href,
    '#/production/p?view=diagnosis'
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
test('cluster issues link to the checked gateway, without offering lead-only viewers an administrator destination', () => {
  const clusters = [{ id: 'cluster-a', name: 'dev', status: 'connected' }];
  const checks = { 'cluster-a': 'missing' };
  assert.equal(buildReminders([], [], {}, clusters, checks, true, true)[0].href, '#/plugins?cluster=cluster-a');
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
