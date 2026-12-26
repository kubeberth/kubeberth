// Isolated Playwright frontend performance benchmark for KubeBerth console.
// Serves compiled web/dist on an ephemeral 127.0.0.1:0 port with deterministic synthetic data
// at 1k (thousand-scale) and 10k (ten-thousand-scale). Never touches live servers or real data.
// Usage:
//   PLAYWRIGHT_MODULE_PATH=... PERF_LABEL=baseline PERF_OUT=/path/to/baseline.json node tests/perf-benchmark.mjs
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { homedir } from 'node:os';

const { chromium } = await import(
  pathToFileURL(
    process.env.PLAYWRIGHT_MODULE_PATH ||
      `${homedir()}/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs`
  ).href
);

const distDir = fileURLToPath(new URL('../dist', import.meta.url));
const outPath = process.env.PERF_OUT || '';
const label = process.env.PERF_LABEL || 'run';
const repeats = Math.max(1, Number(process.env.PERF_REPEATS || '3'));
const scalesFilter = (process.env.PERF_SCALES || '1k,10k')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.json': 'application/json; charset=utf-8',
};

function startDistServer() {
  return new Promise((resolve, reject) => {
    const server = createServer(async (req, res) => {
      try {
        const pathname = decodeURIComponent((req.url || '/').split('?')[0]);
        const rel = normalize(pathname).replace(/^(\.\.[/\\])+/, '').replace(/^[/\\]+/, '');
        let filePath = join(distDir, rel || 'index.html');
        let body;
        try {
          body = await readFile(filePath);
        } catch {
          filePath = join(distDir, 'index.html');
          body = await readFile(filePath);
        }
        res.writeHead(200, { 'Content-Type': MIME[extname(filePath)] || 'application/octet-stream' });
        res.end(body);
      } catch (err) {
        res.writeHead(500);
        res.end(String(err));
      }
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseURL: `http://127.0.0.1:${addr.port}` });
    });
  });
}

const SCALE_CONFIGS = {
  '1k': {
    name: '1k',
    teams: 120,
    members: 1200,
    spaces: 1200,
    tokens: 1200,
    tracks: 300,
    releasesPerTrack: 4, // 1,200 releases
    pendingRequests: 300,
    historyRequests: 900, // 1,200 total requests
    auditEvents: 1200,
  },
  '10k': {
    name: '10k',
    teams: 500,
    members: 5000,
    spaces: 3000,
    tokens: 3000,
    tracks: 1000,
    releasesPerTrack: 10, // 10,000 releases
    pendingRequests: 1000,
    historyRequests: 9000, // 10,000 total requests
    auditEvents: 10000,
  },
};

