import test from 'node:test';
import assert from 'node:assert/strict';
import { formatRoleLabel, normalizeRole } from '../src/roles.ts';
import {
  describePortalReviewReleaseStatus,
  partitionPortalReviewReleases,
  summarizeSpaceDiagnosis,
  teamMembershipRoleOptions,
} from '../src/components/teamPortalSpacesHelpers.ts';

test('teamMembershipRoleOptions emits unique canonical labels for admin and lead while preserving legacy role normalization', () => {
  const adminOpts = teamMembershipRoleOptions(true);
  const leadOpts = teamMembershipRoleOptions(false);
  assert.deepEqual(adminOpts, ['lead', 'dev']);
  assert.deepEqual(leadOpts, ['dev']);

  for (const zh of [true, false]) {
    const adminLabels = adminOpts.map((r) => formatRoleLabel(r, zh));
    assert.equal(new Set(adminLabels).size, adminLabels.length, 'admin dropdown must not contain duplicate labels');
    const leadLabels = leadOpts.map((r) => formatRoleLabel(r, zh));
    assert.equal(new Set(leadLabels).size, leadLabels.length, 'lead dropdown must not contain duplicate labels');
  }
  assert.equal(normalizeRole('qa'), 'dev');
  assert.equal(normalizeRole('pm'), 'dev');
  assert.equal(normalizeRole('lead'), 'lead');
});

test('partitionPortalReviewReleases shows only newest release per (track, stage) and folds older acceptance records into history', () => {
  const releases = [
    {
      releaseId: 'rel-100-test',
      trackId: 'trk-order',
      trackName: '订单中心',
      version: 'v1.0.0',
      stage: 'test',
      spaceId: 'sp-test',
      spaceName: '订单-测试',
      namespace: 'test-order',
      testStatus: 'verified',
      testVerified: true,
      accessUrls: [],
      updatedAt: '2026-12-25T10:00:00Z',
    },
    {
      releaseId: 'rel-110-test',
      trackId: 'trk-order',
      trackName: '订单中心',
      version: 'v1.1.0',
      stage: 'test',
      spaceId: 'sp-test',
      spaceName: '订单-测试',
      namespace: 'test-order',
      testStatus: 'verified',
      testVerified: true,
      accessUrls: [],
      updatedAt: '2026-12-26T09:00:00Z',
    },
    {
      releaseId: 'rel-100-prod',
      trackId: 'trk-order',
      trackName: '订单中心',
      version: 'v1.0.0',
      stage: 'prod',
      spaceId: 'sp-prod',
      spaceName: '订单-生产',
      namespace: 'prod-order',
      testVerified: true,
      prodStatus: 'deployed',
      accessUrls: [],
      updatedAt: '2026-12-25T12:00:00Z',
    },
  ];

  const { current, history } = partitionPortalReviewReleases(releases);
  assert.equal(current.length, 2);
  assert.deepEqual(
    current.map((r) => `${r.stage}:${r.version}`),
    ['test:v1.1.0', 'prod:v1.0.0']
  );
  assert.equal(history.length, 1);
  assert.equal(history[0].releaseId, 'rel-100-test');
});

test('describePortalReviewReleaseStatus never labels deploying or pending prod releases as Live', () => {
  const base = {
    releaseId: 'r1',
    trackId: 't1',
    trackName: '订单中心',
    version: 'v1.1.0',
    stage: 'prod',
    spaceId: 'sp-prod',
    spaceName: '生产',
    namespace: 'prod-order',
    testVerified: true,
    accessUrls: [],
    updatedAt: '2026-12-26T09:00:00Z',
  };

  for (const prodStatus of ['deploying', 'pending', 'approval_pending', 'failed', 'rolled_back', '']) {
    const zhRes = describePortalReviewReleaseStatus({ ...base, prodStatus }, true);
    const enRes = describePortalReviewReleaseStatus({ ...base, prodStatus }, false);
    assert.notEqual(zhRes.label, '线上运行');
    assert.notEqual(enRes.label, 'Live in Prod');
  }

  assert.equal(describePortalReviewReleaseStatus({ ...base, prodStatus: 'deployed' }, true).label, '线上运行');
  assert.equal(describePortalReviewReleaseStatus({ ...base, prodStatus: 'deployed' }, false).label, 'Live in Prod');
});

test('summarizeSpaceDiagnosis refuses to mark created 1/1 Pod as healthy when desired workload replicas are 1/2 (quota shortfall)', () => {
  const report = {
    spaceId: 'sp-prod',
    namespace: 'prod-order',
    healthy: true,
    totalPods: 1,
    readyPods: 1,
    unhealthyPods: [],
    warningEvents: [
      {
        reason: 'FailedCreate',
        object: 'ReplicaSet/order-api-abc',
        message: 'pods "order-api-abc-2" is forbidden: exceeded quota',
        count: 3,
      },
    ],
    services: [{ name: 'order-api', readyEndpoints: 1 }],
    summary: 'Pods ready 1/1',
    hints: [],
    diagnosedAt: '2026-12-26T10:00:00Z',
  };

  const zhShortfall = summarizeSpaceDiagnosis(report, [{ ready: 1, desired: 2 }], false, true);
  assert.equal(zhShortfall.tone, 'warning');
  assert.equal(zhShortfall.replicaShortfall, true);
  assert.match(zhShortfall.text, /期望副本未达标/);
  assert.match(zhShortfall.text, /1\/2/);
  assert.match(zhShortfall.text, /已创建 Pod 就绪 1\/1/);

  const enShortfall = summarizeSpaceDiagnosis(report, [{ ready: 1, desired: 2 }], false, false);
  assert.equal(enShortfall.tone, 'warning');
  assert.match(enShortfall.text, /1\/2 ready/);
  assert.match(enShortfall.text, /created Pods ready 1\/1/);

  const healthyMet = summarizeSpaceDiagnosis(
    { ...report, readyPods: 2, totalPods: 2, warningEvents: [] },
    [{ ready: 2, desired: 2 }],
    false,
    true
  );
  assert.equal(healthyMet.tone, 'healthy');
  assert.equal(healthyMet.replicaShortfall, false);
  assert.match(healthyMet.text, /已创建 Pod 就绪 2\/2（期望副本 2\/2 达标）/);
});
