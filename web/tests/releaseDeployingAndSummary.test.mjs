// Unit tests for release deploying semantics, releaseLimit=0 summary fallbacks,
// and quota/FailedCreate rollout event detection. Zero browser/network/private-path deps.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const nodeRequire = createRequire(import.meta.url);
const testsDir = dirname(fileURLToPath(import.meta.url));
const srcDir = resolve(testsDir, '../src');

function loadTsModule(relPath, mocks = {}) {
  const fullPath = resolve(srcDir, relPath);
  const source = readFileSync(fullPath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    fileName: fullPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} };
  const localRequire = (spec) => {
    if (Object.prototype.hasOwnProperty.call(mocks, spec)) return mocks[spec];
    return nodeRequire(spec);
  };
  const fn = new Function('require', 'module', 'exports', transpiled);
  fn(localRequire, mod, mod.exports);
  return mod.exports;
}

const workbench = loadTsModule('components/workbench.ts');
const rolloutPanel = loadTsModule('components/RolloutMonitorPanel.tsx', {
  'lucide-react': new Proxy({}, { get: () => () => null }),
  '../api': { api: {} },
  './workbench': workbench,
  './ReleaseActionModal': { shortImage: (s) => s || '' },
});

function makeRelease(overrides = {}) {
  return {
    id: overrides.id || 'rel-1',
    trackId: 'tr-1',
    version: overrides.version || 'v1.0.0',
    hasMigration: false,
    currentStage: 'prod',
    testStatus: overrides.testStatus || 'verified',
    prodStatus: overrides.prodStatus || 'pending',
    createdBy: 'dev',
    createdAt: overrides.createdAt || '2026-12-26T01:00:00Z',
    updatedAt: overrides.updatedAt || '2026-12-26T02:00:00Z',
    ...overrides,
  };
}

function makeTrack(overrides = {}) {
  return {
    id: 'tr-1',
    name: 'order-service',
    description: 'Order pipeline',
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
    updatedAt: '2026-12-26T02:00:00Z',
    releases: [],
    ...overrides,
  };
}

test('summarizeTrackReleases preserves live deployed release while separating deploying and approval_pending', () => {
  const live = makeRelease({
    id: 'rel-live',
    version: 'v1.0.1',
    prodStatus: 'deployed',
    prodDeployedAt: '2026-12-25T10:00:00Z',
  });
  const deploying = makeRelease({
    id: 'rel-deploying',
    version: 'v1.0.2',
    prodStatus: 'deploying',
    updatedAt: '2026-12-26T03:00:00Z',
  });
  const pending = makeRelease({
    id: 'rel-pending',
    version: 'v1.0.3',
    prodStatus: 'approval_pending',
    updatedAt: '2026-12-26T04:00:00Z',
  });
  const tr = makeTrack({
    activeProdRelease: live,
    releases: [pending, deploying, live],
    releaseSummary: {
      total: 3,
      pendingApproval: 1,
      deployingProd: 1,
      testPendingVerify: 0,
      testVerified: 3,
      deployedProd: 1,
      failed: 0,
      hasPendingApproval: true,
      hasDeployingProd: true,
      hasTestPendingVerify: false,
      hasFailed: false,
      deployingProdRelease: deploying,
      pendingApprovalRelease: pending,
    },
  });

  const summary = workbench.summarizeTrackReleases(tr);
  assert.equal(summary.liveProdRelease?.version, 'v1.0.1');
  assert.equal(summary.deployingRelease?.version, 'v1.0.2');
  assert.equal(summary.pendingApprovalRelease?.version, 'v1.0.3');

  // If backend activeProdRelease accidentally reports a non-deployed release, do not treat it as live
  const trackWithNonDeployedActive = makeTrack({
    activeProdRelease: deploying,
    releases: [deploying, live],
  });
  assert.equal(workbench.summarizeTrackReleases(trackWithNonDeployedActive).liveProdRelease?.version, 'v1.0.1');
});

