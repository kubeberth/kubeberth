import type {
  AppRelease,
  PaginatedResult,
  ReleaseDiffItem,
  ReleaseQuotaCheck,
  ReleaseTrack,
  ResourceRequest,
} from '../api';
import { summarizeTrackReleases } from './workbench';

export const MAX_TRACK_HYDRATION_CONCURRENCY = 3;

export interface ReleaseTrackLookupClient {
  listReleaseTracks: (opts?: {
    teamId?: string;
    releaseLimit?: number;
  }) => Promise<PaginatedResult<ReleaseTrack>>;
  listTrackReleases: (trackId: string) => Promise<PaginatedResult<AppRelease>>;
}

export interface ProdApprovalPreviewClient extends ReleaseTrackLookupClient {
  getRelease: (id: string) => Promise<AppRelease>;
  diffRelease: (
    id: string,
    stage: 'test' | 'prod'
  ) => Promise<{
    stage: string;
    targetSpaceName: string;
    targetNamespace: string;
    clusterName: string;
    diffs: ReleaseDiffItem[];
    quotaCheck?: ReleaseQuotaCheck;
  }>;
}

export interface ProdApprovalPreviewResult {
  stale: boolean;
  trackState?: 'ready' | 'unknown';
  track?: ReleaseTrack;
  targetRelease?: AppRelease;
  liveVersion?: string;
  failedVersion?: string;
  diffs?: ReleaseDiffItem[];
  quotaCheck?: ReleaseQuotaCheck;
  diffError?: string;
  targetSpaceName?: string;
  targetNamespace?: string;
  clusterName?: string;
}

export interface ProdSnapshotRestoreGuard {
  blocked: boolean;
  state: 'ready' | 'loading' | 'error';
}

/**
 * Guards production snapshot restore when release-history linkage is unknown or failed.
 * - Never blocks non-production spaces.
 * - Never blocks legitimate unlinked snapshots once production tracksState === 'ready'.
 * - Blocks restore while production release history is loading or failed so a release-linked
 *   snapshot is never restored without its releaseId.
 */
export function prodSnapshotRestoreGuard(
  production: boolean,
  tracksState: 'loading' | 'ready' | 'error'
): ProdSnapshotRestoreGuard {
  if (!production || tracksState === 'ready') {
    return { blocked: false, state: 'ready' };
  }
  return {
    blocked: true,
    state: tracksState === 'error' ? 'error' : 'loading',
  };
}

