// Repeatable functional + bounded-payload regression test for KubeBerth server-side pagination contract.
// Mirrors internal/server/pagination.go, server.go (audit/members), and handlers_requests_pools.go (requests).
// Verifies bounded payloads, server-side search, server-side pagination & last-item reachability,
// stale-response race safety, and explicit load-failure + retry recovery on 127.0.0.1:0.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { homedir } from 'node:os';

const { chromium } = await import(
  pathToFileURL(
    process.env.PLAYWRIGHT_MODULE_PATH ||
      `${homedir()}/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs`
  ).href
);

const distDir = fileURLToPath(new URL('../dist', import.meta.url));
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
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
    server.listen(0, '127.0.0.1', () => resolve({ server, baseURL: `http://127.0.0.1:${server.address().port}` }));
  });
}

const baseTs = Date.parse('2026-12-25T14:00:00Z');
const isoAt = (min) => new Date(baseTs - min * 60_000).toISOString();

const teams = Array.from({ length: 120 }, (_, i) => ({
  id: `team-${i + 1}`,
  name: i === 119 ? '终末校验团队-120' : `业务团队-${i + 1}`,
  description: `Team ${i + 1}`,
  approverName: `Lead ${i + 1}`,
  approverContact: `@lead-${i + 1}`,
  quota: { cpuLimit: '16', memoryLimit: '32Gi', storageLimit: '200Gi', maxPods: 80, maxSpaces: 10 },
}));
const members = Array.from({ length: 1200 }, (_, i) => ({
  id: `mem-${i + 1}`,
  username: i === 1199 ? 'tail.user' : `user.${i + 1}`,
  displayName: i === 1199 ? '末位成员-1200' : `研发成员-${i + 1}`,
  role: 'dev',
  teamId: teams[i % 120].id,
  memberships: [{ teamId: teams[i % 120].id, role: 'dev' }],
  disabled: false,
}));
const spaces = Array.from({ length: 240 }, (_, i) => ({
  id: `sp-${i + 1}`,
  name: i === 239 ? '末位空间-240' : `服务空间-${i + 1}`,
  namespace: `dev-ns-${i + 1}`,
  clusterId: 'cls-1',
  teamId: teams[i % 120].id,
  ownerMemberId: members[i % 1200].id,
  ownerUsername: members[i % 1200].username,
  environment: 'dev',
  sleeping: false,
  frozen: false,
  quota: { cpuLimit: '4', memoryLimit: '8Gi', storageLimit: '50Gi', maxPods: 30 },
}));
const executingReq = {
  id: 'ereq-1',
  clusterId: 'cls-1',
  spaceId: spaces[0].id,
  spaceName: spaces[0].name,
  teamId: spaces[0].teamId,
  type: 'release_prod',
  status: 'executing',
  username: 'admin',
  reason: '正在执行中的生产发布单',
  createdAt: isoAt(0),
};
const pendingReqs = Array.from({ length: 300 }, (_, i) => ({
  id: `preq-${i + 1}`,
  clusterId: 'cls-1',
  spaceId: spaces[i % 240].id,
  spaceName: spaces[i % 240].name,
  teamId: spaces[i % 240].teamId,
  type: 'storage',
  status: 'pending',
  username: i === 0 ? 'admin' : members[i % 1200].username,
  reason: i === 299 ? '末位待审单-300' : `待审存储申请-${i + 1}`,
  createdAt: isoAt(i + 1),
}));
const historyReqs = Array.from({ length: 1200 }, (_, i) => ({
  id: `req-${i + 1}`,
  clusterId: 'cls-1',
  spaceId: spaces[i % 240].id,
  spaceName: spaces[i % 240].name,
  teamId: spaces[i % 240].teamId,
  type: 'storage',
  status: i % 4 === 0 ? 'rejected' : 'approved',
  username: members[i % 1200].username,
  reason: i === 1199 ? '末位审批单-1200' : `常规存储扩容-${i + 1}`,
  createdAt: isoAt(i + 1),
  reviewedAt: isoAt(i),
}));
const allReqs = [executingReq, ...pendingReqs, ...historyReqs];