test('stageStatus and describeTrackNextStep distinguish deploying from live in ZH and EN', () => {
  const live = makeRelease({ id: 'rel-1', version: 'v2.0.0', prodStatus: 'deployed', prodDeployedAt: '2026-12-25T10:00:00Z' });
  const deploying = makeRelease({ id: 'rel-2', version: 'v2.0.1', prodStatus: 'deploying', updatedAt: '2026-12-26T03:00:00Z' });
  const tr = makeTrack({ activeProdRelease: live, releases: [deploying, live] });

  const stZh = workbench.stageStatus('prod', tr, deploying, true);
  const stEn = workbench.stageStatus('prod', tr, deploying, false);
  assert.equal(stZh.label, '部署中（未就绪）');
  assert.equal(stEn.label, 'Deploying (not ready)');
  assert.equal(stZh.tone, 'info');

  const rowZh = workbench.describeTrackNextStep(tr, true);
  const rowEn = workbench.describeTrackNextStep(tr, false);
  assert.equal(rowZh.liveText, 'v2.0.0');
  assert.equal(rowZh.primaryVersion, 'v2.0.1');
  assert.match(rowZh.primaryStageLabel, /部署中/);
  assert.equal(rowEn.liveText, 'v2.0.0');
  assert.equal(rowEn.primaryVersion, 'v2.0.1');
  assert.match(rowEn.primaryStageLabel, /deploying/i);
});

test('buildReminders surfaces testPendingVerifyRelease and deployingRelease when releases array is empty', () => {
  const testCandidate = makeRelease({
    id: 'rel-qa',
    version: 'v1.4.0',
    testStatus: 'deployed',
    prodStatus: 'pending',
    testVerifiedAt: undefined,
  });
  const deploying = makeRelease({
    id: 'rel-dep',
    version: 'v1.3.9',
    testStatus: 'verified',
    prodStatus: 'deploying',
  });
  const tr = makeTrack({
    releases: [],
    releaseTotal: 8,
    releaseSummary: {
      total: 8,
      pendingApproval: 0,
      deployingProd: 1,
      testPendingVerify: 1,
      testVerified: 6,
      deployedProd: 1,
      failed: 0,
      hasPendingApproval: false,
      hasDeployingProd: true,
      hasTestPendingVerify: true,
      hasFailed: false,
      testPendingVerifyRelease: testCandidate,
      deployingProdRelease: deploying,
    },
  });
  const prodSpace = { id: 'sp-prod', name: 'order-prod', clusterId: 'c1', teamId: 'team-1', namespace: 'order-prod' };
  const remindersZh = workbench.buildReminders([prodSpace], [tr], { 'sp-prod': [] }, [], {}, true, false, {});
  const remindersEn = workbench.buildReminders([prodSpace], [tr], { 'sp-prod': [] }, [], {}, false, false, {});

  assert.ok(remindersZh.some((r) => r.key === 'verify-test-rel-qa'));
  assert.ok(remindersZh.some((r) => r.key === 'release-deploying-rel-dep' && r.heading.includes('部署中')));
  assert.ok(remindersEn.some((r) => r.key === 'verify-test-rel-qa'));
  assert.ok(remindersEn.some((r) => r.key === 'release-deploying-rel-dep' && /rollout in progress/i.test(r.heading)));
});