function collectKnownTrackReleases(track: ReleaseTrack): AppRelease[] {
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

function trackNeedsReleaseHydration(track: ReleaseTrack): boolean {
  const total = track.releaseTotal ?? track.releaseSummary?.total ?? 0;
  return Boolean(track.releasesHasMore || total > (track.releases?.length ?? 0));
}

function assertCompleteTrackReleases(
  trackId: string,
  res: PaginatedResult<AppRelease> | null | undefined
): AppRelease[] {
  if (!res || !Array.isArray(res.items)) {
    throw new Error(`Incomplete release history payload for track ${trackId}`);
  }
  if (res.hasMore === true) {
    throw new Error(`Truncated release history (hasMore=true) for track ${trackId}`);
  }
  if (typeof res.total === 'number' && res.items.length < res.total) {
    throw new Error(
      `Incomplete release history (${res.items.length}/${res.total}) for track ${trackId}`
    );
  }
  return res.items;
}

function assertCompleteTracksList(
  res: PaginatedResult<ReleaseTrack> | null | undefined
): ReleaseTrack[] {
  if (!res || !Array.isArray(res.items)) {
    throw new Error('Incomplete release tracks payload');
  }
  if (res.hasMore === true) {
    throw new Error('Truncated release tracks list (hasMore=true)');
  }
  if (typeof res.total === 'number' && res.items.length < res.total) {
    throw new Error(`Incomplete release tracks list (${res.items.length}/${res.total})`);
  }
  return res.items;
}

/**
 * Bounded-concurrency async mapper that stops dispatching new tasks immediately once
 * `shouldStop()` becomes true or any worker rejects.
 */
async function mapBounded<T, R>(
  items: T[],
  concurrency: number,
  shouldStop: () => boolean,
  worker: (item: T) => Promise<R>
): Promise<{ stopped: boolean; results: R[] }> {
  const results = new Array<R>(items.length);
  if (items.length === 0) return { stopped: false, results };

  const limit = Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;
  let firstError: unknown = null;
  let failed = false;

  const runWorker = async () => {
    while (!failed && !shouldStop()) {
      const idx = nextIndex++;
      if (idx >= items.length) return;
      try {
        results[idx] = await worker(items[idx]);
      } catch (err) {
        if (!failed) {
          failed = true;
          firstError = err;
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  if (failed) throw firstError;
  if (shouldStop()) return { stopped: true, results: [] };
  return { stopped: false, results };
}

function releaseMatchesApprovalRequest(
  rel: AppRelease | undefined,
  rq: Pick<ResourceRequest, 'id' | 'releaseId'>
): boolean {
  if (!rel) return false;
  if (rq.releaseId) return rel.id === rq.releaseId;
  return Boolean(rel.prodApprovalRequestId && rel.prodApprovalRequestId === rq.id);
}

/**
 * Loads release tracks bound to a production space without fetching global full release history.
 *
 * 1. Fetches lightweight track summaries scoped by teamId with releaseLimit=0.
 * 2. Filters strictly to tracks whose prodSpaceId matches the target space.
 * 3. Hydrates full release history ONLY for those matched tracks with bounded concurrency,
 *    stopping dispatch immediately on abort and rejecting truncated/incomplete responses.
 *
 * Fail-closed: if the scoped list or any bound track hydration fails or is truncated, the promise
 * rejects so callers never silently operate on truncated snapshot/release associations.
 */
export async function loadProdSpaceTracks(
  space: { id: string; teamId?: string },
  client: ReleaseTrackLookupClient,
  signal?: AbortSignal,
  concurrency = MAX_TRACK_HYDRATION_CONCURRENCY
): Promise<{ items: ReleaseTrack[] }> {
  const tracksRes = await client.listReleaseTracks({
    teamId: space.teamId || undefined,
    releaseLimit: 0,
  });
  if (signal?.aborted) return { items: [] };

  const allScoped = assertCompleteTracksList(tracksRes);
  const matched = allScoped.filter((tr) => tr.prodSpaceId === space.id);
  if (matched.length === 0) return { items: [] };

  const { stopped, results } = await mapBounded(
    matched,
    concurrency,
    () => Boolean(signal?.aborted),
    async (tr) => {
      if (!trackNeedsReleaseHydration(tr)) return tr;
      const relRes = await client.listTrackReleases(tr.id);
      if (signal?.aborted) return tr;
      const items = assertCompleteTrackReleases(tr.id, relRes);
      return {
        ...tr,
        releases: items,
        releasesHasMore: false,
      };
    }
  );
  if (stopped || signal?.aborted) return { items: [] };

  return { items: results };
}

/**
 * Resolves track, target release, live/failed versions, and diff preview for a release_prod
 * approval request without pulling global full release history.
 *
 * - Uses scoped summary fetch (`teamId` + `releaseLimit: 0`) alongside `diffRelease` and `getRelease`.
 * - For modern requests (`rq.releaseId`), resolves the exact track via `fetchedRel.trackId` with
 *   zero extra track-history calls.
 * - For legacy requests without `rq.releaseId` or when exact release linkage is not in summaries,
 *   hydrates ONLY candidate tracks bound to `rq.spaceId` (bounded concurrency, stopping on stale)
 *   and requires an EXACT match (`r.id === rq.releaseId` or `r.prodApprovalRequestId === rq.id`).
 * - Fail-closed: never guesses a track by trackName or single-track cardinality alone, never
 *   accepts truncated `hasMore=true` responses, never treats an unlinked `pendingApprovalRelease`
 *   (missing `prodApprovalRequestId`) as the target release, and ignores stale responses.
 */
export async function resolveProdApprovalPreview(
  rq: ResourceRequest & { trackId?: string },
  client: ProdApprovalPreviewClient,
  opts: {
    fallbackClusterName: string;
    missingReleaseIdMsg: string;
    defaultDiffErrorMsg: string;
    isStale?: () => boolean;
    concurrency?: number;
  }
): Promise<ProdApprovalPreviewResult> {
  const isStale = () => Boolean(opts.isStale?.());
  const concurrency = opts.concurrency ?? MAX_TRACK_HYDRATION_CONCURRENCY;

  const [tracksRes, diffRes, relRes] = await Promise.allSettled([
    client.listReleaseTracks({
      teamId: rq.teamId || undefined,
      releaseLimit: 0,
    }),
    rq.releaseId
      ? client.diffRelease(rq.releaseId, 'prod')
      : Promise.reject(new Error(opts.missingReleaseIdMsg)),
    rq.releaseId ? client.getRelease(rq.releaseId) : Promise.resolve(null),
  ]);
  if (isStale()) return { stale: true };

  const fetchedRel = relRes.status === 'fulfilled' && relRes.value ? relRes.value : undefined;

  let matchedTrack: ReleaseTrack | undefined;
  let targetRelease: AppRelease | undefined = fetchedRel;

  if (tracksRes.status === 'fulfilled') {
    let list: ReleaseTrack[] | null = null;
    try {
      list = assertCompleteTracksList(tracksRes.value);
    } catch {
      list = null;
    }

    if (list) {
      const reqTrackId = rq.trackId;

      // 1. Exact trackId from fetched release or explicit request trackId
      if (fetchedRel?.trackId) {
        matchedTrack = list.find((tr) => tr.id === fetchedRel.trackId);
      }
      if (!matchedTrack && reqTrackId) {
        matchedTrack = list.find((tr) => tr.id === reqTrackId);
      }

      // 2. Exact match in lightweight summary releases (requires exact releaseId or exact prodApprovalRequestId)
      if (!matchedTrack) {
        const exactSummaryTracks = list.filter((tr) =>
          collectKnownTrackReleases(tr).some((rel) => releaseMatchesApprovalRequest(rel, rq))
        );
        if (exactSummaryTracks.length === 1) {
          matchedTrack = exactSummaryTracks[0];
          if (!targetRelease) {
            targetRelease = collectKnownTrackReleases(matchedTrack).find((rel) =>
              releaseMatchesApprovalRequest(rel, rq)
            );
          }
        }
      }

      // 3. If matchedTrack is known via explicit trackId but targetRelease is still missing
      //    (e.g. legacy approval with trackId or failed getRelease), hydrate ONLY matchedTrack
      //    and require an exact release match.
      if (matchedTrack && !targetRelease) {
        const knownMatch = collectKnownTrackReleases(matchedTrack).find((r) =>
          releaseMatchesApprovalRequest(r, rq)
        );
        if (knownMatch) {
          targetRelease = knownMatch;
        } else if (trackNeedsReleaseHydration(matchedTrack)) {
          try {
            const relsRes = await client.listTrackReleases(matchedTrack.id);
            if (isStale()) return { stale: true };
            const items = assertCompleteTrackReleases(matchedTrack.id, relsRes);
            matchedTrack = { ...matchedTrack, releases: items, releasesHasMore: false };
            targetRelease = collectKnownTrackReleases(matchedTrack).find((r) =>
              releaseMatchesApprovalRequest(r, rq)
            );
          } catch {
            if (isStale()) return { stale: true };
            targetRelease = undefined;
          }
        }
      }

      // 4. No explicit trackId and no exact summary hit (e.g. legacy approval without releaseId,
      //    or modern non-latest approval where getRelease failed): hydrate ONLY tracks bound to
      //    rq.spaceId with bounded concurrency and require an EXACT match.
      //    Never guess by trackName or single-track cardinality alone.
      if (!matchedTrack) {
        const spaceCandidates = list.filter((tr) => tr.prodSpaceId === rq.spaceId);
        if (spaceCandidates.length > 0) {
          try {
            const { stopped, results: hydratedCandidates } = await mapBounded(
              spaceCandidates,
              concurrency,
              isStale,
              async (tr) => {
                if (!trackNeedsReleaseHydration(tr)) return tr;
                const relsRes = await client.listTrackReleases(tr.id);
                if (isStale()) return tr;
                const items = assertCompleteTrackReleases(tr.id, relsRes);
                return { ...tr, releases: items, releasesHasMore: false };
              }
            );
            if (stopped || isStale()) return { stale: true };

            const exactHits: Array<{ track: ReleaseTrack; release: AppRelease }> = [];
            for (const tr of hydratedCandidates) {
              const hit = collectKnownTrackReleases(tr).find((r) =>
                releaseMatchesApprovalRequest(r, rq)
              );
              if (hit) exactHits.push({ track: tr, release: hit });
            }
            if (exactHits.length === 1) {
              matchedTrack = exactHits[0].track;
              targetRelease = exactHits[0].release;
            }
          } catch {
            if (isStale()) return { stale: true };
            matchedTrack = undefined;
            targetRelease = fetchedRel;
          }
        }
      }
    }
  }

  let trackState: 'ready' | 'unknown' = 'unknown';
  let liveVersion: string | undefined;
  let failedVersion: string | undefined;

  if (matchedTrack) {
    trackState = 'ready';
    const summary = summarizeTrackReleases(matchedTrack);
    liveVersion = summary.liveProdRelease?.version;
    if (
      summary.latestProdAttempt?.prodStatus === 'failed' &&
      summary.latestProdAttempt.id !== summary.liveProdRelease?.id
    ) {
      failedVersion = summary.latestProdAttempt.version;
    }
  }

  const diffOk = diffRes.status === 'fulfilled';
  return {
    stale: false,
    trackState,
    track: matchedTrack,
    targetRelease,
    liveVersion,
    failedVersion,
    diffs: diffOk ? diffRes.value.diffs || [] : [],
    quotaCheck: diffOk ? diffRes.value.quotaCheck : undefined,
    diffError: diffOk
      ? ''
      : diffRes.reason?.message || opts.defaultDiffErrorMsg,
    targetSpaceName:
      (diffOk && diffRes.value.targetSpaceName) || rq.spaceName || matchedTrack?.prodSpaceName || '',
    targetNamespace:
      (diffOk && diffRes.value.targetNamespace) || rq.namespace || matchedTrack?.prodNamespace || '',
    clusterName: (diffOk && diffRes.value.clusterName) || opts.fallbackClusterName,
  };
}