function buildDataset(cfg) {
  const baseTs = Date.parse('2026-12-25T14:00:00Z');
  const isoAt = (offsetMin) => new Date(baseTs - offsetMin * 60_000).toISOString();

  const clusters = [
    {
      id: 'cls-main',
      name: 'host-cluster',
      env: 'dev',
      status: 'connected',
      k8sVersion: 'v1.32.4+k3s1',
      arch: 'arm64',
      defaultStorageClass: 'local-path',
      poolConfig: { gatewayPlugin: 'envoy-gateway', baseDomain: 'demo.local' },
    },
  ];

  const teams = Array.from({ length: cfg.teams }, (_, i) => {
    const idx = i + 1;
    const id = `team-${String(idx).padStart(4, '0')}`;
    return {
      id,
      name: idx === cfg.teams ? `终末核算团队-${idx}` : `业务研发组-${String(idx).padStart(4, '0')}`,
      description: `Synthetic team ${idx} for isolated performance benchmark`,
      approverName: `Lead ${idx}`,
      approverContact: `@lead-${idx}`,
      quota: { cpuLimit: '32', memoryLimit: '64Gi', storageLimit: '400Gi', maxPods: 160, maxSpaces: 20 },
      createdAt: isoAt(idx * 10),
    };
  });

  const members = Array.from({ length: cfg.members }, (_, i) => {
    const idx = i + 1;
    const teamIdx = i % cfg.teams;
    const teamId = teams[teamIdx].id;
    const isLast = idx === cfg.members;
    return {
      id: `mem-${String(idx).padStart(5, '0')}`,
      username: isLast ? 'tail.member' : `dev.user.${String(idx).padStart(5, '0')}`,
      displayName: isLast ? `末位研发成员-${idx}` : `研发成员-${String(idx).padStart(5, '0')}`,
      email: `user${idx}@example.local`,
      role: i % 10 === 0 ? 'lead' : 'dev',
      teamId,
      memberships: [{ teamId, role: i % 10 === 0 ? 'lead' : 'dev' }],
      disabled: false,
      createdAt: isoAt(idx * 5),
    };
  });

  const envs = ['dev', 'test', 'prod'];
  const spaces = Array.from({ length: cfg.spaces }, (_, i) => {
    const idx = i + 1;
    const team = teams[i % cfg.teams];
    const owner = members[i % cfg.members];
    const env = envs[i % 3];
    const isLast = idx === cfg.spaces;
    return {
      id: `sp-${String(idx).padStart(5, '0')}`,
      name: isLast ? `末位项目空间-${idx}` : `核心服务-${String(idx).padStart(5, '0')}-${env}`,
      namespace: `${env}-svc-${String(idx).padStart(5, '0')}`,
      clusterId: 'cls-main',
      teamId: team.id,
      ownerMemberId: owner.id,
      ownerUsername: owner.username,
      environment: env,
      sleeping: i % 15 === 0,
      frozen: false,
      quota: { cpuLimit: '4', memoryLimit: '8Gi', storageLimit: '50Gi', maxPods: 30 },
      createdAt: isoAt(idx * 3),
      updatedAt: isoAt(idx),
    };
  });

  const tokens = Array.from({ length: cfg.tokens }, (_, i) => {
    const idx = i + 1;
    const sp = spaces[i % cfg.spaces];
    const mem = members[i % cfg.members];
    const isLast = idx === cfg.tokens;
    return {
      id: `tok-${String(idx).padStart(5, '0')}`,
      name: isLast ? `末位令牌-${idx}` : `ai-token-${String(idx).padStart(5, '0')}`,
      spaceId: sp.id,
      memberId: mem.id,
      username: mem.username,
      teamId: sp.teamId,
      revoked: i % 20 === 0,
      expiresAt: new Date(baseTs + 30 * 86400_000).toISOString(),
      createdAt: isoAt(idx * 4),
      permissions: { preset: 'developer', allowWrite: true, allowDelete: false, allowPortForward: true, allowExec: false, allowSecrets: false },
    };
  });

  const tracks = Array.from({ length: cfg.tracks }, (_, i) => {
    const idx = i + 1;
    const team = teams[i % cfg.teams];
    const devSp = spaces[(i * 3) % cfg.spaces];
    const testSp = spaces[(i * 3 + 1) % cfg.spaces];
    const prodSp = spaces[(i * 3 + 2) % cfg.spaces];
    const isLast = idx === cfg.tracks;
    const releases = Array.from({ length: cfg.releasesPerTrack }, (_, r) => {
      const rIdx = cfg.releasesPerTrack - r;
      return {
        id: `rel-${idx}-${rIdx}`,
        trackId: `trk-${String(idx).padStart(4, '0')}`,
        version: `v1.${rIdx}.0`,
        notes: `Release notes for track ${idx} version 1.${rIdx}.0`,
        createdBy: 'admin',
        createdAt: isoAt(r * 60 + idx),
        testStatus: r === 0 ? 'verified' : 'verified',
        testVerifiedBy: 'lead',
        prodStatus: r === 0 ? 'deployed' : 'superseded',
        prodDeployedAt: isoAt(r * 60 + idx),
        images: [`registry.local/svc-${idx}:v1.${rIdx}.0`],
      };
    });
    return {
      id: `trk-${String(idx).padStart(4, '0')}`,
      name: isLast ? `末位发布通道-${idx}` : `发布通道-${String(idx).padStart(4, '0')}`,
      description: `Track ${idx} synthetic pipeline`,
      teamId: team.id,
      devSpaceId: devSp.id,
      testSpaceId: testSp.id,
      prodSpaceId: prodSp.id,
      liveProdReleaseId: releases[0].id,
      releases,
      createdAt: isoAt(idx * 20),
    };
  });

  const makeReq = (idx, status, isLast) => {
    const sp = spaces[idx % cfg.spaces];
    return {
      id: `req-${String(idx).padStart(5, '0')}`,
      clusterId: 'cls-main',
      spaceId: sp.id,
      spaceName: sp.name,
      teamId: sp.teamId,
      kind: idx % 3 === 0 ? 'release_prod' : idx % 3 === 1 ? 'storage' : 'route',
      status,
      requester: members[idx % cfg.members].username,
      reason: isLast ? `末位审批单据-${idx}` : `Synthetic request ${idx} for service ${sp.name}`,
      createdAt: isoAt(idx * 2),
      updatedAt: isoAt(idx),
      decidedBy: status === 'pending' ? '' : 'admin',
      decidedAt: status === 'pending' ? '' : isoAt(idx),
      payload: { sizeGi: 10, host: `svc-${idx}.demo.local` },
    };
  };

  const pendingRequests = Array.from({ length: cfg.pendingRequests }, (_, i) =>
    makeReq(i + 1, 'pending', i + 1 === cfg.pendingRequests)
  );
  const historyRequests = Array.from({ length: cfg.historyRequests }, (_, i) =>
    makeReq(cfg.pendingRequests + i + 1, i % 5 === 0 ? 'rejected' : 'approved', i + 1 === cfg.historyRequests)
  );
  const allRequests = [...pendingRequests, ...historyRequests];

  const auditEvents = Array.from({ length: cfg.auditEvents }, (_, i) => {
    const idx = i + 1;
    const sp = spaces[i % cfg.spaces];
    const mem = members[i % cfg.members];
    const denied = i % 10 === 0;
    const failed = !denied && i % 15 === 0;
    const isLast = idx === cfg.auditEvents;
    return {
      id: `aud-${String(idx).padStart(5, '0')}`,
      clusterId: 'cls-main',
      spaceId: sp.id,
      spaceName: sp.name,
      namespace: sp.namespace,
      username: mem.username,
      source: i % 2 === 0 ? 'mcp' : 'console',
      verb: i % 3 === 0 ? 'create' : i % 3 === 1 ? 'update' : 'delete',
      resource: 'deployments',
      resourceName: isLast ? `tail-deploy-${idx}` : `app-${idx}`,
      decision: denied ? 'deny' : 'allow',
      statusCode: denied ? 403 : failed ? 500 : 200,
      reason: denied ? 'guardrail: prod write locked' : '',
      createdAt: isoAt(i % 1400), // within 24h
    };
  });

  const usageSummary = {
    hasLiveMetrics: true,
    total: {
      cpuRequestMilli: cfg.spaces * 200,
      cpuLimitMilli: cfg.spaces * 500,
      cpuActualMilli: cfg.spaces * 60,
      memRequestBytes: cfg.spaces * 128 * 1024 * 1024,
      memLimitBytes: cfg.spaces * 256 * 1024 * 1024,
      memActualBytes: cfg.spaces * 48 * 1024 * 1024,
      storageBytes: cfg.spaces * 2 * 1024 * 1024 * 1024,
      podCount: cfg.spaces * 2,
      runningPods: cfg.spaces * 2,
      workloadCount: cfg.spaces,
    },
    teams: teams.slice(0, 50).map((t) => ({
      teamId: t.id,
      teamName: t.name,
      spaceCount: Math.ceil(cfg.spaces / cfg.teams),
      memberCount: Math.ceil(cfg.members / cfg.teams),
      usage: { cpuRequestMilli: 1000, cpuLimitMilli: 2000, cpuActualMilli: 200, memRequestBytes: 536870912, memLimitBytes: 1073741824, memActualBytes: 268435456, storageBytes: 2147483648, podCount: 4, runningPods: 4, workloadCount: 2 },
      cpuQuotaMilli: 32000,
      memQuotaBytes: 64 * 1024 ** 3,
      storageQuotaBytes: 400 * 1024 ** 3,
      maxPods: 160,
    })),
    members: [],
    spaces: spaces.map((sp) => ({
      spaceId: sp.id,
      spaceName: sp.name,
      clusterId: sp.clusterId,
      clusterName: 'host-cluster',
      teamId: sp.teamId,
      teamName: sp.teamId,
      namespace: sp.namespace,
      usage: { cpuRequestMilli: 200, cpuLimitMilli: 500, cpuActualMilli: 60, memRequestBytes: 134217728, memLimitBytes: 268435456, memActualBytes: 50331648, storageBytes: 2147483648, podCount: 2, runningPods: 2, workloadCount: 1 },
    })),
  };

  const aiKitSummaries = Object.fromEntries(
    teams.map((t) => [t.id, { skillCount: 2, mcpCount: 1, includeBuiltinMcp: true }])
  );

  // Pre-serialize common static responses so mock serialization overhead doesn't distort browser timing
  const jsonCache = {
    me: JSON.stringify({
      user: { id: 'admin-1', username: 'admin', displayName: '平台管理员', role: 'admin', teamId: teams[0].id, managedTeamIds: teams.map((t) => t.id) },
      mode: 'full',
      version: '0.1.0-perf',
    }),
    clusters: JSON.stringify({ items: clusters }),
    teams: JSON.stringify({ items: teams }),
    members: JSON.stringify({ items: members }),
    spaces: JSON.stringify({ items: spaces }),
    tokens: JSON.stringify({ items: tokens }),
    tracks: JSON.stringify({ items: tracks }),
    pendingRequests: JSON.stringify({ items: pendingRequests }),
    allRequests: JSON.stringify({ items: allRequests }),
    usage: JSON.stringify(usageSummary),
    aiKitSummaries: JSON.stringify({ items: aiKitSummaries }),
    emptyItems: JSON.stringify({ items: [] }),
    governance: JSON.stringify({ sampledAt: new Date(baseTs).toISOString(), spaces: [], clusters: [], memberBasis: 'space_owner' }),
    sso: JSON.stringify({ enabled: false, provider: 'disabled' }),
  };

  return { cfg, teams, members, spaces, tokens, tracks, pendingRequests, allRequests, auditEvents, jsonCache };
}

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round(((s[m - 1] + s[m]) / 2) * 10) / 10;
}