test('hasQuotaOrCreateFailureEvent catches 1/2 quota-blocked ReplicaSet FailedCreate events', () => {
  const blocked = {
    clusterId: 'c1',
    namespace: 'order-prod',
    sampledAt: '2026-12-26T04:00:00Z',
    summary: { total: 1, ready: 0, updating: 1, failed: 0 },
    workloads: [{ kind: 'Deployment', name: 'api', desired: 2, updated: 1, ready: 1, status: 'updating' }],
    events: [
      {
        type: 'Warning',
        reason: 'FailedCreate',
        object: 'ReplicaSet/api-7f',
        message: 'Error creating: pods "api-7f-abc" is forbidden: exceeded quota: space-quota',
        lastSeen: '2026-12-26T04:00:00Z',
      },
    ],
  };
  assert.equal(rolloutPanel.hasQuotaOrCreateFailureEvent(blocked), true);

  const healthy = {
    ...blocked,
    summary: { total: 1, ready: 1, updating: 0, failed: 0 },
    workloads: [{ kind: 'Deployment', name: 'api', desired: 2, updated: 2, ready: 2, status: 'ready' }],
  };
  assert.equal(rolloutPanel.hasQuotaOrCreateFailureEvent(healthy), false);

  const benign = {
    ...blocked,
    events: [
      {
        type: 'Normal',
        reason: 'ScalingReplicaSet',
        object: 'Deployment/api',
        message: 'Scaled up replica set api-7f to 2',
        lastSeen: '2026-12-26T04:00:00Z',
      },
    ],
  };
  assert.equal(rolloutPanel.hasQuotaOrCreateFailureEvent(benign), false);
});

test('ReleasesView, OverviewView, and ReleaseActionModal use releaseSummary fallbacks and mobile/deploying guards', () => {
  const releasesView = readFileSync(resolve(srcDir, 'components/ReleasesView.tsx'), 'utf8');
  const overviewView = readFileSync(resolve(srcDir, 'components/OverviewView.tsx'), 'utf8');
  const actionModal = readFileSync(resolve(srcDir, 'components/ReleaseActionModal.tsx'), 'utf8');

  assert.match(releasesView, /tr\.releaseTotal \?\? tr\.releaseSummary\?\.total \?\? \(tr\.releases \|\| \[\]\)\.length/);
  assert.match(releasesView, /matchMedia\('\(max-width: 767px\)'\)/);
  assert.match(releasesView, /isMobile \?/);
  assert.match(releasesView, /deployingProdRelease/);
  assert.match(releasesView, /hasDeployingProd/);
  assert.match(releasesView, /activeLoadInFlightRef/);
  assert.match(overviewView, /tr\.releaseSummary\?\.testPendingVerifyRelease/);
  assert.match(overviewView, /tr\.releaseSummary\?\.deployingProdRelease/);
  assert.match(actionModal, /blockedByDeploying/);
});

test('summarizeTrackReleases handles real Go releaseLimit=0 deployingProdRelease while keeping liveProdRelease', () => {
  const live = makeRelease({
    id: 'rel-live',
    version: 'v3.0.0',
    prodStatus: 'deployed',
    prodDeployedAt: '2026-12-25T10:00:00Z',
  });
  const deploying = makeRelease({
    id: 'rel-dep',
    version: 'v3.1.0',
    prodStatus: 'deploying',
    prodDeployStartedAt: '2026-12-26T10:00:00Z',
  });
  const tr = makeTrack({
    releases: [],
    releaseTotal: 5,
    activeProdRelease: live,
    deployingProdRelease: deploying,
    releaseSummary: {
      total: 5,
      pendingApproval: 0,
      deployingProd: 1,
      testPendingVerify: 0,
      testVerified: 4,
      deployedProd: 1,
      failed: 0,
      hasPendingApproval: false,
      hasDeployingProd: true,
      hasTestPendingVerify: false,
      hasFailed: false,
      deployingProdRelease: deploying,
    },
  });

  const summary = workbench.summarizeTrackReleases(tr);
  assert.equal(summary.liveProdRelease?.version, 'v3.0.0');
  assert.equal(summary.deployingRelease?.version, 'v3.1.0');

  const rowZh = workbench.describeTrackNextStep(tr, true);
  assert.equal(rowZh.liveText, 'v3.0.0');
  assert.equal(rowZh.primaryVersion, 'v3.1.0');
  assert.match(rowZh.primaryStageLabel, /部署中/);
});