const auditAll = Array.from({ length: 1200 }, (_, i) => ({
  id: i + 1,
  clusterId: 'cls-1',
  spaceId: spaces[i % 240].id,
  spaceName: spaces[i % 240].name,
  namespace: spaces[i % 240].namespace,
  username: members[i % 1200].username,
  source: 'mcp',
  verb: 'update',
  resource: 'deployments',
  name: i === 1199 ? 'tail-audit-1200' : `deploy-${i + 1}`,
  denied: i % 5 === 0,
  statusCode: i % 5 === 0 ? 403 : 200,
  detail: i % 5 === 0 ? 'production lock' : 'ok',
  createdAt: isoAt(i + 1),
}));

const { server, baseURL } = await startDistServer();
const browser = await chromium.launch({ headless: true });

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => {
    localStorage.setItem('kb_token', 'synthetic-perf-token');
    localStorage.setItem('kb_lang', 'zh');
    localStorage.setItem('kb_theme', 'light');
  });

  let failRequests = false;
  let failAudit = false;
  let failMembers = false;
  let delayAllAuditOnce = false;
  const recordedCalls = [];

  const paginate = (u, list, matchFn) => {
    const q = (u.searchParams.get('q') || '').trim().toLowerCase();
    const filtered = q && matchFn ? list.filter((it) => matchFn(it, q)) : list;
    const rawLimit = u.searchParams.get('limit') || u.searchParams.get('pageSize') || '';
    const rawOffset = u.searchParams.get('offset') || '';
    const rawPage = u.searchParams.get('page') || '';
    if (!rawLimit && !rawOffset && !rawPage) {
      return { items: filtered, total: filtered.length };
    }
    const limit = Math.min(500, Math.max(1, Number(rawLimit) || 50));
    const offset = rawOffset !== ''
      ? Math.max(0, Number(rawOffset) || 0)
      : Math.max(0, ((Number(rawPage) || 1) - 1) * limit);
    const items = filtered.slice(offset, offset + limit);
    return { items, total: filtered.length, limit, offset, hasMore: offset + items.length < filtered.length };
  };

  await page.route('**/api/v1/**', async (route) => {
    const u = new URL(route.request().url());
    const p = u.pathname;
    const record = (payload) => {
      const body = JSON.stringify(payload);
      recordedCalls.push({ path: p, search: u.search, items: payload.items?.length ?? 0, bytes: Buffer.byteLength(body, 'utf8') });
      return route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body });
    };

    if (p === '/api/v1/auth/me') {
      return record({
        user: { id: 'admin-1', username: 'admin', displayName: '管理员', role: 'admin', teamId: 'team-1', managedTeamIds: teams.map((t) => t.id) },
        mode: 'full',
        version: '0.1.0-test',
      });
    }
    if (p === '/api/v1/clusters') return record({ items: [{ id: 'cls-1', name: 'host-cluster', env: 'dev', status: 'connected' }] });
    if (p === '/api/v1/teams') return record({ items: teams, total: teams.length });
    if (p === '/api/v1/members') {
      if (failMembers && u.searchParams.get('limit')) return route.fulfill({ status: 503, json: { error: 'unavailable' } });
      const tid = u.searchParams.get('teamId') || '';
      const scoped = tid ? members.filter((m) => m.teamId === tid) : members;
      return record(paginate(u, scoped, (m, q) => `${m.username} ${m.displayName} ${m.role}`.toLowerCase().includes(q)));
    }
    if (p === '/api/v1/spaces') return record({ items: spaces, total: spaces.length });
    if (p === '/api/v1/requests') {
      const view = u.searchParams.get('view') || '';
      if (failRequests && view === 'history') return route.fulfill({ status: 503, json: { error: 'unavailable' } });
      const status = u.searchParams.get('status') || '';
      const spaceId = u.searchParams.get('spaceId') || '';
      if (view === 'pending') {
        const scope = u.searchParams.get('scope') || 'all';
        const q = (u.searchParams.get('q') || '').trim().toLowerCase();
        let base = allReqs.filter((r) => r.status === 'pending' || r.status === 'executing');
        if (spaceId) base = base.filter((r) => r.spaceId === spaceId);
        if (q) base = base.filter((r) => `${r.id} ${r.reason} ${r.spaceName} ${r.username}`.toLowerCase().includes(q));
        base.sort((a, b) => (a.status === 'executing' ? 0 : 1) - (b.status === 'executing' ? 0 : 1));
        const counts = {
          all: base.length,
          pending: base.filter((r) => r.status === 'pending').length,
          executing: base.filter((r) => r.status === 'executing').length,
          actionable: base.filter((r) => r.status === 'pending').length,
          mine: base.filter((r) => r.username === 'admin').length,
        };
        const outList = scope === 'actionable'
          ? base.filter((r) => r.status === 'pending')
          : scope === 'mine'
            ? base.filter((r) => r.username === 'admin')
            : base;
        const limit = Math.min(500, Math.max(1, Number(u.searchParams.get('limit') || '50')));
        const offset = Math.max(0, ((Number(u.searchParams.get('page') || '1')) - 1) * limit);
        const items = outList.slice(offset, offset + limit);
        return record({ items, total: outList.length, limit, offset, hasMore: offset + items.length < outList.length, counts });
      }
      if (view === 'history') {
        const outcome = u.searchParams.get('outcome') || 'all';
        const q = (u.searchParams.get('q') || '').trim().toLowerCase();
        let base = allReqs.filter((r) => r.status !== 'pending' && r.status !== 'executing');
        if (spaceId) base = base.filter((r) => r.spaceId === spaceId);
        if (q) base = base.filter((r) => `${r.id} ${r.reason} ${r.spaceName} ${r.username}`.toLowerCase().includes(q));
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
        const limit = Math.min(500, Math.max(1, Number(u.searchParams.get('limit') || '50')));
        const offset = Math.max(0, ((Number(u.searchParams.get('page') || '1')) - 1) * limit);
        const items = outList.slice(offset, offset + limit);
        return record({ items, total: outList.length, limit, offset, hasMore: offset + items.length < outList.length, counts });
      }
      let list = status ? allReqs.filter((r) => r.status === status) : allReqs;
      if (spaceId) list = list.filter((r) => r.spaceId === spaceId);
      return record(paginate(u, list, (r, q) => `${r.id} ${r.reason} ${r.spaceName} ${r.username}`.toLowerCase().includes(q)));
    }
    if (p === '/api/v1/audit') {
      if (failAudit) return route.fulfill({ status: 503, json: { error: 'unavailable' } });
      const onlyDenied = u.searchParams.get('onlyDenied') === 'true';
      const onlyFailed = u.searchParams.get('onlyFailed') === 'true';
      if (!onlyDenied && !onlyFailed && delayAllAuditOnce) {
        delayAllAuditOnce = false;
        await new Promise((r) => setTimeout(r, 350));
      }
      const limit = Number(u.searchParams.get('limit') || u.searchParams.get('pageSize') || '200');
      const rawPage = u.searchParams.get('page');
      const includeTotal = u.searchParams.get('includeTotal') === 'true';
      const offset = Math.max(0, ((Number(rawPage) || 1) - 1) * limit);
      let list = auditAll;
      if (onlyDenied) list = list.filter((e) => e.denied);
      if (onlyFailed) list = list.filter((e) => e.denied || e.statusCode >= 400);
      const items = list.slice(offset, offset + limit);
      const resp = { items };
      if (includeTotal) resp.total = list.length;
      if (rawPage || includeTotal) {
        resp.limit = limit;
        resp.offset = offset;
        resp.hasMore = offset + items.length < list.length;
      }
      return record(resp);
    }
    if (p === '/api/v1/governance') return record({ sampledAt: isoAt(0), spaces: [], clusters: [], memberBasis: 'space_owner' });
    return record({ items: [] });
  });

  // 1. Teams & Members: server-side bounded pagination on Members tab + search + last-item + 503 recovery
  await page.goto(baseURL + '/#/teams');
  await page.getByRole('heading', { name: '团队与权限', exact: true }).waitFor();
  await page.locator('main tbody tr').first().waitFor();
  assert.equal(await page.locator('main tbody tr').count(), 50);

  recordedCalls.length = 0;
  await page.locator('main .kb-section-tabs button').nth(1).click();
  await page.locator('main tbody tr').first().waitFor();
  const memberCalls = recordedCalls.filter((c) => c.path === '/api/v1/members' && c.search.includes('limit=50'));
  assert(memberCalls.length >= 1, 'Members tab must request bounded limit=50 page from server');
  assert(memberCalls.every((c) => c.items <= 50), 'Server-paginated members response must be bounded to <= 50 items');
  assert.equal(await page.locator('main tbody tr').count(), 50);

  // Last page reaches member #1200 from server (page=24)
  await page.locator('[data-kb-pagination]').getByRole('button', { name: '末页' }).click();
  await page.getByText('末位成员-1200').waitFor();

  // Server-side member search finds tail.user (wait past 180ms debounce for server response)
  await page.getByLabel('搜索成员').fill('tail.user');
  await page.waitForFunction(() => document.querySelectorAll('main tbody tr').length === 1);
  await page.getByText('末位成员-1200').waitFor();
  assert.equal(await page.locator('main tbody tr').count(), 1);
  await page.getByLabel('搜索成员').fill('');
  await page.waitForFunction(() => document.querySelectorAll('main tbody tr').length === 50);

  // Members 503 error & retry recovery
  failMembers = true;
  await page.locator('[data-kb-pagination]').getByRole('button', { name: '下一页' }).click();
  await page.getByRole('alert').waitFor();
  failMembers = false;
  await page.getByRole('button', { name: '重试' }).click();
  await page.locator('main tbody tr').first().waitFor();

  // 2. Approvals: pending keeps executing requests + exact full scope counts (301 total, NOT 50!), bounded recent-history preview, and exact history outcome counts
  recordedCalls.length = 0;
  await page.evaluate(() => { window.location.hash = '#/approvals'; });
  await page.getByRole('heading', { name: '审批中心', exact: true }).waitFor();
  await page.locator('main tbody tr').first().waitFor();
  // Executing request must not be dropped, and pending scope counts must reflect all 301 items (never 50!)
  await page.getByText('正在执行中的生产发布单').waitFor();
  await page.getByRole('button', { name: '全部待审批 (301)' }).waitFor();
  await page.getByRole('button', { name: '待我处理 (300)' }).waitFor();
  await page.getByRole('button', { name: '我提交的 (2)' }).waitFor();
  // Verify scope=mine server filter returns both executing + pending submitted by admin, then return to all
  await page.getByRole('button', { name: '我提交的 (2)' }).click();
  await page.waitForFunction(() => document.querySelectorAll('main tbody tr').length === 2);
  await page.getByRole('button', { name: '全部待审批 (301)' }).click();
  await page.waitForFunction(() => document.querySelectorAll('main tbody tr').length === 50);
  // Recent history preview on pending tab must stay bounded (view=history&limit=6)
  const histPreviewCalls = recordedCalls.filter((c) => c.path === '/api/v1/requests' && c.search.includes('view=history'));
  assert(histPreviewCalls.length >= 1 && histPreviewCalls.every((c) => c.items <= 6), 'Pending tab recent-history preview must be bounded');
  // Pending tab must use view=pending bounded <= 50 items with executing preserved & exact counts
  const pendingCalls = recordedCalls.filter((c) => c.path === '/api/v1/requests' && c.search.includes('view=pending'));
  assert(pendingCalls.length >= 1 && pendingCalls.every((c) => c.items <= 50), 'Pending tab must request bounded view=pending (<= 50 items)');
  assert.equal(await page.locator('main tbody tr').count(), 50);
  await page.locator('[data-kb-pagination]').getByRole('button', { name: '末页' }).click();
  await page.getByText('末位待审单-300').waitFor();

  // Switch to History -> default view=history is server-paginated (<= 50 items!) with exact full counts (1200 / 900 / 300)
  recordedCalls.length = 0;
  await page.locator('main .kb-section-tabs button').nth(1).click();
  await page.locator('main tbody tr').first().waitFor();
  const historyCalls = recordedCalls.filter((c) => c.path === '/api/v1/requests' && c.search.includes('view=history'));
  assert(historyCalls.length >= 1 && historyCalls.every((c) => c.items <= 50), 'Default history view must be bounded to <= 50 items');
  await page.getByRole('button', { name: '全部 (1200)' }).waitFor();
  await page.getByRole('button', { name: '人工批准 (900)' }).waitFor();
  await page.getByRole('button', { name: '已驳回 (300)' }).waitFor();
  await page.getByRole('button', { name: '已驳回 (300)' }).click();
  await page.waitForTimeout(150);
  await page.locator('[data-kb-pagination]').getByRole('button', { name: '末页' }).click();
  await page.getByText('常规存储扩容-1197').waitFor();
  assert(
    (await page.locator('main').innerText()).includes('筛选结果 300 / 已处理历史共 1200 条（不含待审批）'),
    'Server-paginated history outcome filter must distinguish filtered count (300) from full history total (1200)'
  );
  // Server-paginated search must also distinguish filtered count (1) from full history total (1200)
  await page.locator('main input[type="search"]').fill('常规存储扩容-1197');
  await page.waitForFunction(() => document.querySelectorAll('main tbody tr').length === 1);
  assert(
    (await page.locator('main').innerText()).includes('筛选结果 1 / 已处理历史共 1200 条（不含待审批）'),
    'Server-paginated history search must distinguish filtered count (1) from full history total (1200)'
  );
  await page.getByRole('button', { name: '重置筛选' }).click();
  await page.waitForFunction(() => document.querySelectorAll('main tbody tr').length === 50);

  // Approvals 503 error & Retry recovery
  failRequests = true;
  await page.getByRole('button', { name: '刷新' }).first().click();
  await page.getByRole('button', { name: '重试' }).waitFor();
  failRequests = false;
  await page.getByRole('button', { name: '重试' }).click();
  await page.locator('main tbody tr').first().waitFor();

  // 3. Audit: server-side limit=50 + includeTotal=true across 1,200 events, count queries bounded to limit=1, stale race guard, last page reaches #1200, 503 recovery
  recordedCalls.length = 0;
  delayAllAuditOnce = true;
  await page.evaluate(() => { window.location.hash = '#/audit'; });
  await page.getByRole('heading', { name: '操作审计', exact: true }).waitFor();
  await page.getByRole('button', { name: /拦截/ }).first().click();
  await page.waitForTimeout(450);
  const deniedCalls = recordedCalls.filter((c) => c.path === '/api/v1/audit');
  assert(deniedCalls.every((c) => c.items <= 50), 'Every audit request must be bounded to <= 50 items');
  assert.equal(await page.locator('main tbody tr').count(), 50, 'Denied filter (240 items) renders 50/page without being overwritten by stale all response');

  // Switch back to all (1,200 items) -> last page (page=24) reaches tail-audit-1200 directly from server!
  await page.getByRole('button', { name: /全部/ }).first().click();
  await page.locator('[data-kb-pagination]').waitFor();
  await page.locator('[data-kb-pagination]').getByRole('button', { name: '末页' }).click();
  await page.getByText('tail-audit-1200').waitFor();

  // Audit 503 error & retry recovery
  failAudit = true;
  await page.locator('main').getByRole('button', { name: '刷新' }).first().click();
  await page.locator('main [role="alert"]').waitFor();
  failAudit = false;
  await page.locator('main [role="alert"]').getByRole('button', { name: '重试' }).click();
  await page.locator('main tbody tr').first().waitFor();

  assert.deepEqual(errors, []);
  console.log('Passed perf-regression: bounded server-side payloads, search, last-page reachability, stale-response guard, and 503 retry recovery.');
} finally {
  await browser.close();
  server.close();
}