async function runSingleIteration(browser, baseURL, dataset) {
  const { spaces, auditEvents, allRequests, pendingRequests, jsonCache } = dataset;
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));

  await page.addInitScript(() => {
    localStorage.setItem('kb_token', 'synthetic-perf-token');
    localStorage.setItem('kb_lang', 'zh');
    localStorage.setItem('kb_theme', 'light');
  });

  // Per-phase network telemetry
  let currentPhase = 'init';
  const netByPhase = {};
  const recordNet = (urlStr, bodyStr) => {
    const u = new URL(urlStr);
    const key = u.pathname + u.search;
    if (!netByPhase[currentPhase]) netByPhase[currentPhase] = [];
    netByPhase[currentPhase].push({ key, path: u.pathname, bytes: Buffer.byteLength(bodyStr, 'utf8') });
  };

  const respond = (route, bodyStr) => {
    recordNet(route.request().url(), bodyStr);
    return route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: bodyStr });
  };

  // Helper matching internal/server/pagination.go (parseListPage + paginateSlice + writeListResponse)
  const paginateList = (u, fullList, matchFn) => {
    const q = (u.searchParams.get('q') || '').trim().toLowerCase();
    const filtered = q && matchFn ? fullList.filter((it) => matchFn(it, q)) : fullList;
    const rawLimit = u.searchParams.get('limit') || u.searchParams.get('pageSize') || '';
    const rawOffset = u.searchParams.get('offset') || '';
    const rawPage = u.searchParams.get('page') || '';
    const active = Boolean(rawLimit || rawOffset || rawPage);
    if (!active) {
      return JSON.stringify({ items: filtered, total: filtered.length });
    }
    const limit = Math.min(500, Math.max(1, Number(rawLimit) || 50));
    const offset = rawOffset !== ''
      ? Math.max(0, Number(rawOffset) || 0)
      : Math.max(0, ((Number(rawPage) || 1) - 1) * limit);
    const items = filtered.slice(offset, offset + limit);
    return JSON.stringify({
      items,
      total: filtered.length,
      limit,
      offset,
      hasMore: offset + items.length < filtered.length,
    });
  };

  await page.route('**/api/v1/**', (route) => {
    const u = new URL(route.request().url());
    const p = u.pathname;
    if (p === '/api/v1/auth/me') return respond(route, jsonCache.me);
    if (p === '/api/v1/auth/status') return respond(route, JSON.stringify({ initialized: true, mode: 'full' }));
    if (p === '/api/v1/clusters') return respond(route, jsonCache.clusters);
    if (p === '/api/v1/teams') {
      if (!u.search) return respond(route, jsonCache.teams);
      return respond(route, paginateList(u, dataset.teams, (t, q) => (t.name + ' ' + t.description).toLowerCase().includes(q)));
    }
    if (p === '/api/v1/teams/ai-kit/summaries') return respond(route, jsonCache.aiKitSummaries);
    if (p === '/api/v1/members') {
      if (!u.search) return respond(route, jsonCache.members);
      const tid = u.searchParams.get('teamId') || '';
      const scoped = tid ? dataset.members.filter((m) => m.teamId === tid) : dataset.members;
      return respond(
        route,
        paginateList(u, scoped, (m, q) =>
          `${m.username} ${m.displayName} ${m.role} ${m.teamId}`.toLowerCase().includes(q)
        )
      );
    }
    if (p === '/api/v1/spaces') {
      const teamId = u.searchParams.get('teamId');
      const scoped = teamId ? spaces.filter((s) => s.teamId === teamId) : spaces;
      if (!u.searchParams.get('limit') && !u.searchParams.get('page') && !u.searchParams.get('q') && !teamId) {
        return respond(route, jsonCache.spaces);
      }
      return respond(route, paginateList(u, scoped, (s, q) => `${s.name} ${s.namespace}`.toLowerCase().includes(q)));
    }
    if (p === '/api/v1/tokens') return respond(route, jsonCache.tokens);
    if (p === '/api/v1/release-tracks') {
      const rawRL = u.searchParams.get('releaseLimit');
      const releaseLimit = rawRL !== null && rawRL !== '' && Number(rawRL) >= 0 ? Math.min(500, Number(rawRL)) : -1;
      if (releaseLimit < 0 && !u.search) return respond(route, jsonCache.tracks);
      const items = dataset.tracks.map((tr) => {
        const rels = tr.releases || [];
        const latestRelease = rels[0] || undefined;
        const activeProdRelease = rels.find((r) => r.prodStatus === 'deployed') || undefined;
        const pendingApprovalRelease = rels.find((r) => r.prodStatus === 'approval_pending') || undefined;
        const failedRelease = rels.find((r) => r.testStatus === 'failed' || r.prodStatus === 'failed') || undefined;
        const visibleRels = releaseLimit >= 0 ? rels.slice(0, releaseLimit) : rels;
        return {
          ...tr,
          releaseTotal: rels.length,
          releasesHasMore: releaseLimit >= 0 && rels.length > releaseLimit,
          latestRelease,
          activeProdRelease,
          releaseSummary: {
            total: rels.length,
            pendingApproval: rels.filter((r) => r.prodStatus === 'approval_pending').length,
            testPendingVerify: rels.filter((r) => r.testStatus === 'deployed').length,
            testVerified: rels.filter((r) => r.testStatus === 'verified').length,
            deployedProd: rels.filter((r) => r.prodStatus === 'deployed').length,
            failed: rels.filter((r) => r.testStatus === 'failed' || r.prodStatus === 'failed').length,
            hasPendingApproval: Boolean(pendingApprovalRelease),
            hasTestPendingVerify: rels.some((r) => r.testStatus === 'deployed'),
            hasFailed: Boolean(failedRelease),
            pendingApprovalRelease,
            failedRelease,
          },
          releases: visibleRels,
        };
      });
      return respond(route, paginateList(u, items, (tr, q) => `${tr.name} ${tr.description}`.toLowerCase().includes(q)));
    }
    if (/^\/api\/v1\/release-tracks\/[^/]+\/releases$/.test(p)) {
      const tid = decodeURIComponent(p.split('/')[4] || '');
      const tr = dataset.tracks.find((t) => t.id === tid);
      return respond(route, paginateList(u, tr?.releases || [], (r, q) => `${r.version} ${r.notes}`.toLowerCase().includes(q)));
    }
    if (p === '/api/v1/requests') {
      const view = u.searchParams.get('view') || '';
      const status = u.searchParams.get('status') || '';
      const spaceId = u.searchParams.get('spaceId') || '';
      if (view === 'pending') {
        const scope = u.searchParams.get('scope') || 'all';
        const typeFilter = u.searchParams.get('type') || '';
        const q = (u.searchParams.get('q') || '').trim().toLowerCase();
        let base = allRequests.filter((r) => r.status === 'pending' || r.status === 'executing');
        if (spaceId) base = base.filter((r) => r.spaceId === spaceId);
        if (typeFilter === 'release') base = base.filter((r) => r.type === 'release_prod' || r.kind === 'release_prod');
        else if (typeFilter === 'infra') base = base.filter((r) => ['storage', 'route', 'nodeport'].includes(r.type || r.kind));
        else if (typeFilter === 'ops') base = base.filter((r) => ['production_change', 'quota'].includes(r.type || r.kind));
        if (q) base = base.filter((r) => `${r.id} ${r.type || r.kind || ''} ${r.username || r.requester || ''} ${r.spaceName || ''} ${r.reason || ''}`.toLowerCase().includes(q));
        base.sort((a, b) => (a.status === 'executing' ? 0 : 1) - (b.status === 'executing' ? 0 : 1));
        const counts = {
          all: base.length,
          pending: base.filter((r) => r.status === 'pending').length,
          executing: base.filter((r) => r.status === 'executing').length,
          actionable: base.filter((r) => r.status === 'pending').length,
          mine: base.filter((r) => (r.username || r.requester) === 'admin').length,
        };
        const outList = scope === 'actionable'
          ? base.filter((r) => r.status === 'pending')
          : scope === 'mine'
            ? base.filter((r) => (r.username || r.requester) === 'admin')
            : base;
        const limit = Math.min(500, Math.max(1, Number(u.searchParams.get('limit') || u.searchParams.get('pageSize') || '50')));
        const offset = Math.max(0, ((Number(u.searchParams.get('page') || '1')) - 1) * limit);
        const items = outList.slice(offset, offset + limit);
        return respond(route, JSON.stringify({ items, total: outList.length, limit, offset, hasMore: offset + items.length < outList.length, counts }));
      }
      if (view === 'history') {
        const outcome = u.searchParams.get('outcome') || 'all';
        const typeFilter = u.searchParams.get('type') || '';
        const q = (u.searchParams.get('q') || '').trim().toLowerCase();
        let base = allRequests.filter((r) => r.status !== 'pending' && r.status !== 'executing');
        if (spaceId) base = base.filter((r) => r.spaceId === spaceId);
        if (typeFilter === 'release') base = base.filter((r) => r.kind === 'release_prod');
        else if (typeFilter === 'infra') base = base.filter((r) => ['storage', 'route', 'nodeport'].includes(r.kind));
        if (q) base = base.filter((r) => `${r.id} ${r.kind || ''} ${r.requester || ''} ${r.spaceName || ''} ${r.reason || ''}`.toLowerCase().includes(q));
        const counts = {
          all: base.length,
          approved: base.filter((r) => r.status === 'approved' && !r.autoApproved).length,
          auto: base.filter((r) => r.status === 'approved' && Boolean(r.autoApproved)).length,
          rejected: base.filter((r) => r.status === 'rejected').length,
          expired: base.filter((r) => r.status === 'expired').length,
          failed: base.filter((r) => r.status === 'failed').length,
        };
        const outList = outcome === 'approved'
          ? base.filter((r) => r.status === 'approved' && !r.autoApproved)
          : outcome === 'auto'
            ? base.filter((r) => r.status === 'approved' && Boolean(r.autoApproved))
            : outcome && outcome !== 'all'
              ? base.filter((r) => r.status === outcome)
              : base;
        const limit = Math.min(500, Math.max(1, Number(u.searchParams.get('limit') || u.searchParams.get('pageSize') || '50')));
        const offset = Math.max(0, ((Number(u.searchParams.get('page') || '1')) - 1) * limit);
        const items = outList.slice(offset, offset + limit);
        return respond(route, JSON.stringify({ items, total: outList.length, limit, offset, hasMore: offset + items.length < outList.length, counts }));
      }
      let list = status === 'pending'
        ? pendingRequests
        : status
          ? allRequests.filter((r) => r.status === status)
          : allRequests;
      if (spaceId) list = list.filter((r) => r.spaceId === spaceId);
      if (!u.searchParams.get('limit') && !u.searchParams.get('page') && !u.searchParams.get('q') && !spaceId) {
        if (status === 'pending') return respond(route, jsonCache.pendingRequests);
        if (!status) return respond(route, jsonCache.allRequests);
      }
      return respond(
        route,
        paginateList(u, list, (r, q) =>
          `${r.id} ${r.kind || ''} ${r.requester || ''} ${r.spaceName || ''} ${r.reason || ''}`.toLowerCase().includes(q)
        )
      );
    }
    if (p === '/api/v1/audit') {
      const onlyDenied = u.searchParams.get('onlyDenied') === 'true';
      const onlyFailed = u.searchParams.get('onlyFailed') === 'true';
      const username = u.searchParams.get('username') || '';
      const spaceId = u.searchParams.get('spaceId') || '';
      const limit = Number(u.searchParams.get('limit') || u.searchParams.get('pageSize') || '200');
      const rawOffset = u.searchParams.get('offset');
      const rawPage = u.searchParams.get('page');
      const includeTotal = u.searchParams.get('includeTotal') === 'true';
      const paginated = rawOffset !== null || rawPage !== null || includeTotal;
      const offset = rawOffset !== null
        ? Math.max(0, Number(rawOffset) || 0)
        : Math.max(0, ((Number(rawPage) || 1) - 1) * limit);
      let list = auditEvents;
      if (onlyDenied) list = list.filter((e) => e.decision === 'deny');
      if (onlyFailed) list = list.filter((e) => e.statusCode >= 400 && e.decision !== 'deny');
      if (username) list = list.filter((e) => e.username.includes(username));
      if (spaceId) list = list.filter((e) => e.spaceId === spaceId);
      const sliced = limit > 0 ? list.slice(offset, offset + limit) : list;
      const resp = { items: sliced };
      if (includeTotal) resp.total = list.length;
      if (paginated) {
        resp.limit = limit;
        resp.offset = offset;
        resp.hasMore = offset + sliced.length < list.length;
      }
      return respond(route, JSON.stringify(resp));
    }
    if (p === '/api/v1/usage') return respond(route, jsonCache.usage);
    if (p === '/api/v1/governance') return respond(route, jsonCache.governance);
    if (p === '/api/v1/sso/config') return respond(route, jsonCache.sso);
    if (p.endsWith('/production')) return respond(route, JSON.stringify({ items: [], services: [], checks: [] }));
    if (p.endsWith('/gateways')) return respond(route, JSON.stringify({ gatewayClasses: ['eg'], gateways: ['main'] }));
    return respond(route, jsonCache.emptyItems);
  });

  const waitPaint = () =>
    page.evaluate(
      () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    );

  const measureDom = () =>
    page.evaluate(() => ({
      domNodes: document.querySelectorAll('*').length,
      tableRows: document.querySelectorAll('main tbody tr').length,
      articles: document.querySelectorAll('main article').length,
      mainChildren: document.querySelectorAll('main section, main tbody tr, main [role="row"]').length,
    }));

  const summarizeNet = (phaseName) => {
    const list = netByPhase[phaseName] || [];
    const counts = new Map();
    let totalBytes = 0;
    for (const item of list) {
      counts.set(item.key, (counts.get(item.key) || 0) + 1);
      totalBytes += item.bytes;
    }
    const duplicates = [];
    let duplicateCount = 0;
    for (const [k, c] of counts.entries()) {
      if (c > 1) {
        duplicates.push(`${k} (x${c})`);
        duplicateCount += c - 1;
      }
    }
    return {
      requests: list.length,
      duplicateCount,
      duplicates,
      payloadKB: Math.round((totalBytes / 1024) * 10) / 10,
    };
  };

  const results = {};

  // 1. Overview (#/overview)
  currentPhase = 'overview';
  const t0 = performance.now();
  await page.goto(baseURL + '/#/overview', { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: '工作台', exact: true }).waitFor();
  await page.waitForTimeout(150);
  await waitPaint();
  const overviewMs = Math.round((performance.now() - t0) * 10) / 10;
  results.overview = {
    firstRenderMs: overviewMs,
    dom: await measureDom(),
    net: summarizeNet('overview'),
  };

  // 2. Teams (#/teams) + filter + members tab
  currentPhase = 'teams';
  const tTeams = performance.now();
  await page.evaluate(() => { window.location.hash = '#/teams'; });
  await page.getByRole('heading', { name: '团队与权限', exact: true }).waitFor();
  await page.locator('main tbody tr').first().waitFor();
  await waitPaint();
  const teamsSwitchMs = Math.round((performance.now() - tTeams) * 10) / 10;
  const teamsDom = await measureDom();

  const tTeamsFilter = performance.now();
  const teamSearchInput = page.locator('main input[type="search"]').first();
  await teamSearchInput.fill('终末核算团队');
  await waitPaint();
  const teamsFilterMs = Math.round((performance.now() - tTeamsFilter) * 10) / 10;
  const teamsFilteredRows = await page.locator('main tbody tr').count();
  await teamSearchInput.fill('');
  await waitPaint();

  // Switch to Members tab inside TeamsAccessView
  currentPhase = 'members';
  const tMem = performance.now();
  await page.locator('main .kb-section-tabs button').nth(1).click();
  await page.locator('main tbody tr').first().waitFor();
  await waitPaint();
  const membersSwitchMs = Math.round((performance.now() - tMem) * 10) / 10;
  const membersDom = await measureDom();

  results.teams = {
    switchMs: teamsSwitchMs,
    filterMs: teamsFilterMs,
    filteredRows: teamsFilteredRows,
    dom: teamsDom,
    net: summarizeNet('teams'),
  };
  results.members = {
    switchMs: membersSwitchMs,
    dom: membersDom,
    net: summarizeNet('members'),
  };

  // 3. Spaces (#/spaces) + filter
  currentPhase = 'spaces';
  const tSpaces = performance.now();
  await page.evaluate(() => { window.location.hash = '#/spaces'; });
  await page.getByRole('heading', { name: '项目空间', exact: true }).waitFor();
  await page.locator('main .kb-space-list').waitFor();
  await page.waitForTimeout(100);
  await waitPaint();
  const spacesSwitchMs = Math.round((performance.now() - tSpaces) * 10) / 10;
  const spacesDom = await measureDom();

  const tSpacesFilter = performance.now();
  const spaceSearch = page.locator('main input[placeholder*="搜索"], main input[type="search"]').first();
  if (await spaceSearch.count()) {
    await spaceSearch.fill('末位项目空间');
    await waitPaint();
  }
  const spacesFilterMs = Math.round((performance.now() - tSpacesFilter) * 10) / 10;
  results.spaces = {
    switchMs: spacesSwitchMs,
    filterMs: spacesFilterMs,
    dom: spacesDom,
    net: summarizeNet('spaces'),
  };

  // 4. Releases (#/releases) + filter
  currentPhase = 'releases';
  const tRel = performance.now();
  await page.evaluate(() => { window.location.hash = '#/releases'; });
  await page.getByRole('heading', { name: '版本发布', exact: true }).waitFor();
  await page.waitForTimeout(100);
  await waitPaint();
  const releasesSwitchMs = Math.round((performance.now() - tRel) * 10) / 10;
  const releasesDom = await measureDom();

  const tRelFilter = performance.now();
  const relSearch = page.locator('main input').first();
  if (await relSearch.count()) {
    await relSearch.fill('末位发布通道');
    await waitPaint();
  }
  const releasesFilterMs = Math.round((performance.now() - tRelFilter) * 10) / 10;
  results.releases = {
    switchMs: releasesSwitchMs,
    filterMs: releasesFilterMs,
    dom: releasesDom,
    net: summarizeNet('releases'),
  };

  // 5. Approvals (#/approvals) pending + history
  currentPhase = 'approvals';
  const tApp = performance.now();
  await page.evaluate(() => { window.location.hash = '#/approvals'; });
  await page.getByRole('heading', { name: '审批中心', exact: true }).waitFor();
  await page.waitForTimeout(100);
  await waitPaint();
  const approvalsSwitchMs = Math.round((performance.now() - tApp) * 10) / 10;
  const approvalsDom = await measureDom();

  // Switch to History tab
  currentPhase = 'approvalsHistory';
  const tAppHist = performance.now();
  const histBtn = page.locator('main .kb-section-tabs button').nth(1);
  if (await histBtn.count()) {
    await histBtn.click();
    await page.waitForTimeout(120);
    await waitPaint();
  }
  const approvalsHistMs = Math.round((performance.now() - tAppHist) * 10) / 10;
  const approvalsHistDom = await measureDom();

  results.approvals = {
    switchMs: approvalsSwitchMs,
    dom: approvalsDom,
    net: summarizeNet('approvals'),
  };
  results.approvalsHistory = {
    switchMs: approvalsHistMs,
    dom: approvalsHistDom,
    net: summarizeNet('approvalsHistory'),
  };

  // 6. Audit (#/audit) + denied filter
  currentPhase = 'audit';
  const tAud = performance.now();
  await page.evaluate(() => { window.location.hash = '#/audit'; });
  await page.getByRole('heading', { name: '操作审计', exact: true }).waitFor();
  await page.waitForTimeout(150);
  await waitPaint();
  const auditSwitchMs = Math.round((performance.now() - tAud) * 10) / 10;
  const auditDom = await measureDom();

  currentPhase = 'auditFilter';
  const tAudFilter = performance.now();
  const deniedBtn = page.getByRole('button', { name: /拦截/ }).first();
  if (await deniedBtn.count()) {
    await deniedBtn.click();
    await page.waitForTimeout(120);
    await waitPaint();
  }
  const auditFilterMs = Math.round((performance.now() - tAudFilter) * 10) / 10;
  results.audit = {
    switchMs: auditSwitchMs,
    filterMs: auditFilterMs,
    dom: auditDom,
    net: summarizeNet('audit'),
    filterNet: summarizeNet('auditFilter'),
  };

  await page.close();
  return { results, pageErrors };
}

