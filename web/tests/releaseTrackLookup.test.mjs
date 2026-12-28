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
const lookup = loadTsModule('components/releaseTrackLookup.ts', {
  './workbench': workbench,
});

function makeRelease(overrides = {}) {
  return {
    id: 'rel-1',
    trackId: 'trk-1',
    version: 'v1.0.0',
    testStatus: 'verified',
    prodStatus: 'deployed',
    createdAt: '2026-12-01T10:00:00Z',
    updatedAt: '2026-12-01T10:05:00Z',
    prodDeployedAt: '2026-12-01T10:05:00Z',
    ...overrides,
  };
}

function makeTrack(overrides = {}) {
  return {
    id: 'trk-1',
    name: 'orders-api',
    teamId: 'team-1',
    devSpaceId: 'sp-dev',
    testSpaceId: 'sp-test',
    prodSpaceId: 'sp-prod',
    prodSpaceName: 'orders-prod',
    prodNamespace: 'orders-prod',
    releaseTotal: 0,
    releasesHasMore: false,
    releases: [],
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

function makeRequest(overrides = {}) {
  return {
    id: 'req-1',
    type: 'release_prod',
    status: 'pending',
    clusterId: 'host',
    clusterName: 'host',
    teamId: 'team-1',
    spaceId: 'sp-prod',
    spaceName: 'orders-prod',
    namespace: 'orders-prod',
    createdAt: '2026-12-26T10:00:00Z',
    ...overrides,
  };
}

test('SpacesView loadProdSpaceTracks uses scoped releaseLimit=0 and preserves historical snapshot restore releaseId', async () => {
  const listTrackCalls = [];
  const hydratedTrackIds = [];

  const oldSnapRel = makeRelease({
    id: 'rel-002',
    trackId: 'trk-orders',
    version: 'v1.0.2',
    prodStatus: 'deployed',
    prodPreSnapshotId: 'snap-old-002',
    createdAt: '2026-10-01T10:00:00Z',
    prodDeployedAt: '2026-10-01T10:05:00Z',
  });
  const latestRel = makeRelease({
    id: 'rel-125',
    trackId: 'trk-orders',
    version: 'v2.5.0',
    prodStatus: 'deployed',
    prodPreSnapshotId: 'snap-125',
    createdAt: '2026-12-26T10:00:00Z',
    prodDeployedAt: '2026-12-26T10:05:00Z',
  });

  const client = {
    async listReleaseTracks(opts) {
      listTrackCalls.push(opts);
      return {
        items: [
          makeTrack({
            id: 'trk-orders',
            prodSpaceId: 'sp-prod-orders',
            releaseTotal: 125,
            releasesHasMore: true,
            releases: [],
            activeProdRelease: latestRel,
            releaseSummary: { total: 125, activeProdRelease: latestRel },
          }),
          makeTrack({
            id: 'trk-billing',
            prodSpaceId: 'sp-prod-billing',
            releaseTotal: 125,
            releasesHasMore: true,
            releases: [],
          }),
        ],
      };
    },
    async listTrackReleases(trackId) {
      hydratedTrackIds.push(trackId);
      return { items: [latestRel, oldSnapRel] };
    },
  };

  const res = await lookup.loadProdSpaceTracks({ id: 'sp-prod-orders', teamId: 'team-1' }, client);
  assert.deepEqual(listTrackCalls, [{ teamId: 'team-1', releaseLimit: 0 }]);
  assert.deepEqual(hydratedTrackIds, ['trk-orders']);
  assert.equal(res.items.length, 1);

  const linkedRel = res.items
    .flatMap((tr) => tr.releases || [])
    .find((r) => r.prodPreSnapshotId === 'snap-old-002' && r.prodStatus === 'deployed');
  assert.equal(linkedRel?.id, 'rel-002');
  assert.equal(linkedRel?.version, 'v1.0.2');
});

test('SpacesView loadProdSpaceTracks enforces bounded concurrency and stops dispatching remaining tracks after abort', async () => {
  const tracks = Array.from({ length: 8 }, (_, i) =>
    makeTrack({ id: `trk-${i}`, prodSpaceId: 'sp-shared-prod', releaseTotal: 5, releasesHasMore: true })
  );

  // 1. Bounded concurrency check (max in-flight <= MAX_TRACK_HYDRATION_CONCURRENCY)
  let inFlight = 0;
  let maxInFlight = 0;
  const boundedClient = {
    async listReleaseTracks() {
      return { items: tracks };
    },
    async listTrackReleases(trackId) {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await new Promise((r) => setTimeout(r, 10));
      inFlight -= 1;
      return { items: [makeRelease({ id: `rel-${trackId}`, trackId })] };
    },
  };
  const res = await lookup.loadProdSpaceTracks({ id: 'sp-shared-prod', teamId: 'team-1' }, boundedClient);
  assert.equal(res.items.length, 8);
  assert.ok(maxInFlight <= lookup.MAX_TRACK_HYDRATION_CONCURRENCY, `maxInFlight=${maxInFlight} exceeded limit`);
  assert.ok(maxInFlight >= 2, `expected parallel hydration up to bound, got ${maxInFlight}`);

  // 2. Abort mid-batch stops dispatching remaining tracks
  const ac = new AbortController();
  const dispatched = [];
  const abortMidBatchClient = {
    async listReleaseTracks() {
      return { items: tracks };
    },
    async listTrackReleases(trackId) {
      dispatched.push(trackId);
      if (dispatched.length === 2) ac.abort();
      await new Promise((r) => setTimeout(r, 10));
      return { items: [makeRelease({ id: `rel-${trackId}`, trackId })] };
    },
  };
  const aborted = await lookup.loadProdSpaceTracks(
    { id: 'sp-shared-prod', teamId: 'team-1' },
    abortMidBatchClient,
    ac.signal,
    2
  );
  assert.deepEqual(aborted.items, []);
  assert.equal(dispatched.length, 2, 'must not dispatch further tracks after abort');
});

test('SpacesView loadProdSpaceTracks rejects truncated hasMore=true or incomplete history responses', async () => {
  const truncatedClient = {
    async listReleaseTracks() {
      return {
        items: [makeTrack({ id: 'trk-1', prodSpaceId: 'sp-prod', releaseTotal: 100, releasesHasMore: true })],
      };
    },
    async listTrackReleases() {
      return { items: [makeRelease({ id: 'rel-1' })], hasMore: true, total: 100 };
    },
  };
  await assert.rejects(
    () => lookup.loadProdSpaceTracks({ id: 'sp-prod', teamId: 'team-1' }, truncatedClient),
    /Truncated release history/
  );

  const shortTotalClient = {
    async listReleaseTracks() {
      return {
        items: [makeTrack({ id: 'trk-1', prodSpaceId: 'sp-prod', releaseTotal: 10, releasesHasMore: true })],
      };
    },
    async listTrackReleases() {
      return { items: [makeRelease({ id: 'rel-1' })], total: 10 };
    },
  };
  await assert.rejects(
    () => lookup.loadProdSpaceTracks({ id: 'sp-prod', teamId: 'team-1' }, shortTotalClient),
    /Incomplete release history/
  );

  const missingItemsClient = {
    async listReleaseTracks() {
      return {
        items: [makeTrack({ id: 'trk-1', prodSpaceId: 'sp-prod', releaseTotal: 10, releasesHasMore: true })],
      };
    },
    async listTrackReleases() {
      return {};
    },
  };
  await assert.rejects(
    () => lookup.loadProdSpaceTracks({ id: 'sp-prod', teamId: 'team-1' }, missingItemsClient),
    /Incomplete release history payload/
  );
});

test('prodSnapshotRestoreGuard blocks prod restore when tracksState is error/loading, but allows normal unlinked snapshots when ready or non-prod', () => {
  assert.deepEqual(lookup.prodSnapshotRestoreGuard(true, 'error'), { blocked: true, state: 'error' });
  assert.deepEqual(lookup.prodSnapshotRestoreGuard(true, 'loading'), { blocked: true, state: 'loading' });
  // Normal unlinked snapshots in a healthy prod space (tracksState === 'ready') must remain allowed
  assert.deepEqual(lookup.prodSnapshotRestoreGuard(true, 'ready'), { blocked: false, state: 'ready' });
  // Non-production spaces are never blocked by prod release linkage
  assert.deepEqual(lookup.prodSnapshotRestoreGuard(false, 'error'), { blocked: false, state: 'ready' });
  assert.deepEqual(lookup.prodSnapshotRestoreGuard(false, 'loading'), { blocked: false, state: 'ready' });
});

test('ApprovalsView modern release_prod approval with same-space multi-track resolves via fetchedRel.trackId with zero listTrackReleases calls', async () => {
  const listTrackCalls = [];
  let hydrateCalled = 0;

  const liveA = makeRelease({ id: 'rel-a-live', trackId: 'trk-a', version: 'v1.0.0', prodStatus: 'deployed' });
  const targetA = makeRelease({ id: 'rel-a-next', trackId: 'trk-a', version: 'v1.1.0', prodStatus: 'approval_pending', prodApprovalRequestId: 'req-a' });
  const liveB = makeRelease({ id: 'rel-b-live', trackId: 'trk-b', version: 'v9.0.0', prodStatus: 'deployed' });

  const client = {
    async listReleaseTracks(opts) {
      listTrackCalls.push(opts);
      return {
        items: [
          makeTrack({ id: 'trk-a', name: 'svc-a', prodSpaceId: 'sp-prod', releaseTotal: 125, releasesHasMore: true, activeProdRelease: liveA, releaseSummary: { total: 125, activeProdRelease: liveA } }),
          makeTrack({ id: 'trk-b', name: 'svc-b', prodSpaceId: 'sp-prod', releaseTotal: 125, releasesHasMore: true, activeProdRelease: liveB, releaseSummary: { total: 125, activeProdRelease: liveB } }),
        ],
      };
    },
    async listTrackReleases() {
      hydrateCalled += 1;
      return { items: [] };
    },
    async getRelease(id) {
      assert.equal(id, 'rel-a-next');
      return targetA;
    },
    async diffRelease() {
      return { stage: 'prod', targetSpaceName: 'prod', targetNamespace: 'prod', clusterName: 'host', diffs: [] };
    },
  };

  const preview = await lookup.resolveProdApprovalPreview(
    makeRequest({ id: 'req-a', releaseId: 'rel-a-next', teamId: 'team-1', spaceId: 'sp-prod' }),
    client,
    { fallbackClusterName: 'host', missingReleaseIdMsg: 'missing', defaultDiffErrorMsg: 'diff err' }
  );

  assert.equal(preview.stale, false);
  assert.deepEqual(listTrackCalls, [{ teamId: 'team-1', releaseLimit: 0 }]);
  assert.equal(hydrateCalled, 0);
  assert.equal(preview.trackState, 'ready');
  assert.equal(preview.track?.id, 'trk-a');
  assert.equal(preview.targetRelease?.id, 'rel-a-next');
  assert.equal(preview.liveVersion, 'v1.0.0');
});

test('ApprovalsView legacy approval without releaseId matches ONLY by exact prodApprovalRequestId across space candidates', async () => {
  const hydratedTrackIds = [];
  const legacyRel = makeRelease({
    id: 'rel-legacy-07',
    trackId: 'trk-b',
    version: 'v2.0.7',
    prodStatus: 'approval_pending',
    prodApprovalRequestId: 'req-legacy-07',
  });
  const newerPendingRel = makeRelease({
    id: 'rel-b-newer',
    trackId: 'trk-b',
    version: 'v2.1.0',
    prodStatus: 'approval_pending',
    prodApprovalRequestId: 'req-newer-99',
  });
  const liveB = makeRelease({ id: 'rel-b-live', trackId: 'trk-b', version: 'v2.0.0', prodStatus: 'deployed' });

  const client = {
    async listReleaseTracks() {
      return {
        items: [
          makeTrack({ id: 'trk-a', name: 'svc-a', prodSpaceId: 'sp-prod', releaseTotal: 20, releasesHasMore: true }),
          makeTrack({
            id: 'trk-b',
            name: 'svc-b',
            prodSpaceId: 'sp-prod',
            releaseTotal: 20,
            releasesHasMore: true,
            activeProdRelease: liveB,
            releaseSummary: { total: 20, activeProdRelease: liveB, pendingApprovalRelease: newerPendingRel },
          }),
          makeTrack({ id: 'trk-other', name: 'other', prodSpaceId: 'sp-other', releaseTotal: 100, releasesHasMore: true }),
        ],
      };
    },
    async listTrackReleases(trackId) {
      hydratedTrackIds.push(trackId);
      if (trackId === 'trk-b') return { items: [newerPendingRel, liveB, legacyRel] };
      return { items: [] };
    },
    async getRelease() {
      throw new Error('should not be called when releaseId is absent');
    },
    async diffRelease() {
      throw new Error('should not be called when releaseId is absent');
    },
  };

  const preview = await lookup.resolveProdApprovalPreview(
    makeRequest({ id: 'req-legacy-07', releaseId: undefined, trackName: undefined, spaceId: 'sp-prod' }),
    client,
    { fallbackClusterName: 'host', missingReleaseIdMsg: 'missing releaseId', defaultDiffErrorMsg: 'diff err' }
  );

  assert.equal(preview.stale, false);
  assert.deepEqual(hydratedTrackIds.sort(), ['trk-a', 'trk-b']);
  assert.equal(preview.trackState, 'ready');
  assert.equal(preview.track?.id, 'trk-b');
  assert.equal(preview.targetRelease?.id, 'rel-legacy-07');
  assert.equal(preview.liveVersion, 'v2.0.0');
});

test('ApprovalsView legacy approval without releaseId NEVER guesses by trackName, single-track cardinality, or unlinked pendingApprovalRelease', async () => {
  // Pending release has NO prodApprovalRequestId! Even with a single track in the space and matching trackName,
  // it must NOT be treated as the target of req-legacy-unlinked.
  const unlinkedPending = makeRelease({
    id: 'rel-unlinked-pending',
    trackId: 'trk-only',
    version: 'v3.0.0',
    prodStatus: 'approval_pending',
    prodApprovalRequestId: undefined,
  });
  const liveRel = makeRelease({ id: 'rel-live', trackId: 'trk-only', version: 'v2.0.0', prodStatus: 'deployed' });

  const client = {
    async listReleaseTracks() {
      return {
        items: [
          makeTrack({
            id: 'trk-only',
            name: 'orders-api',
            prodSpaceId: 'sp-prod',
            releaseTotal: 2,
            releasesHasMore: true,
            activeProdRelease: liveRel,
            releaseSummary: { total: 2, activeProdRelease: liveRel, pendingApprovalRelease: unlinkedPending },
          }),
        ],
      };
    },
    async listTrackReleases() {
      return { items: [unlinkedPending, liveRel] };
    },
    async getRelease() {
      throw new Error('should not be called');
    },
    async diffRelease() {
      throw new Error('should not be called');
    },
  };

  const preview = await lookup.resolveProdApprovalPreview(
    makeRequest({ id: 'req-legacy-unlinked', releaseId: undefined, trackName: 'orders-api', spaceId: 'sp-prod' }),
    client,
    { fallbackClusterName: 'host', missingReleaseIdMsg: 'missing', defaultDiffErrorMsg: 'diff err' }
  );

  assert.equal(preview.stale, false);
  assert.equal(preview.trackState, 'unknown');
  assert.equal(preview.track, undefined);
  assert.equal(preview.targetRelease, undefined);
});

test('ApprovalsView rejects truncated hasMore=true responses during legacy/fallback disambiguation (fail-closed)', async () => {
  const client = {
    async listReleaseTracks() {
      return {
        items: [
          makeTrack({ id: 'trk-1', prodSpaceId: 'sp-prod', releaseTotal: 50, releasesHasMore: true }),
        ],
      };
    },
    async listTrackReleases() {
      return {
        items: [makeRelease({ id: 'rel-1', prodApprovalRequestId: 'req-old' })],
        hasMore: true,
        total: 50,
      };
    },
    async getRelease() {
      throw new Error('should not be called');
    },
    async diffRelease() {
      throw new Error('should not be called');
    },
  };

  const preview = await lookup.resolveProdApprovalPreview(
    makeRequest({ id: 'req-old', releaseId: undefined, spaceId: 'sp-prod' }),
    client,
    { fallbackClusterName: 'host', missingReleaseIdMsg: 'missing', defaultDiffErrorMsg: 'diff err' }
  );

  assert.equal(preview.trackState, 'unknown');
  assert.equal(preview.track, undefined);
  assert.equal(preview.targetRelease, undefined);
});

test('ApprovalsView stops dispatching multi-track hydrations once stale and respects concurrency bound', async () => {
  const tracks = Array.from({ length: 6 }, (_, i) =>
    makeTrack({ id: `trk-${i}`, prodSpaceId: 'sp-prod', releaseTotal: 10, releasesHasMore: true })
  );
  let stale = false;
  const dispatched = [];

  const client = {
    async listReleaseTracks() {
      return { items: tracks };
    },
    async listTrackReleases(trackId) {
      dispatched.push(trackId);
      if (dispatched.length === 2) stale = true;
      await new Promise((r) => setTimeout(r, 10));
      return { items: [] };
    },
    async getRelease() {
      return null;
    },
    async diffRelease() {
      throw new Error('missing');
    },
  };

  const preview = await lookup.resolveProdApprovalPreview(
    makeRequest({ id: 'req-stale-multi', releaseId: undefined, spaceId: 'sp-prod' }),
    client,
    {
      fallbackClusterName: 'host',
      missingReleaseIdMsg: 'missing',
      defaultDiffErrorMsg: 'diff err',
      isStale: () => stale,
      concurrency: 2,
    }
  );
  assert.equal(preview.stale, true);
  assert.equal(dispatched.length, 2, 'must stop dispatching remaining tracks after stale');
});

test('SpacesView.tsx and ApprovalsView.tsx wire releaseTrackLookup and SpacesView guards prod snapshot restore with retry', () => {
  const spacesSrc = readFileSync(resolve(srcDir, 'components/SpacesView.tsx'), 'utf8');
  const approvalsSrc = readFileSync(resolve(srcDir, 'components/ApprovalsView.tsx'), 'utf8');
  assert.doesNotMatch(spacesSrc, /api\.listReleaseTracks\(\s*\)/);
  assert.doesNotMatch(approvalsSrc, /api\.listReleaseTracks\(\s*\)/);
  assert.match(spacesSrc, /loadProdSpaceTracks\(/);
  assert.match(spacesSrc, /prodSnapshotRestoreGuard\(/);
  assert.match(spacesSrc, /production && tracksState === 'error'/);
  assert.match(approvalsSrc, /resolveProdApprovalPreview\(/);
});