function aggregateRuns(runs) {
  const keys = Object.keys(runs[0].results);
  const agg = {};
  for (const k of keys) {
    const first = runs[0].results[k];
    const entry = {};
    for (const metric of ['firstRenderMs', 'switchMs', 'filterMs']) {
      if (typeof first[metric] === 'number') {
        const vals = runs.map((r) => r.results[k][metric]);
        entry[metric] = { median: median(vals), max: Math.max(...vals), runs: vals };
      }
    }
    entry.dom = first.dom;
    entry.net = first.net;
    if (first.filterNet) entry.filterNet = first.filterNet;
    agg[k] = entry;
  }
  return agg;
}

const { server, baseURL } = await startDistServer();
const browser = await chromium.launch({ headless: true });

try {
  const report = {
    label,
    generatedAt: new Date().toISOString(),
    environment: 'Isolated local static dist + Playwright Chromium (0ms mock API latency; measures browser parse/React render/layout)',
    repeats,
    scales: {},
  };

  for (const scaleName of scalesFilter) {
    const cfg = SCALE_CONFIGS[scaleName];
    if (!cfg) throw new Error(`Unknown scale: ${scaleName}`);
    const dataset = buildDataset(cfg);
    const runs = [];
    const allErrors = [];
    for (let i = 0; i < repeats; i++) {
      const r = await runSingleIteration(browser, baseURL, dataset);
      runs.push(r);
      allErrors.push(...r.pageErrors);
    }
    report.scales[scaleName] = {
      config: cfg,
      pageErrors: allErrors,
      summary: aggregateRuns(runs),
    };
  }

  const outJson = JSON.stringify(report, null, 2);
  if (outPath) {
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, outJson, 'utf8');
  }

  // Print concise table to stdout
  for (const [scaleName, data] of Object.entries(report.scales)) {
    console.log(`\n=== SCALE ${scaleName} (${repeats} repeats, ${label}) ===`);
    for (const [view, m] of Object.entries(data.summary)) {
      const timeStr = [
        m.firstRenderMs ? `first=${m.firstRenderMs.median}ms(max ${m.firstRenderMs.max})` : '',
        m.switchMs ? `switch=${m.switchMs.median}ms(max ${m.switchMs.max})` : '',
        m.filterMs ? `filter=${m.filterMs.median}ms(max ${m.filterMs.max})` : '',
      ]
        .filter(Boolean)
        .join(' ');
      console.log(
        `  ${view.padEnd(17)} ${timeStr.padEnd(42)} DOM(nodes=${m.dom.domNodes}, tr=${m.dom.tableRows}) NET(req=${m.net.requests}, dup=${m.net.duplicateCount}, ${m.net.payloadKB}KB)`
      );
      if (m.net.duplicates.length) {
        console.log(`    duplicates: ${m.net.duplicates.join(', ')}`);
      }
    }
  }
} finally {
  await browser.close();
  server.close();
}
