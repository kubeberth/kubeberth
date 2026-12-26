// Self-contained isolated Playwright regression test for console and member portal views.
// Serves compiled web/dist on an ephemeral 127.0.0.1:0 port (never touches live servers or backends)
// and verifies Login, Invite-Code Join, Member Portal, Admin & Team Lead Workbenches, Releases, Spaces,
// Team Skill & MCP drill-down, and Audit across desktop (1440x900) & mobile (390x844), light & dark, ZH & EN.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const { chromium } = await (process.env.PLAYWRIGHT_MODULE_PATH
  ? import(pathToFileURL(process.env.PLAYWRIGHT_MODULE_PATH).href)
  : import('playwright'));

const distDir = fileURLToPath(new URL('../dist', import.meta.url));
const evidenceDir = process.env.KB_EVIDENCE_DIR || '';
if (evidenceDir) {
  await mkdir(evidenceDir, { recursive: true });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
};

const server = createServer(async (req, res) => {
  try {
    const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
    const rel = normalize(urlPath).replace(/^(\.\.(\/|\\|$))+/, '');
    let filePath = join(distDir, rel === '/' ? 'index.html' : rel);
    let data;
    try {
      data = await readFile(filePath);
    } catch {
      if (!extname(rel)) {
        filePath = join(distDir, 'index.html');
        data = await readFile(filePath);
      } else {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
    }
    res.writeHead(200, { 'Content-Type': MIME[extname(filePath).toLowerCase()] || 'application/octet-stream' });
    res.end(data);
  } catch (err) {
    res.writeHead(500);
    res.end(String(err));
  }
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
const baseURL = `http://127.0.0.1:${address.port}`;

function buildFixture() {
  const nowIso = '2026-12-25T08:30:00Z';
  const clusters = [
    {
      id: 'cls-local',
      name: 'host-cluster',
      env: 'dev',
      status: 'connected',
      k8sVersion: 'v1.31.2',
      poolConfig: { gatewayPlugin: 'envoy-gateway' },
    },
  ];
  const teams = [
    {
      id: 'order-team',
      name: '订单业务组',
      description: '订单查询与履约核心服务',
      approverName: '王负责人',
      approverContact: '@wang.lead',
      quota: { cpuLimit: '16', memoryLimit: '32Gi', storageLimit: '200Gi', maxPods: 80, maxSpaces: 6 },
    },
    {
      id: 'pay-team',
      name: '支付结算组',
      description: '支付清结算服务',
      approverName: '平台管理员',
      approverContact: '@admin',
      quota: { cpuLimit: '12', memoryLimit: '24Gi', storageLimit: '100Gi', maxPods: 60, maxSpaces: 4 },
    },
  ];
  const spaces = [
    {
      id: 'sp-order-dev',
      name: '订单中心-开发',
      namespace: 'dev-order',
      clusterId: 'cls-local',
      clusterName: 'host-cluster',
      clusterEnv: 'dev',
      environment: 'dev',
      teamId: 'order-team',
      teamName: '订单业务组',
      ownerUsername: 'alice',
      strictGuardrails: true,
      quota: { cpuLimit: '4', memoryLimit: '8Gi', storageLimit: '40Gi', maxPods: 20 },
      createdAt: '2026-12-20T02:00:00Z',
    },
    {
      id: 'sp-order-test',
      name: '订单中心-测试',
      namespace: 'test-order',
      clusterId: 'cls-local',
      clusterName: 'host-cluster',
      clusterEnv: 'dev',
      environment: 'test',
      teamId: 'order-team',
      teamName: '订单业务组',
      ownerUsername: 'wang.lead',
      strictGuardrails: true,
      quota: { cpuLimit: '4', memoryLimit: '8Gi', storageLimit: '40Gi', maxPods: 20 },
      createdAt: '2026-12-20T03:00:00Z',
    },
    {
      id: 'sp-order-prod',
      name: '订单中心-生产',
      namespace: 'prod-order',
      clusterId: 'cls-local',
      clusterName: 'host-cluster',
      clusterEnv: 'prod',
      environment: 'prod',
      production: true,
      frozen: true,
      teamId: 'order-team',
      teamName: '订单业务组',
      ownerUsername: 'wang.lead',
      strictGuardrails: true,
      quota: { cpuLimit: '6', memoryLimit: '12Gi', storageLimit: '80Gi', maxPods: 30 },
      createdAt: '2026-12-20T04:00:00Z',
    },
    {
      id: 'sp-pay-prod',
      name: '支付网关-生产',
      namespace: 'prod-pay',
      clusterId: 'cls-local',
      clusterName: 'host-cluster',
      clusterEnv: 'prod',
      environment: 'prod',
      production: true,
      frozen: true,
      teamId: 'pay-team',
      teamName: '支付结算组',
      ownerUsername: 'admin',
      strictGuardrails: true,
      quota: { cpuLimit: '4', memoryLimit: '8Gi', storageLimit: '40Gi', maxPods: 20 },
      createdAt: '2026-12-21T04:00:00Z',
    },
  ];
  const tracks = [
    {
      id: 'trk-order',
      name: '订单中心',
      description: '标准三阶段发布通道',
      teamId: 'order-team',
      teamName: '订单业务组',
      devSpaceId: 'sp-order-dev',
      devSpaceName: '订单中心-开发',
      devNamespace: 'dev-order',
      devEnv: 'dev',
      testSpaceId: 'sp-order-test',
      testSpaceName: '订单中心-测试',
      testNamespace: 'test-order',
      testEnv: 'test',
      prodSpaceId: 'sp-order-prod',
      prodSpaceName: '订单中心-生产',
      prodNamespace: 'prod-order',
      prodEnv: 'prod',
      requireTestPass: true,
      autoFreezeProd: true,
      updatedAt: nowIso,
      releases: [
        {
          id: 'rel-102',
          trackId: 'trk-order',
          version: 'v1.0.2',
          notes: '新增防重复下单幂等校验',
          createdBy: 'alice',
          resources: ['Deployment/order-api', 'Service/order-api'],
          images: ['registry.local/order-api:1.0.2'],
          testStatus: 'deployed',
          prodStatus: 'pending',
          createdAt: '2026-12-25T07:30:00Z',
          updatedAt: '2026-12-25T07:40:00Z',
        },
        {
          id: 'rel-101',
          trackId: 'trk-order',
          version: 'v1.0.1',
          notes: '修复分页索引性能并申请生产上线',
          createdBy: 'wang.lead',
          resources: ['Deployment/order-api', 'Service/order-api'],
          images: ['registry.local/order-api:1.0.1'],
          testStatus: 'verified',
          testVerifiedAt: '2026-12-25T05:20:00Z',
          prodStatus: 'approval_pending',
          createdAt: '2026-12-25T05:00:00Z',
          updatedAt: '2026-12-25T06:00:00Z',
        },
        {
          id: 'rel-100',
          trackId: 'trk-order',
          version: 'v1.0.0',
          notes: '首个稳定生产版本',
          createdBy: 'wang.lead',
          resources: ['Deployment/order-api', 'Service/order-api'],
          images: ['registry.local/order-api:1.0.0'],
          testStatus: 'verified',
          testVerifiedAt: '2026-12-23T04:00:00Z',
          prodStatus: 'deployed',
          prodPreSnapshotState: 'first_deploy',
          prodDeployedAt: '2026-12-23T06:00:00Z',
          createdAt: '2026-12-23T03:00:00Z',
          updatedAt: '2026-12-23T06:00:00Z',
        },
      ],
    },
    {
      id: 'trk-pay',
      name: '支付网关',
      description: '首次上线待审批通道',
      teamId: 'pay-team',
      teamName: '支付结算组',
      devSpaceId: 'sp-order-dev',
      devSpaceName: '订单中心-开发',
      devNamespace: 'dev-order',
      devEnv: 'dev',
      prodSpaceId: 'sp-pay-prod',
      prodSpaceName: '支付网关-生产',
      prodNamespace: 'prod-pay',
      prodEnv: 'prod',
      requireTestPass: false,
      autoFreezeProd: true,
      updatedAt: '2026-12-25T06:30:00Z',
      releases: [
        {
          id: 'rel-pay-010',
          trackId: 'trk-pay',
          version: 'v0.1.0',
          notes: '支付网关首次生产发布申请',
          createdBy: 'admin',
          resources: ['Deployment/pay-gw'],
          images: ['registry.local/pay-gw:0.1.0'],
          testStatus: 'pending',
          prodStatus: 'approval_pending',
          createdAt: '2026-12-25T06:10:00Z',
          updatedAt: '2026-12-25T06:30:00Z',
        },
      ],
    },
  ];
  const pendingRequests = [
    {
      id: 'req-101',
      type: 'release_prod',
      status: 'pending',
      clusterId: 'cls-local',
      spaceId: 'sp-order-prod',
      spaceName: '订单中心-生产',
      namespace: 'prod-order',
      trackId: 'trk-order',
      trackName: '订单中心',
      releaseId: 'rel-101',
      releaseVersion: 'v1.0.1',
      username: 'wang.lead',
      reason: '申请上线 v1.0.1',
      createdAt: '2026-12-25T06:00:00Z',
    },
  ];
  const audit24hEvents = [
    {
      id: 901,
      clusterId: 'cls-local',
      spaceId: 'sp-order-prod',
      namespace: 'prod-order',
      username: 'alice',
      source: 'proxy',
      verb: 'patch',
      resource: 'deployments',
      name: 'order-api',
      statusCode: 403,
      denied: true,
      detail: 'production lock: direct write blocked',
      createdAt: '2026-12-25T07:55:00Z',
    },
    {
      id: 902,
      clusterId: 'cls-local',
      spaceId: 'sp-order-dev',
      namespace: 'dev-order',
      username: 'alice',
      source: 'mcp',
      verb: 'create',
      resource: 'persistentvolumeclaims',
      name: 'order-cache-pvc',
      statusCode: 403,
      denied: true,
      detail: 'managed storage request required before creating PVC',
      createdAt: '2026-12-25T07:10:00Z',
    },
    {
      id: 903,
      clusterId: 'cls-local',
      spaceId: 'sp-order-dev',
      namespace: 'dev-order',
      username: 'alice',
      source: 'proxy',
      verb: 'update',
      resource: 'deployments',
      name: 'order-api',
      statusCode: 200,
      denied: false,
      detail: '1/1 · updated deployment',
      createdAt: '2026-12-25T06:45:00Z',
    },
  ];
  // Historical denied event older than 24h — must NOT appear when hours=24!
  const olderAuditEvents = [
    {
      id: 700,
      clusterId: 'cls-local',
      spaceId: 'sp-order-prod',
      namespace: 'prod-order',
      username: 'alice',
      source: 'proxy',
      verb: 'delete',
      resource: 'deployments',
      name: 'legacy-worker',
      statusCode: 403,
      denied: true,
      detail: 'production lock: direct write blocked',
      createdAt: '2026-12-20T01:00:00Z',
    },
  ];
  const usage = {
    hasLiveMetrics: true,
    total: {
      cpuRequestMilli: 2400,
      cpuLimitMilli: 6000,
      cpuActualMilli: 860,
      memRequestBytes: 3 * 1024 ** 3,
      memLimitBytes: 8 * 1024 ** 3,
      memActualBytes: 1.5 * 1024 ** 3,
      storageBytes: 20 * 1024 ** 3,
      runningPods: 6,
      podCount: 6,
      workloadCount: 4,
    },
    teams: [
      {
        teamId: 'order-team',
        usage: {
          cpuRequestMilli: 1800,
          cpuLimitMilli: 4000,
          cpuActualMilli: 640,
          memRequestBytes: 2 * 1024 ** 3,
          memLimitBytes: 6 * 1024 ** 3,
          memActualBytes: 1024 ** 3,
          storageBytes: 10 * 1024 ** 3,
          runningPods: 5,
          podCount: 5,
          workloadCount: 3,
        },
      },
      {
        teamId: 'pay-team',
        usage: {
          cpuRequestMilli: 600,
          cpuLimitMilli: 2000,
          cpuActualMilli: 220,
          memRequestBytes: 1024 ** 3,
          memLimitBytes: 2 * 1024 ** 3,
          memActualBytes: 512 * 1024 ** 2,
          storageBytes: 10 * 1024 ** 3,
          runningPods: 1,
          podCount: 1,
          workloadCount: 1,
        },
      },
    ],
    spaces: [
      {
        spaceId: 'sp-order-dev',
        clusterId: 'cls-local',
        usage: {
          cpuRequestMilli: 600,
          cpuLimitMilli: 1500,
          cpuActualMilli: 210,
          memRequestBytes: 512 * 1024 ** 2,
          memLimitBytes: 2 * 1024 ** 3,
          memActualBytes: 380 * 1024 ** 2,
          storageBytes: 0,
          runningPods: 2,
          podCount: 2,
          workloadCount: 1,
        },
      },
      {
        spaceId: 'sp-order-test',
        clusterId: 'cls-local',
        usage: {
          cpuRequestMilli: 600,
          cpuLimitMilli: 1500,
          cpuActualMilli: 190,
          memRequestBytes: 512 * 1024 ** 2,
          memLimitBytes: 2 * 1024 ** 3,
          memActualBytes: 320 * 1024 ** 2,
          storageBytes: 0,
          runningPods: 1,
          podCount: 1,
          workloadCount: 1,
        },
      },
      {
        spaceId: 'sp-order-prod',
        clusterId: 'cls-local',
        usage: {
          cpuRequestMilli: 600,
          cpuLimitMilli: 2000,
          cpuActualMilli: 240,
          memRequestBytes: 1024 ** 3,
          memLimitBytes: 2 * 1024 ** 3,
          memActualBytes: 420 * 1024 ** 2,
          storageBytes: 10 * 1024 ** 3,
          runningPods: 2,
          podCount: 2,
          workloadCount: 1,
        },
      },
      {
        spaceId: 'sp-pay-prod',
        clusterId: 'cls-local',
        usage: {
          cpuRequestMilli: 600,
          cpuLimitMilli: 2000,
          cpuActualMilli: 220,
          memRequestBytes: 1024 ** 3,
          memLimitBytes: 2 * 1024 ** 3,
          memActualBytes: 400 * 1024 ** 2,
          storageBytes: 10 * 1024 ** 3,
          runningPods: 1,
          podCount: 1,
          workloadCount: 1,
        },
      },
    ],
  };
  const tokens = [
    {
      id: 'tok-1',
      name: 'alice-order-dev',
      username: 'alice',
      memberId: 'mem-alice',
      spaceId: 'sp-order-dev',
      spaceName: '订单中心-开发',
      namespace: 'dev-order',
      permissions: { preset: 'deploy', allowWrite: true, allowDelete: true, allowPortForward: true, allowExec: false, allowSecrets: false },
      revoked: false,
      expiresAt: '2027-02-01T00:00:00Z',
    },
    {
      id: 'tok-2',
      name: 'wang-order-test',
      username: 'wang.lead',
      memberId: 'mem-wang',
      spaceId: 'sp-order-test',
      spaceName: '订单中心-测试',
      namespace: 'test-order',
      permissions: { preset: 'deploy', allowWrite: true, allowDelete: true, allowPortForward: true, allowExec: false, allowSecrets: false },
      revoked: false,
      expiresAt: '2027-02-01T00:00:00Z',
    },
  ];
  const members = [
    { id: 'mem-admin', username: 'admin', displayName: '平台管理员', role: 'admin' },
    { id: 'mem-wang', username: 'wang.lead', displayName: '王负责人', role: 'lead', teamId: 'order-team', memberships: [{ teamId: 'order-team', role: 'lead' }] },
    { id: 'mem-alice', username: 'alice', displayName: '李开发', role: 'dev', teamId: 'order-team', memberships: [{ teamId: 'order-team', role: 'dev' }] },
  ];
  const aiKitSummaries = {
    'order-team': { teamId: 'order-team', skillCount: 5, mcpCount: 2 },
    'pay-team': { teamId: 'pay-team', skillCount: 0, mcpCount: 0 },
  };
  return {
    clusters,
    teams,
    spaces,
    tracks,
    pendingRequests,
    audit24hEvents,
    olderAuditEvents,
    usage,
    tokens,
    members,
    aiKitSummaries,
  };
}

async function attachMockApi(page, opts = {}) {
  const fx = buildFixture();
  let currentRole = opts.role || 'admin'; // 'unauth' | 'admin' | 'lead' | 'dev'
  let currentUsername = currentRole === 'dev' ? 'alice' : currentRole === 'lead' ? 'wang.lead' : 'admin';
  const mode = opts.mode || 'normal'; // 'normal' | 'fail' | 'empty_zero'
  const initialized = opts.initialized !== undefined ? opts.initialized : true;
  const auditQueries = [];
  let memberDirectoryCalls = 0;
  let memberDirectory403s = 0;

  const sampleSkills = [
    { id: 'sk-1', slug: 'k8s-guardrails', name: 'K8s 沙箱护栏规范', description: '遵守命名空间配额与生产写锁', category: 'governance', version: '1.0.0', builtin: true },
    { id: 'sk-2', slug: 'order-domain', name: '订单幂等与防重规范', description: '订单接口统一携带幂等键', category: 'team', version: '1.1.0', builtin: false },
  ];
  const sampleMcps = [
    { id: 'mcp-1', slug: 'kubeberth-mcp', name: 'KubeBerth 受控 MCP', description: '平台内置 K8s 与审批工具源', scope: 'global', transport: 'http', builtin: true },
  ];

  const identityFor = (r, uname = currentUsername) => {
    if (r === 'dev') {
      return {
        id: uname === 'bob' ? 'mem-bob' : 'mem-alice',
        username: uname,
        displayName: uname === 'bob' ? '赵新成员' : '李开发',
        role: 'dev',
        teamId: 'order-team',
        memberships: [{ teamId: 'order-team', teamName: '订单业务组', role: 'dev' }],
      };
    }
    if (r === 'lead') {
      return {
        id: 'mem-wang',
        username: 'wang.lead',
        displayName: '王负责人',
        role: 'lead',
        teamId: 'order-team',
        memberships: [{ teamId: 'order-team', teamName: '订单业务组', role: 'lead' }],
      };
    }
    return { id: 'mem-admin', username: 'admin', displayName: '平台管理员', role: 'admin' };
  };

  await page.route('**/api/v1/**', async (route) => {
    const reqUrl = new URL(route.request().url());
    const p = reqUrl.pathname;
    const q = reqUrl.searchParams;

    if (p === '/api/v1/health') {
      return route.fulfill({ json: { ok: true, version: 'v0.1.0-rc1', mode: 'control' } });
    }
    if (p === '/api/v1/auth/status') {
      return route.fulfill({ json: { initialized, ssoEnabled: false, ssoProvider: '' } });
    }
    if (p === '/api/v1/auth/login') {
      const body = JSON.parse(route.request().postData() || '{}');
      const uname = (body.username || '').trim();
      if (uname === 'alice') {
        currentRole = 'dev';
        currentUsername = 'alice';
      } else if (uname === 'wang.lead') {
        currentRole = 'lead';
        currentUsername = 'wang.lead';
      } else {
        currentRole = 'admin';
        currentUsername = uname || 'admin';
      }
      return route.fulfill({
        json: {
          token: `mock-jwt-${currentRole}`,
          user: identityFor(currentRole, currentUsername),
        },
      });
    }
    if (p === '/api/v1/auth/me') {
      if (currentRole === 'unauth') {
        return route.fulfill({ status: 401, json: { error: 'unauthorized' } });
      }
      return route.fulfill({
        json: {
          mode: 'control',
          version: 'v0.1.0-rc1',
          user: identityFor(currentRole, currentUsername),
        },
      });
    }
    if (p === '/api/v1/portal/me') {
      if (currentRole === 'unauth') {
        return route.fulfill({ status: 401, json: { error: 'unauthorized' } });
      }
      const user = identityFor(currentRole, currentUsername);
      return route.fulfill({
        json: {
          user,
          team: fx.teams[0],
          teams: [fx.teams[0]],
          templates: [],
          mySpaces: [fx.spaces[0]],
          myTokens: [fx.tokens[0]],
          teamLeads: [{ id: 'mem-wang', username: 'wang.lead', displayName: '王负责人', teamId: 'order-team', teamName: '订单业务组' }],
          reviewReleases: [],
          publicUrl: 'http://127.0.0.1',
          openApiUrl: 'http://127.0.0.1/openapi.json',
          mcpUrl: 'http://127.0.0.1/mcp',
        },
      });
    }
    if (p === '/api/v1/portal/ai-kit') {
      if (currentRole === 'unauth') {
        return route.fulfill({ status: 401, json: { error: 'unauthorized' } });
      }
      return route.fulfill({
        json: {
          items: [
            {
              teamId: 'order-team',
              teamName: '订单业务组',
              kitHash: 'sha256:demo1234',
              includeBuiltinMcp: true,
              summary: fx.aiKitSummaries['order-team'],
              skills: sampleSkills,
              mcps: sampleMcps,
              mcpTemplateJson: '{"mcpServers":{"kubeberth":{"type":"http"}}}',
              syncDownloadPath: '/api/v1/portal/teams/order-team/ai-kit.zip',
            },
          ],
        },
      });
    }
    if (p.startsWith('/api/v1/portal/invite/')) {
      const code = decodeURIComponent(p.slice('/api/v1/portal/invite/'.length));
      if (code === 'kb-inv-order-demo') {
        return route.fulfill({
          json: {
            code,
            teamId: 'order-team',
            teamName: '订单业务组',
            role: 'dev',
            valid: true,
            expired: false,
            exhausted: false,
            spaces: [{ id: 'sp-order-dev', name: '订单中心-开发', namespace: 'dev-order', environment: 'dev', clusterName: 'host-cluster' }],
            grantPreset: 'deploy',
            grantTtlDays: 30,
            skillCount: 5,
            mcpCount: 2,
          },
        });
      }
      return route.fulfill({ status: 404, json: { error: 'invite not found' } });
    }
    if (p === '/api/v1/portal/join') {
      const body = JSON.parse(route.request().postData() || '{}');
      currentRole = 'dev';
      currentUsername = (body.username || 'bob').trim();
      const user = identityFor('dev', currentUsername);
      return route.fulfill({
        json: {
          token: 'mock-jwt-joined-dev',
          user,
          team: fx.teams[0],
          issuedPacks: [
            {
              token: {
                id: 'tok-bob-1',
                name: `${currentUsername}-order-dev`,
                username: currentUsername,
                memberId: user.id,
                spaceId: 'sp-order-dev',
                spaceName: '订单中心-开发',
                namespace: 'dev-order',
                permissions: { preset: 'deploy', allowWrite: true, allowDelete: true, allowPortForward: true, allowExec: false, allowSecrets: false },
                revoked: false,
                expiresAt: '2027-02-01T00:00:00Z',
              },
              rawToken: 'SYNTHETIC_GRANT_MARKER',
              kubeconfigYaml: 'apiVersion: v1\nkind: Config\n',
              skillMd: '# KubeBerth Skill\n',
              skillMdEn: '# KubeBerth Skill\n',
              aiAccessPackB64: '',
              openApiUrl: 'http://127.0.0.1/openapi.json',
              mcpUrl: 'http://127.0.0.1/mcp',
            },
          ],
        },
      });
    }
    if (p === '/api/v1/clusters') {
      if (currentRole === 'dev') return route.fulfill({ status: 403, json: { error: 'forbidden' } });
      return route.fulfill({ json: { items: fx.clusters } });
    }
    if (p.endsWith('/gateways')) {
      return route.fulfill({ json: { gatewayClasses: [{ name: 'eg' }], gateways: [{ name: 'default-gw' }] } });
    }
    if (p === '/api/v1/teams') {
      if (currentRole === 'dev') return route.fulfill({ status: 403, json: { error: 'forbidden' } });
      return route.fulfill({ json: { items: currentRole === 'lead' ? [fx.teams[0]] : fx.teams } });
    }
    if (p === '/api/v1/members') {
      memberDirectoryCalls += 1;
      if (currentRole === 'dev' || currentRole === 'unauth') {
        memberDirectory403s += 1;
        return route.fulfill({ status: 403, json: { error: 'admin or team admin permission required' } });
      }
      return route.fulfill({ json: { items: fx.members } });
    }
    if (p === '/api/v1/ai-kit/skills') {
      return route.fulfill({ json: { items: sampleSkills } });
    }
    if (p === '/api/v1/ai-kit/mcps') {
      return route.fulfill({ json: { items: sampleMcps } });
    }
    if (p.endsWith('/ai-kit') && p.startsWith('/api/v1/teams/')) {
      const tid = decodeURIComponent(p.slice('/api/v1/teams/'.length, -'/ai-kit'.length));
      const tm = fx.teams.find((t) => t.id === tid) || fx.teams[0];
      return route.fulfill({
        json: {
          teamId: tm.id,
          teamName: tm.name,
          skillIds: ['sk-1', 'sk-2'],
          mcpIds: ['mcp-1'],
          includeBuiltinMcp: true,
          kitHash: 'sha256:demo1234',
          summary: fx.aiKitSummaries[tm.id] || { teamId: tm.id, skillCount: 2, mcpCount: 1 },
          skills: sampleSkills,
          mcps: sampleMcps,
          mcpTemplateJson: '{"mcpServers":{"kubeberth":{"type":"http"}}}',
          canEdit: true,
        },
      });
    }
    if (p === '/api/v1/spaces') {
      if (currentRole === 'dev') return route.fulfill({ status: 403, json: { error: 'forbidden' } });
      const spaces =
        mode === 'empty_zero'
          ? [fx.spaces[0], fx.spaces[1]]
          : currentRole === 'lead'
            ? fx.spaces.filter((s) => s.teamId === 'order-team')
            : fx.spaces;
      return route.fulfill({ json: { items: spaces } });
    }
    if (p.endsWith('/production')) {
      if (mode === 'fail') return route.fulfill({ status: 503, json: { error: 'k8s unreachable' } });
      return route.fulfill({
        json: {
          serviceStatus: 'observed',
          verificationStatus: 'observed',
          items: [{ kind: 'Deployment', name: 'order-api', ready: 2, desired: 2, status: 'ready' }],
          services: [{ name: 'order-api', status: 'ready', ready: 2 }],
          verifications: { 'order-api': { result: 'passed' } },
        },
      });
    }
    if (p.includes('/rollout-status')) {
      return route.fulfill({
        json: {
          summary: { total: 1, ready: 1, updating: 0, failed: 0 },
          workloads: [{ kind: 'Deployment', name: 'order-api', ready: 2, desired: 2, updated: 2, available: 2, status: 'ready' }],
        },
      });
    }
    if (p === '/api/v1/requests') {
      return route.fulfill({
        json: { items: mode === 'empty_zero' || mode === 'fail' ? [] : fx.pendingRequests },
      });
    }
    if (p === '/api/v1/release-tracks') {
      if (mode === 'fail') return route.fulfill({ status: 500, json: { error: 'db read failed' } });
      if (mode === 'empty_zero') return route.fulfill({ json: { items: [] } });
      const items = currentRole === 'lead' ? [fx.tracks[0]] : fx.tracks;
      return route.fulfill({ json: { items } });
    }
    if (p === '/api/v1/usage') {
      if (mode === 'fail') return route.fulfill({ status: 503, json: { error: 'metrics unavailable' } });
      if (mode === 'empty_zero') {
        return route.fulfill({
          json: {
            hasLiveMetrics: false,
            total: {
              cpuRequestMilli: 0,
              cpuLimitMilli: 0,
              cpuActualMilli: 0,
              memRequestBytes: 0,
              memLimitBytes: 0,
              memActualBytes: 0,
              storageBytes: 0,
              runningPods: 0,
              podCount: 0,
              workloadCount: 2,
            },
            teams: [{ teamId: 'order-team', usage: { cpuRequestMilli: 0, cpuLimitMilli: 0, cpuActualMilli: 0, memRequestBytes: 0, memLimitBytes: 0, memActualBytes: 0, storageBytes: 0, runningPods: 0, podCount: 0, workloadCount: 2 } }],
            spaces: [
              // Empty space (0 pods, 0 workloads)
              { spaceId: 'sp-order-dev', clusterId: 'cls-local', usage: { cpuRequestMilli: 0, cpuLimitMilli: 0, cpuActualMilli: 0, memRequestBytes: 0, memLimitBytes: 0, memActualBytes: 0, storageBytes: 0, runningPods: 0, podCount: 0, workloadCount: 0 } },
              // Scaled-to-zero space (0 pods, 2 workloads)
              { spaceId: 'sp-order-test', clusterId: 'cls-local', usage: { cpuRequestMilli: 0, cpuLimitMilli: 0, cpuActualMilli: 0, memRequestBytes: 0, memLimitBytes: 0, memActualBytes: 0, storageBytes: 0, runningPods: 0, podCount: 0, workloadCount: 2 } },
            ],
          },
        });
      }
      return route.fulfill({ json: fx.usage });
    }
    if (p === '/api/v1/tokens') {
      if (mode === 'fail') return route.fulfill({ status: 500, json: { error: 'tokens unavailable' } });
      if (mode === 'empty_zero') return route.fulfill({ json: { items: [] } });
      return route.fulfill({ json: { items: fx.tokens } });
    }
    if (p === '/api/v1/ai-kit/teams') {
      if (mode === 'fail') return route.fulfill({ status: 500, json: { error: 'aikit unavailable' } });
      if (mode === 'empty_zero') {
        return route.fulfill({
          json: { items: { 'order-team': { teamId: 'order-team', skillCount: 0, mcpCount: 0 } } },
        });
      }
      return route.fulfill({ json: { items: fx.aiKitSummaries } });
    }
    if (p === '/api/v1/audit') {
      auditQueries.push({
        hours: q.get('hours') || '',
        onlyDenied: q.get('onlyDenied') || '',
      });
      if (mode === 'fail') return route.fulfill({ status: 500, json: { error: 'audit unavailable' } });
      if (mode === 'empty_zero') return route.fulfill({ json: { items: [] } });
      const hours = Number(q.get('hours') || '0');
      const onlyDenied = q.get('onlyDenied') === 'true';
      let pool = hours === 24 ? [...fx.audit24hEvents] : [...fx.audit24hEvents, ...fx.olderAuditEvents];
      if (onlyDenied) pool = pool.filter((e) => e.denied);
      return route.fulfill({ json: { items: pool } });
    }
    if (p === '/api/v1/plugins' || p === '/api/v1/registries' || p === '/api/v1/market/installs' || p === '/api/v1/invites') {
      return route.fulfill({ json: { items: [] } });
    }
    if (p === '/api/v1/governance') {
      if (mode === 'fail') {
        return route.fulfill({
          json: {
            sampledAt: '2026-12-25T08:30:00Z',
            memberBasis: 'space_owner',
            spaces: [
              {
                spaceId: 'sp-order-dev',
                name: '订单中心-开发',
                namespace: 'dev-order',
                clusterId: 'cls-local',
                teamId: 'order-team',
                memberId: 'mem-alice',
                sleeping: false,
                sampledAt: '2026-12-25T08:30:00Z',
                quota: { cpuLimit: '4', memoryLimit: '8Gi' },
                usage: {
                  cpuRequestMilli: null,
                  memRequestBytes: null,
                  pvcRequestBytes: null,
                  cpuActualMilli: null,
                  memActualBytes: null,
                  podCount: null,
                  runningPods: null,
                },
                metricsCoverage: {
                  expectedPods: null,
                  cpuMeasuredPods: 0,
                  memoryMeasuredPods: 0,
                  oldestSampleAt: null,
                  newestSampleAt: null,
                },
                missing: ['cluster_connection'],
                candidates: [],
              },
            ],
          },
        });
      }
      return route.fulfill({ json: { sampledAt: '2026-12-25T08:30:00Z', memberBasis: 'space_owner', spaces: [] } });
    }
    return route.fulfill({ json: { items: [] } });
  });

  return {
    auditQueries,
    getMemberStats: () => ({ calls: memberDirectoryCalls, forbidden: memberDirectory403s }),
  };
}

async function assertNoOverflowAndButtonsVisible(page, selectors, label) {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert(
    overflow.scrollWidth <= overflow.innerWidth + 1,
    `[${label}] horizontal overflow: scrollWidth=${overflow.scrollWidth} > innerWidth=${overflow.innerWidth}`
  );
  for (const sel of selectors) {
    const loc = typeof sel === 'string' ? page.locator(sel).first() : sel;
    await loc.waitFor({ state: 'visible' });
    const box = await loc.boundingBox();
    assert(box && box.width > 8 && box.height > 8, `[${label}] control has zero size`);
    assert(
      box.x >= -1 && box.x + box.width <= overflow.innerWidth + 1,
      `[${label}] control clipped horizontally: x=${box.x}, right=${box.x + box.width}, viewport=${overflow.innerWidth}`
    );
  }
}

async function snap(page, filename, fullPage = false) {
  if (!evidenceDir) return;
  await page.screenshot({ path: join(evidenceDir, filename), fullPage });
}

const browser = await chromium.launch({ headless: true });
let totalChecks = 0;

try {
  // 1. Login Page + Secondary Invite-Code Join Flow across ZH/EN, Light/Dark, Desktop/Mobile
  for (const lang of ['zh', 'en']) {
    for (const dark of [false, true]) {
      for (const vp of [
        { name: 'desktop', width: 1440, height: 900 },
        { name: 'mobile', width: 390, height: 844 },
      ]) {
        const page = await browser.newPage({ viewport: { width: vp.width, height: vp.height } });
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        await page.addInitScript(
          ({ lang, dark }) => {
            localStorage.removeItem('kb_token');
            localStorage.setItem('kb_lang', lang);
            localStorage.setItem('kb_theme', dark ? 'dark' : 'light');
            document.addEventListener('DOMContentLoaded', () => {
              document.documentElement.classList.toggle('dark', dark);
            });
          },
          { lang, dark }
        );
        await attachMockApi(page, { role: 'unauth' });
        await page.goto(baseURL + '/');

        const signInHeading = page.getByRole('heading', { name: lang === 'zh' ? '账号登录' : 'Sign In', exact: true });
        await signInHeading.waitFor();
        const bodyText = await page.locator('body').innerText();

        // Brand headline retained, marketing cards removed
        assert(
          bodyText.includes(lang === 'zh' ? '重新定义 AI 时代的' : 'Cloud-Native Delivery,'),
          'missing brand headline'
        );
        assert(!bodyText.includes('实时 403 护栏与双层预算'), 'marketing card leaked in zh');
        assert(!bodyText.includes('12-Kind Immutable Releases'), 'marketing card leaked in en');
        assert(!bodyText.includes('Cluster Admin Sign In'), 'admin-only login title leaked');

        // Brand illustration berth.svg restored (visible on desktop, hidden cleanly on mobile)
        const pitchImg = page.locator('.kb-login-pitch img');
        assert.equal(await pitchImg.count(), 1, 'berth.svg img missing from login pitch');
        if (vp.name === 'desktop') {
          await pitchImg.waitFor({ state: 'visible', timeout: 5000 });
          assert.equal(await pitchImg.isVisible(), true, 'berth.svg should be visible on desktop');
        }

        const submitBtn = page.locator('button[type="submit"]');
        const inviteBtn = page.getByRole('button', {
          name: lang === 'zh' ? '使用邀请码加入团队' : 'Join team with invite code',
        });
        await assertNoOverflowAndButtonsVisible(
          page,
          [submitBtn, inviteBtn],
          `login-${lang}-${dark ? 'dark' : 'light'}-${vp.name}`
        );

        await snap(page, `01_login_${lang}_${dark ? 'dark' : 'light'}_${vp.name}.png`);

        // Verify secondary entry opens invite-code registration flow and returns cleanly
        if (vp.name === 'desktop' && !dark) {
          await inviteBtn.click();
          await page
            .getByRole('heading', {
              name: lang === 'zh' ? '使用邀请码加入团队' : 'Join Team with Invite Code',
            })
            .waitFor();
          await snap(page, `02_invite_join_${lang}_light_desktop.png`);
          await page
            .getByRole('button', { name: lang === 'zh' ? '账号登录' : 'Sign in', exact: true })
            .click();
          await signInHeading.waitFor();
        }

        assert.deepEqual(errors, []);
        await page.close();
        totalChecks++;
      }
    }
  }

  // 2. Admin Workbench + Live vs Pending-Approval + 24h Blocked -> AuditView Consistency + ReleasesView
  for (const lang of ['zh', 'en']) {
    for (const dark of [false, true]) {
      for (const vp of [
        { name: 'desktop', width: 1440, height: 900 },
        { name: 'mobile', width: 390, height: 844 },
      ]) {
        const page = await browser.newPage({ viewport: { width: vp.width, height: vp.height } });
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        await page.addInitScript(
          ({ lang, dark }) => {
            localStorage.setItem('kb_token', 'mock-session-token');
            localStorage.setItem('kb_lang', lang);
            localStorage.setItem('kb_theme', dark ? 'dark' : 'light');
            document.addEventListener('DOMContentLoaded', () => {
              document.documentElement.classList.toggle('dark', dark);
            });
          },
          { lang, dark }
        );
        const { auditQueries } = await attachMockApi(page, { role: 'admin', mode: 'normal' });
        await page.goto(baseURL + '/#/overview');

        await page
          .getByRole('heading', { name: lang === 'zh' ? '工作台' : 'Overview', exact: true })
          .waitFor();
        await page
          .getByRole('heading', { name: lang === 'zh' ? '发布通道' : 'Release tracks', exact: true })
          .waitFor();

        const mainText = await page.locator('main').innerText();
        // Zero overclaiming slogans or fabricated 4 Skill · 1 MCP
        assert(!mainText.includes('待办与风险清零') && !mainText.includes('All clear'), 'overclaiming compliance text');
        assert(!mainText.includes('平台管理员视角'), 'redundant role badge');
        assert(!mainText.includes('4 Skill · 1 MCP'), 'fabricated 4 Skill · 1 MCP stat');

        // Confirmed team-internal Skill & MCP config + real zero value
        assert(mainText.includes('5 Skill · 2 MCP'), 'missing order-team 5 Skill · 2 MCP');
        assert(mainText.includes('0 Skill · 0 MCP'), 'missing pay-team real zero 0 Skill · 0 MCP');

        // Live version (v1.0.0), Pending-Approval version (v1.0.1 & v0.1.0), and newer candidate (v1.0.2) separated cleanly
        assert(mainText.includes('v1.0.0'), 'missing live prod version v1.0.0');
        assert(
          mainText.includes(lang === 'zh' ? '待生产审批' : 'Prod approval pending') && mainText.includes('v1.0.1'),
          'missing pending approval version v1.0.1 alongside live v1.0.0'
        );
        assert(
          mainText.includes(lang === 'zh' ? '另有候选 v1.0.2' : 'Newer candidate v1.0.2'),
          'missing newer candidate v1.0.2 distinction alongside pending approval v1.0.1'
        );
        assert(mainText.includes('v0.1.0'), 'missing first-deploy pending approval v0.1.0');
        if (vp.name === 'desktop') {
          const releaseHeaders = await page
            .locator('section')
            .filter({ hasText: lang === 'zh' ? '发布通道' : 'Release tracks' })
            .first()
            .locator('thead th')
            .allInnerTexts();
          assert.equal(releaseHeaders.length, 4, `expected 4 converged release columns, got: ${releaseHeaders.join('|')}`);
        }

        // Verify role ordering: Pending (#kb-action-status-band) -> Release tracks -> Teams & spaces
        const yOrder = await page.evaluate((isZh) => {
          const band = document.getElementById('kb-action-status-band')?.getBoundingClientRect().top ?? -1;
          const headings = Array.from(document.querySelectorAll('main h2'));
          const relTop =
            headings.find((h) => h.textContent?.includes(isZh ? '发布通道' : 'Release tracks'))?.getBoundingClientRect()
              .top ?? -1;
          const teamsTop =
            headings
              .find((h) => h.textContent?.includes(isZh ? '团队配额与空间' : 'Teams & spaces'))
              ?.getBoundingClientRect().top ?? -1;
          return { band, relTop, teamsTop };
        }, lang === 'zh');
        assert(
          yOrder.band > 0 && yOrder.band < yOrder.relTop && yOrder.relTop < yOrder.teamsTop,
          `unexpected section order: ${JSON.stringify(yOrder)}`
        );

        const refreshBtn = page.locator('main').getByRole('button', {
          name: lang === 'zh' ? '刷新' : 'Refresh',
        });
        await assertNoOverflowAndButtonsVisible(
          page,
          [refreshBtn],
          `admin-overview-${lang}-${dark ? 'dark' : 'light'}-${vp.name}`
        );

        await snap(page, `03_admin_workbench_${lang}_${dark ? 'dark' : 'light'}_${vp.name}.png`);

        // Verify 24h blocked KPI click -> AuditView with matching 24h window and exact count (2, NOT 3!)
        if (vp.name === 'desktop' && !dark) {
          const kpi24h = page.locator('a[href="#/audit?denied=1&hours=24"]');
          assert.equal(await kpi24h.count(), 1, '24h blocked KPI must link to #/audit?denied=1&hours=24');
          assert((await kpi24h.innerText()).includes('2'), '24h blocked KPI should report 2');
          await kpi24h.click();

          await page
            .getByRole('heading', { name: lang === 'zh' ? '操作审计' : 'Operation Audit', exact: true })
            .waitFor();
          const rangeSelect = page.locator('select[aria-label="时间范围"], select[aria-label="Time range"]');
          assert.equal(await rangeSelect.inputValue(), '24', 'AuditView timeRange must initialize to 24h');
          await page.locator('tbody tr').first().waitFor();
          assert.equal(await page.locator('tbody tr').count(), 2, 'AuditView 24h blocked rows must equal 2 (excluding 72h-old event)');
          assert(
            auditQueries.some((q) => q.hours === '24' && q.onlyDenied === 'true'),
            'Audit API must be queried with hours=24 & onlyDenied=true'
          );
          await snap(page, `04_audit_24h_consistency_${lang}_light_desktop.png`);

          // Verify ReleasesView list & detail also keep live vs pending-approval separate
          await page.goto(baseURL + '/#/releases');
          await page
            .getByRole('heading', { name: lang === 'zh' ? '版本发布' : 'Releases', exact: true })
            .waitFor();
          const relListText = await page.locator('main').innerText();
          assert(relListText.includes('v1.0.0'), 'ReleasesView missing live v1.0.0');
          assert(
            relListText.includes(lang === 'zh' ? '待审批 v1.0.1' : 'In review v1.0.1'),
            'ReleasesView missing pending v1.0.1'
          );
          assert(
            relListText.includes(lang === 'zh' ? '待审批 v0.1.0' : 'In review v0.1.0'),
            'ReleasesView missing first-deploy pending v0.1.0'
          );
          await snap(page, `05_releases_list_${lang}_light_desktop.png`);

          await page.goto(baseURL + '/#/releases?track=trk-order');
          await page.getByText(lang === 'zh' ? '当前线上版本' : 'Currently live').waitFor();
          await page.getByText(lang === 'zh' ? '待审批版本' : 'Pending approval').waitFor();
          await snap(page, `06_release_detail_dual_prod_${lang}_light_desktop.png`);
        }

        assert.deepEqual(errors, []);
        await page.close();
        totalChecks++;
      }
    }
  }

  // 3. Team Lead Workbench (Desktop & Mobile, ZH & EN) — role ordering & unclipped mobile CTAs
  for (const lang of ['zh', 'en']) {
    for (const vp of [
      { name: 'desktop', width: 1440, height: 900 },
      { name: 'mobile', width: 390, height: 844 },
    ]) {
      const page = await browser.newPage({ viewport: { width: vp.width, height: vp.height } });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.addInitScript(
        ({ lang }) => {
          localStorage.setItem('kb_token', 'mock-lead-token');
          localStorage.setItem('kb_lang', lang);
          localStorage.setItem('kb_theme', 'light');
        },
        { lang }
      );
      await attachMockApi(page, { role: 'lead', mode: 'normal' });
      await page.goto(baseURL + '/#/overview');
      await page
        .getByRole('heading', { name: lang === 'zh' ? '工作台' : 'Overview', exact: true })
        .waitFor();
      await page
        .getByRole('heading', { name: lang === 'zh' ? '发布通道' : 'Release tracks', exact: true })
        .waitFor();

      const leadOrder = await page.evaluate((isZh) => {
        const headings = Array.from(document.querySelectorAll('main h2'));
        const topOf = (txt) => headings.find((h) => h.textContent?.includes(txt))?.getBoundingClientRect().top ?? -1;
        return {
          band: document.getElementById('kb-action-status-band')?.getBoundingClientRect().top ?? -1,
          releases: topOf(isZh ? '发布通道' : 'Release tracks'),
          spaces: topOf(isZh ? '项目空间' : 'Project spaces'),
          quota: topOf(isZh ? '团队配额' : 'Team quota'),
        };
      }, lang === 'zh');
      assert(
        leadOrder.band > 0 &&
          leadOrder.band < leadOrder.releases &&
          leadOrder.releases < leadOrder.spaces &&
          leadOrder.spaces < leadOrder.quota,
        `unexpected lead section order: ${JSON.stringify(leadOrder)}`
      );

      const issueBtn = page.getByRole('button', { name: lang === 'zh' ? '签发 AI 包' : 'Issue AI pack' });
      const kitLink = page.getByRole('link', { name: lang === 'zh' ? '团队 AI 能力包' : 'Team AI Kit' });
      await assertNoOverflowAndButtonsVisible(page, [issueBtn, kitLink], `lead-${lang}-${vp.name}`);
      await snap(page, `07_lead_workbench_${lang}_light_${vp.name}.png`);

      assert.deepEqual(errors, []);
      await page.close();
      totalChecks++;
    }
  }

  // 4. Read Failure vs Empty/Zero Data Honesty Verification (ZH & EN, Desktop & Mobile)
  for (const [mode, tag] of [
    ['fail', 'read_failure'],
    ['empty_zero', 'empty_and_zero'],
  ]) {
    for (const lang of ['zh', 'en']) {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.addInitScript(
        ({ lang }) => {
          localStorage.setItem('kb_token', 'mock-admin-token');
          localStorage.setItem('kb_lang', lang);
          localStorage.setItem('kb_theme', 'dark');
          document.addEventListener('DOMContentLoaded', () => document.documentElement.classList.add('dark'));
        },
        { lang }
      );
      await attachMockApi(page, { role: 'admin', mode });
      await page.goto(baseURL + '/#/overview');
      await page
        .getByRole('heading', { name: lang === 'zh' ? '工作台' : 'Overview', exact: true })
        .waitFor();
      // Wait for async workbench requests to settle
      await page.waitForTimeout(250);

      const text = await page.locator('main').innerText();
      assert(!text.includes('4 Skill · 1 MCP'), `${tag}: fabricated 4 Skill · 1 MCP`);
      assert(!text.includes('待办与风险清零') && !text.includes('All clear'), `${tag}: sweeping compliance claim`);

      if (mode === 'fail') {
        assert(
          text.includes(lang === 'zh' ? '读取失败' : 'Unavailable'),
          'read failure must display 读取失败 / Unavailable instead of 0'
        );
        assert(
          text.includes(lang === 'zh' ? '无法读取生产状态' : 'Production status unavailable') &&
            text.includes(lang === 'zh' ? '部分巡检未完成' : 'Some checks incomplete'),
          'ActionStatusBand must surface production status read failure and incomplete check warning'
        );
        await snap(page, `08_edge_${tag}_${lang}_dark_desktop.png`);

        // Also check SpacesView never says Ready / 就绪 or 0m when usage fails
        await page.goto(baseURL + '/#/spaces');
        await page.locator('.kb-space-list').getByText(lang === 'zh' ? '读取失败' : 'Unavailable').first().waitFor();
        const spacesText = await page.locator('.kb-space-list').innerText();
        assert(
          !spacesText.includes(lang === 'zh' ? '就绪' : 'Ready'),
          'SpacesView must not claim Ready when usage API failed'
        );

        // Also check ResourceGovernance (#/pools) shows Unknown (未知) instead of 0 / Idle in table rows when metrics are null
        await page.goto(baseURL + '/#/pools');
        await page.locator('[data-resource-summary] tbody').getByText(lang === 'zh' ? '未知' : 'Unknown').first().waitFor();
        const govTableText = await page.locator('[data-resource-summary] tbody').innerText();
        assert(
          !govTableText.includes(lang === 'zh' ? '空载' : 'Idle'),
          'ResourceGovernance must not label null pod metrics as Idle (空载)'
        );
        if (lang === 'zh') {
          await snap(page, '09_pools_unknown_metrics_zh_dark_desktop.png');
        }
      } else {
        assert(
          text.includes(lang === 'zh' ? '近 24h 暂无审计记录' : 'No audit events in 24h'),
          'empty 24h audit must be distinct from 0 blocked'
        );
        assert(text.includes('0 Skill · 0 MCP'), 'zero Skill & MCP count must render 0 Skill · 0 MCP');
        await snap(page, `08_edge_${tag}_${lang}_dark_desktop.png`);

        // Switch to #/spaces to verify empty vs scaled-to-zero distinction
        await page.goto(baseURL + '/#/spaces');
        await page.locator('.kb-space-list').getByText(lang === 'zh' ? '暂无负载' : 'No workloads').waitFor();
        await page.locator('.kb-space-list').getByText(lang === 'zh' ? '0 Pod · 2 应用' : '0 Pod · 2 apps').waitFor();
      }

      assert.deepEqual(errors, []);
      await page.close();
      totalChecks++;
    }
  }

  // 5. Ordinary Member Unified Login & Invite-Code Join (403 /members Guard) + Team Skill & MCP Drill-Down
  {
    // 5A. Ordinary member unified login -> directly enters Personal Portal with 0 /api/v1/members calls & 0 red alerts
    const memberPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const memberErrors = [];
    memberPage.on('pageerror', (e) => memberErrors.push(e.message));
    await memberPage.addInitScript(() => {
      localStorage.removeItem('kb_token');
      localStorage.setItem('kb_lang', 'zh');
      localStorage.setItem('kb_theme', 'light');
    });
    const memberMock = await attachMockApi(memberPage, { role: 'unauth', mode: 'normal' });
    await memberPage.goto(baseURL + '/');
    await memberPage.getByRole('heading', { name: '账号登录', exact: true }).waitFor();

    await memberPage.locator('input[placeholder="请输入账号"]').fill('alice');
    await memberPage.locator('input[type="password"]').fill('synthetic-input');
    await memberPage.locator('button[type="submit"]').click();

    await memberPage.getByRole('heading', { name: '我的工作空间', exact: true }).waitFor();
    await memberPage.getByText('@alice').first().waitFor();
    await memberPage.getByText('订单中心-开发', { exact: true }).first().waitFor();

    assert.equal(
      memberMock.getMemberStats().calls,
      0,
      'ordinary member login must NEVER request /api/v1/members directory'
    );
    assert.equal(
      await memberPage.locator('[role="alert"]').count(),
      0,
      'ordinary member portal must display zero red error alerts'
    );
    await snap(memberPage, '10_member_unified_login_portal_zh_light_desktop.png');
    assert.deepEqual(memberErrors, []);
    await memberPage.close();
    totalChecks++;

    // 5B. Invite-code secondary entry -> preview & register new member -> Personal Portal with 0 /members calls & 0 red alerts
    const invitePage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const inviteErrors = [];
    invitePage.on('pageerror', (e) => inviteErrors.push(e.message));
    await invitePage.addInitScript(() => {
      localStorage.removeItem('kb_token');
      localStorage.setItem('kb_lang', 'zh');
      localStorage.setItem('kb_theme', 'light');
    });
    const inviteMock = await attachMockApi(invitePage, { role: 'unauth', mode: 'normal' });
    await invitePage.goto(baseURL + '/');
    await invitePage.getByRole('button', { name: '使用邀请码加入团队' }).click();
    await invitePage.getByRole('heading', { name: '使用邀请码加入团队' }).waitFor();

    await invitePage.locator('input[placeholder="kb-inv-..."]').fill('kb-inv-order-demo');
    await invitePage.getByText('受邀加入「订单业务组」').waitFor();
    await invitePage.locator('input[placeholder="alice"]').fill('bob');
    await invitePage.locator('input[placeholder="张三"]').fill('赵新成员');
    await invitePage.getByRole('button', { name: '加入团队' }).click();

    await invitePage.getByText('@bob').first().waitFor();
    assert.equal(
      inviteMock.getMemberStats().calls,
      0,
      'invite-join member flow must NEVER request /api/v1/members directory'
    );
    assert.equal(
      await invitePage.locator('[role="alert"]').count(),
      0,
      'invite-join member flow must display zero error alerts'
    );
    await snap(invitePage, '11_member_invite_joined_portal_zh_light_desktop.png');
    assert.deepEqual(inviteErrors, []);
    await invitePage.close();
    totalChecks++;

    // 5C. Admin & Team Lead sidebar check (no standalone Skill/MCP top-level nav) + Team detail drill-down
    for (const checkRole of ['admin', 'lead']) {
      const rolePage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      const roleErrors = [];
      rolePage.on('pageerror', (e) => roleErrors.push(e.message));
      await rolePage.addInitScript(() => {
        localStorage.setItem('kb_token', 'mock-role-token');
        localStorage.setItem('kb_lang', 'zh');
        localStorage.setItem('kb_theme', 'light');
      });
      await attachMockApi(rolePage, { role: checkRole, mode: 'normal' });
      await rolePage.goto(baseURL + '/#/teams');
      await rolePage.getByRole('heading', { name: '团队与权限', exact: true }).waitFor();

      // Sidebar must NOT have a standalone top-level Skill / MCP / AI Kit entry
      const sidebarText = await rolePage.locator('.kb-sidebar nav').innerText();
      assert(
        !sidebarText.includes('Skill') && !sidebarText.includes('MCP') && !sidebarText.includes('能力包'),
        `${checkRole}: sidebar must not expose standalone top-level Skill/MCP item`
      );

      // Expand 订单业务组 team detail and drill down into its Skill & MCP configuration
      await rolePage.getByRole('button', { name: '详情' }).first().click();
      const drillBtn = rolePage.getByRole('button', { name: /AI 能力包：5 Skill · 2 MCP/ });
      await drillBtn.waitFor();
      if (checkRole === 'admin') {
        await snap(rolePage, '12_teams_detail_expand_zh_light_desktop.png');
      }
      await drillBtn.click();

      // Still under 团队与权限 with explicit per-team return breadcrumb
      await rolePage.getByRole('heading', { name: '团队与权限', exact: true }).waitFor();
      await rolePage.getByRole('button', { name: '返回团队管理' }).waitFor();
      if (checkRole === 'admin') {
        await snap(rolePage, '13_team_aikit_drilldown_zh_light_desktop.png');
      }

      // Bare #/teams/aikit without ?team= must stay on team list, never open standalone Skill Market
      await rolePage.goto(baseURL + '/#/teams/aikit');
      await rolePage.getByRole('heading', { name: '团队与权限', exact: true }).waitFor();
      assert.equal(await rolePage.getByRole('button', { name: '返回团队管理' }).count(), 0);

      assert.deepEqual(roleErrors, []);
      await rolePage.close();
      totalChecks++;
    }
  }

  // 6. 12-Team Long-Name & Multi-Version Workbench Verification at 375px and 1440px (Lead & Admin)
  {
    const twelveTeams = Array.from({ length: 12 }, (_, idx) => {
      const n = String(idx + 1).padStart(2, '0');
      const names = [
        '跨境电商全球履约与清关结算平台研发团队',
        '企业级实时风控规则引擎与反欺诈中台组',
        '多云容器底座与服务网格基础设施工程组',
        '供应链智能补货与仓储调度算法平台团队',
        '全球多币种清结算与财税合规对账研发组',
        '会员增长与全域营销自动化触达引擎团队',
        '售后逆向物流与智能客服工单协同平台组',
        '实时数据湖仓一体与流式计算基础架构组',
        '商户开放平台与第三方生态网关接入团队',
        '移动端核心交易链路与性能优化专项小组',
        '搜索推荐大模型推理与向量检索工程团队',
        '企业内部效能工具链与持续交付保障团队',
      ];
      return {
        id: `team-${n}`,
        name: names[idx],
        description: `第 ${n} 业务线核心研发团队`,
        approverName: '王负责人',
        approverContact: '@wang.lead',
        quota: { cpuLimit: '16', memoryLimit: '32Gi', storageLimit: '200Gi', maxPods: 80, maxSpaces: 6 },
      };
    });

    const twelveSpaces = [
      {
        id: 'sp-t01-dev',
        name: '跨境履约核心清关订单编排服务-开发环境',
        namespace: 'dev-cb-fulfillment',
        clusterId: 'cls-local',
        clusterName: 'host-cluster',
        clusterEnv: 'dev',
        environment: 'dev',
        teamId: 'team-01',
        teamName: twelveTeams[0].name,
        ownerUsername: 'alice',
        strictGuardrails: true,
        quota: { cpuLimit: '4', memoryLimit: '8Gi', storageLimit: '40Gi', maxPods: 20 },
        createdAt: '2026-12-20T02:00:00Z',
      },
      {
        id: 'sp-t01-test',
        name: '跨境履约核心清关订单编排服务-测试验收',
        namespace: 'test-cb-fulfillment',
        clusterId: 'cls-local',
        clusterName: 'host-cluster',
        clusterEnv: 'dev',
        environment: 'test',
        teamId: 'team-01',
        teamName: twelveTeams[0].name,
        ownerUsername: 'wang.lead',
        strictGuardrails: true,
        quota: { cpuLimit: '4', memoryLimit: '8Gi', storageLimit: '40Gi', maxPods: 20 },
        createdAt: '2026-12-20T03:00:00Z',
      },
      {
        id: 'sp-t01-prod',
        name: '跨境履约核心清关订单编排服务-生产保护',
        namespace: 'prod-cb-fulfillment',
        clusterId: 'cls-local',
        clusterName: 'host-cluster',
        clusterEnv: 'prod',
        environment: 'prod',
        production: true,
        frozen: true,
        teamId: 'team-01',
        teamName: twelveTeams[0].name,
        ownerUsername: 'wang.lead',
        strictGuardrails: true,
        quota: { cpuLimit: '6', memoryLimit: '12Gi', storageLimit: '80Gi', maxPods: 30 },
        createdAt: '2026-12-20T04:00:00Z',
      },
      {
        id: 'sp-t02-dev',
        name: '企业级实时风控反欺诈特征计算引擎-开发',
        namespace: 'dev-risk-engine',
        clusterId: 'cls-local',
        clusterName: 'host-cluster',
        clusterEnv: 'dev',
        environment: 'dev',
        teamId: 'team-02',
        teamName: twelveTeams[1].name,
        ownerUsername: 'alice',
        strictGuardrails: true,
        quota: { cpuLimit: '4', memoryLimit: '8Gi', storageLimit: '40Gi', maxPods: 20 },
        createdAt: '2026-12-21T02:00:00Z',
      },
      {
        id: 'sp-t02-prod',
        name: '企业级实时风控反欺诈特征计算引擎-生产',
        namespace: 'prod-risk-engine',
        clusterId: 'cls-local',
        clusterName: 'host-cluster',
        clusterEnv: 'prod',
        environment: 'prod',
        production: true,
        frozen: true,
        teamId: 'team-02',
        teamName: twelveTeams[1].name,
        ownerUsername: 'wang.lead',
        strictGuardrails: true,
        quota: { cpuLimit: '4', memoryLimit: '8Gi', storageLimit: '40Gi', maxPods: 20 },
        createdAt: '2026-12-21T03:00:00Z',
      },
      // High-budget space on team-03 (90% CPU -> triggers cross-team budget reminder!)
      {
        id: 'sp-t03-dev',
        name: '多云容器服务网格控制面压测沙箱-开发',
        namespace: 'dev-mesh-bench',
        clusterId: 'cls-local',
        clusterName: 'host-cluster',
        clusterEnv: 'dev',
        environment: 'dev',
        teamId: 'team-03',
        teamName: twelveTeams[2].name,
        ownerUsername: 'alice',
        strictGuardrails: true,
        quota: { cpuLimit: '15', memoryLimit: '28Gi', storageLimit: '180Gi', maxPods: 72 },
        createdAt: '2026-12-22T02:00:00Z',
      },
    ];

    const multiVersionTracks = [
      // Track 1 (team-01): Live v1.0.0 + Pending Approval v1.0.1 + Newer Test Candidate v1.0.2
      {
        id: 'trk-cb-01',
        name: '跨境履约全球清关与多币种订单编排中心',
        teamId: 'team-01',
        teamName: twelveTeams[0].name,
        devSpaceId: 'sp-t01-dev',
        devSpaceName: twelveSpaces[0].name,
        devNamespace: 'dev-cb-fulfillment',
        devEnv: 'dev',
        testSpaceId: 'sp-t01-test',
        testSpaceName: twelveSpaces[1].name,
        testNamespace: 'test-cb-fulfillment',
        testEnv: 'test',
        prodSpaceId: 'sp-t01-prod',
        prodSpaceName: twelveSpaces[2].name,
        prodNamespace: 'prod-cb-fulfillment',
        prodEnv: 'prod',
        requireTestPass: true,
        autoFreezeProd: true,
        updatedAt: '2026-12-25T08:20:00Z',
        releases: [
          {
            id: 'rel-cb-102',
            trackId: 'trk-cb-01',
            version: 'v1.0.2',
            testStatus: 'deployed',
            prodStatus: 'pending',
            createdAt: '2026-12-25T08:10:00Z',
            updatedAt: '2026-12-25T08:20:00Z',
          },
          {
            id: 'rel-cb-101',
            trackId: 'trk-cb-01',
            version: 'v1.0.1',
            testStatus: 'verified',
            testVerifiedAt: '2026-12-25T06:20:00Z',
            prodStatus: 'approval_pending',
            createdAt: '2026-12-25T06:00:00Z',
            updatedAt: '2026-12-25T06:40:00Z',
          },
          {
            id: 'rel-cb-100',
            trackId: 'trk-cb-01',
            version: 'v1.0.0',
            testStatus: 'verified',
            prodStatus: 'deployed',
            prodPreSnapshotState: 'first_deploy',
            prodDeployedAt: '2026-12-23T06:00:00Z',
            createdAt: '2026-12-23T05:00:00Z',
            updatedAt: '2026-12-23T06:00:00Z',
          },
        ],
      },
      // Track 2 (team-01): Normal progression (Live v2.3.0 + Test-verified v2.4.0 -> neutral text, no colored badge)
      {
        id: 'trk-cb-02',
        name: '海关报关单证智能校验与回执同步服务',
        teamId: 'team-01',
        teamName: twelveTeams[0].name,
        devSpaceId: 'sp-t01-dev',
        devSpaceName: twelveSpaces[0].name,
        testSpaceId: 'sp-t01-test',
        testSpaceName: twelveSpaces[1].name,
        prodSpaceId: 'sp-t01-prod',
        prodSpaceName: twelveSpaces[2].name,
        requireTestPass: true,
        autoFreezeProd: true,
        updatedAt: '2026-12-25T07:50:00Z',
        releases: [
          {
            id: 'rel-doc-240',
            trackId: 'trk-cb-02',
            version: 'v2.4.0',
            testStatus: 'verified',
            testVerifiedAt: '2026-12-25T07:45:00Z',
            prodStatus: 'pending',
            createdAt: '2026-12-25T07:20:00Z',
            updatedAt: '2026-12-25T07:50:00Z',
          },
          {
            id: 'rel-doc-230',
            trackId: 'trk-cb-02',
            version: 'v2.3.0',
            testStatus: 'verified',
            prodStatus: 'deployed',
            prodPreSnapshotState: 'first_deploy',
            prodDeployedAt: '2026-12-22T06:00:00Z',
            createdAt: '2026-12-22T05:00:00Z',
            updatedAt: '2026-12-22T06:00:00Z',
          },
        ],
      },
      // Track 3 (team-02): Failed prod deployment (Live v1.2.0 + Failed v1.2.1 -> rose highlight)
      {
        id: 'trk-risk-01',
        name: '企业级实时风控规则引擎与反欺诈决策流',
        teamId: 'team-02',
        teamName: twelveTeams[1].name,
        devSpaceId: 'sp-t02-dev',
        devSpaceName: twelveSpaces[3].name,
        prodSpaceId: 'sp-t02-prod',
        prodSpaceName: twelveSpaces[4].name,
        requireTestPass: false,
        autoFreezeProd: true,
        updatedAt: '2026-12-25T08:00:00Z',
        releases: [
          {
            id: 'rel-risk-121',
            trackId: 'trk-risk-01',
            version: 'v1.2.1',
            testStatus: 'pending',
            prodStatus: 'failed',
            createdAt: '2026-12-25T07:50:00Z',
            updatedAt: '2026-12-25T08:00:00Z',
          },
          {
            id: 'rel-risk-120',
            trackId: 'trk-risk-01',
            version: 'v1.2.0',
            testStatus: 'pending',
            prodStatus: 'deployed',
            prodPreSnapshotState: 'first_deploy',
            prodDeployedAt: '2026-12-21T06:00:00Z',
            createdAt: '2026-12-21T05:00:00Z',
            updatedAt: '2026-12-21T06:00:00Z',
          },
        ],
      },
    ];

    const attach12TeamMock = async (page, viewRole) => {
      await attachMockApi(page, { role: viewRole, mode: 'normal' });
      // Override /auth/me, /teams, /spaces, /release-tracks, /requests, /ai-kit/teams with 12-team data
      await page.route('**/api/v1/auth/me', (route) =>
        route.fulfill({
          json: {
            mode: 'control',
            version: 'v0.1.0-rc1',
            user:
              viewRole === 'lead'
                ? {
                    id: 'mem-wang',
                    username: 'wang.lead',
                    displayName: '王负责人',
                    role: 'lead',
                    teamId: 'team-01',
                    memberships: twelveTeams.map((tm) => ({ teamId: tm.id, teamName: tm.name, role: 'lead' })),
                  }
                : { id: 'mem-admin', username: 'admin', displayName: '平台管理员', role: 'admin' },
          },
        })
      );
      await page.route('**/api/v1/teams', (route) => route.fulfill({ json: { items: twelveTeams } }));
      await page.route('**/api/v1/spaces*', (route) => {
        const p = new URL(route.request().url()).pathname;
        if (p === '/api/v1/spaces') {
          return route.fulfill({ json: { items: twelveSpaces } });
        }
        return route.fallback();
      });
      await page.route('**/api/v1/release-tracks*', (route) => {
        if (new URL(route.request().url()).pathname !== '/api/v1/release-tracks') return route.fallback();
        return route.fulfill({ json: { items: multiVersionTracks } });
      });
      await page.route('**/api/v1/requests*', (route) =>
        route.fulfill({
          json: {
            items: [
              {
                id: 'req-cb-101',
                type: 'release_prod',
                status: 'pending',
                clusterId: 'cls-local',
                teamId: 'team-01',
                spaceId: 'sp-t01-prod',
                spaceName: twelveSpaces[2].name,
                trackId: 'trk-cb-01',
                trackName: multiVersionTracks[0].name,
                releaseId: 'rel-cb-101',
                releaseVersion: 'v1.0.1',
                username: 'wang.lead',
                reason: '申请上线 v1.0.1',
                createdAt: '2026-12-25T06:40:00Z',
              },
              {
                id: 'req-dev-pvc-202',
                type: 'storage',
                status: 'pending',
                clusterId: 'cls-local',
                teamId: 'team-01',
                spaceId: 'sp-t01-dev',
                spaceName: twelveSpaces[0].name,
                namespace: 'dev-cb-fulfillment',
                volumeName: 'cache-data',
                size: '10Gi',
                username: 'alice',
                reason: '开发环境缓存卷',
                createdAt: '2026-12-25T07:10:00Z',
              },
            ],
          },
        })
      );
      await page.route('**/api/v1/ai-kit/teams', (route) =>
        route.fulfill({
          json: {
            items: Object.fromEntries(
              twelveTeams.map((tm, i) => [tm.id, { teamId: tm.id, skillCount: (i % 4) + 2, mcpCount: 1 }])
            ),
          },
        })
      );
    };

    for (const vp of [
      { name: '375', width: 375, height: 812 },
      { name: '1440', width: 1440, height: 900 },
    ]) {
      // 6A. Team Lead with 12 long-named teams at 375px & 1440px
      const leadPage = await browser.newPage({ viewport: { width: vp.width, height: vp.height } });
      const leadErrs = [];
      leadPage.on('pageerror', (e) => leadErrs.push(e.message));
      await leadPage.addInitScript(() => {
        localStorage.setItem('kb_token', 'mock-12team-lead');
        localStorage.setItem('kb_lang', 'zh');
        localStorage.setItem('kb_theme', 'light');
      });
      await attach12TeamMock(leadPage, 'lead');
      await leadPage.goto(baseURL + '/#/overview');
      await leadPage.getByRole('heading', { name: '工作台', exact: true }).waitFor();
      await leadPage.getByRole('heading', { name: '发布通道', exact: true }).waitFor();

      // Single current-team <select> near page title with all 12 teams, zero duplicate team buttons below
      const teamSelect = leadPage.locator('select[aria-label="当前团队"]');
      assert.equal(await teamSelect.count(), 1, 'must render exactly one current-team select');
      assert.equal(await teamSelect.locator('option').count(), 12, 'team select must hold all 12 teams');
      const selectBox = await teamSelect.boundingBox();
      assert(
        selectBox && selectBox.y < 150 && selectBox.x >= 0 && selectBox.x + selectBox.width <= vp.width,
        `team select must sit near top title without overflow at ${vp.width}px: ${JSON.stringify(selectBox)}`
      );

      // Budget strip below must NOT render 12 team buttons
      const quotaSection = leadPage.locator('section').filter({ hasText: '团队配额' }).last();
      assert.equal(await quotaSection.locator('button').count(), 0, 'LeadTeamBudgetStrip must not repeat team buttons');

      // Cross-team todo scope attribution & role-gated action labels:
      // - Team Lead CANNOT approve production release (req-cb-101) -> must show 查看申请 + 待管理员审批, NOT 去处理
      // - Team Lead CAN approve non-prod dev storage in led team (req-dev-pvc-202) -> shows 去处理
      // - Team Lead ReleaseTracksSection pending-approval track -> must show 查看进度, NOT 处理审批
      const bandLoc = leadPage.locator('#kb-action-status-band');
      const bandTextBefore = await bandLoc.innerText();
      assert(bandTextBefore.includes('覆盖负责的 12 个团队'), 'ActionStatusBand must state 12-team scope');
      assert(bandTextBefore.includes('当前 ·'), 'Current team todo must be tagged 当前');
      assert(bandTextBefore.includes('其他 ·'), 'Cross-team todo must be tagged 其他');

      const prodReqLink = bandLoc.locator('a[href="#/approvals?q=req-cb-101"]');
      const prodReqText = await prodReqLink.innerText();
      assert(prodReqText.includes('查看申请'), `Lead prod release todo must say 查看申请, got: ${prodReqText}`);
      assert(prodReqText.includes('待管理员审批'), `Lead prod release todo must indicate 待管理员审批, got: ${prodReqText}`);
      assert(!prodReqText.includes('去处理'), 'Lead prod release todo must NEVER say 去处理');

      const devStorageLink = bandLoc.locator('a[href="#/approvals?q=req-dev-pvc-202"]');
      const devStorageText = await devStorageLink.innerText();
      assert(devStorageText.includes('去处理'), `Lead non-prod storage todo in led team must keep 去处理, got: ${devStorageText}`);

      const leadRelSection = leadPage
        .locator('section')
        .filter({ has: leadPage.getByRole('heading', { name: '发布通道', exact: true }) })
        .first();
      const leadRelText = await leadRelSection.innerText();
      assert(leadRelText.includes('查看进度'), 'Lead pending-approval release track must show 查看进度');
      assert(!leadRelText.includes('处理审批'), 'Lead pending-approval release track must NEVER show 处理审批');

      // At 375px, verify release track next-step action AND project space actions are visible inside 375px without horizontal scroll
      if (vp.width === 375) {
        const relAction = leadRelSection.getByRole('link', { name: '查看进度' }).first();
        const spSection = leadPage
          .locator('section')
          .filter({ has: leadPage.getByRole('heading', { name: '项目空间', exact: true }) })
          .first();
        const spGrantBtn = spSection.getByRole('button', { name: '发授权' }).first();
        const spOpenLink = spSection.getByRole('link', { name: '进入' }).first();
        await assertNoOverflowAndButtonsVisible(
          leadPage,
          [teamSelect, relAction, spGrantBtn, spOpenLink],
          `lead-12teams-375`
        );
      } else {
        const desktopRelAction = leadRelSection.getByRole('link', { name: '查看进度' }).first();
        await assertNoOverflowAndButtonsVisible(leadPage, [teamSelect, desktopRelAction], 'lead-12teams-1440');
      }

      await snap(leadPage, `14_lead_12teams_zh_light_${vp.name}.png`);
      if (vp.width === 375) {
        const relHeading = leadPage.getByRole('heading', { name: '发布通道', exact: true });
        await relHeading.scrollIntoViewIfNeeded();
        await snap(leadPage, '14b_lead_12teams_tracks_spaces_zh_light_375.png');
        const quotaHeading = leadPage.getByRole('heading', { name: '团队配额', exact: true });
        await quotaHeading.scrollIntoViewIfNeeded();
        await snap(leadPage, '14c_lead_12teams_quota_zh_light_375.png');
        await leadPage.locator('main').evaluate((el) => { el.scrollTop = 0; });
      }

      // Switch to team-02 (failed prod release track) and verify scope re-attribution
      await teamSelect.selectOption('team-02');
      await leadPage.getByText('生产发布失败').first().waitFor();
      const bandTextAfter = await leadPage.locator('#kb-action-status-band').innerText();
      assert(
        bandTextAfter.includes('其他 · 跨境电商全球履约'),
        'switching to team-02 must re-label team-01 pending approval as 其他 (other team)'
      );
      if (vp.width === 375) {
        await snap(leadPage, '15_lead_12teams_switched_zh_light_375.png', true);
      }

      // Switch to English on BOTH 375px and 1440px via live EN button and verify Lead EN wording (View status / View request / Awaiting admin vs Review for dev storage) + authorized read-only navigation
      await teamSelect.selectOption('team-01');
      await leadPage.getByRole('button', { name: 'EN' }).click();
      await leadPage.getByRole('heading', { name: 'Overview', exact: true }).waitFor();
      await leadPage.getByRole('heading', { name: 'Release tracks', exact: true }).waitFor();

      const enBand = leadPage.locator('#kb-action-status-band');
      const enProdTodo = await enBand.locator('a[href="#/approvals?q=req-cb-101"]').innerText();
      assert(enProdTodo.includes('View request'), `EN Lead prod todo must say View request, got: ${enProdTodo}`);
      assert(enProdTodo.includes('Awaiting admin'), `EN Lead prod todo must say Awaiting admin, got: ${enProdTodo}`);
      assert(!enProdTodo.includes('Review'), 'EN Lead prod todo must NEVER say Review');

      const enDevTodo = await enBand.locator('a[href="#/approvals?q=req-dev-pvc-202"]').innerText();
      assert(enDevTodo.includes('Review'), `EN Lead dev storage todo must keep Review, got: ${enDevTodo}`);

      const enLeadRel = leadPage
        .locator('section')
        .filter({ has: leadPage.getByRole('heading', { name: 'Release tracks', exact: true }) })
        .first();
      const enLeadRelText = await enLeadRel.innerText();
      assert(enLeadRelText.includes('View status'), 'EN Lead pending-approval track must show View status');
      assert(!enLeadRelText.includes('Review'), 'EN Lead pending-approval track must NEVER show Review');
      await snap(leadPage, `21_lead_12teams_en_light_${vp.name}.png`);
      if (vp.width === 375) {
        await leadPage.getByRole('heading', { name: 'Release tracks', exact: true }).scrollIntoViewIfNeeded();
        await snap(leadPage, '21b_lead_12teams_tracks_en_light_375.png');
        await leadPage.locator('main').evaluate((el) => { el.scrollTop = 0; });
      }

      // Verify clicking View request navigates to authorized read-only request detail (no Approve button for prod release)
      await enBand.locator('a[href="#/approvals?q=req-cb-101"]').click();
      await leadPage.getByText('v1.0.1').first().waitFor();
      assert.equal(
        await leadPage.getByRole('button', { name: 'Review' }).count(),
        0,
        'Team Lead must NOT get an approval button on prod release request in ApprovalsView'
      );

      // Verify clicking View status navigates to authorized release track progress detail (no Approve button for prod release)
      await leadPage.evaluate(() => {
        window.location.hash = '#/overview';
      });
      await leadPage.getByRole('heading', { name: 'Release tracks', exact: true }).waitFor();
      await enLeadRel.getByRole('link', { name: 'View status' }).first().click();
      await leadPage.getByText('In review v1.0.1').waitFor();
      assert.equal(
        await leadPage.getByRole('button', { name: /Approve v1\.0\.1/ }).count(),
        0,
        'Team Lead must NOT get an Approve button on prod stage in ReleasesView'
      );

      assert.deepEqual(leadErrs, []);
      await leadPage.close();
      totalChecks++;

      // 6B. Platform Admin with 12 long-named teams & multi-version tracks at 375px & 1440px
      const adminPage = await browser.newPage({ viewport: { width: vp.width, height: vp.height } });
      const adminErrs = [];
      adminPage.on('pageerror', (e) => adminErrs.push(e.message));
      await adminPage.addInitScript(() => {
        localStorage.setItem('kb_token', 'mock-12team-admin');
        localStorage.setItem('kb_lang', 'zh');
        localStorage.setItem('kb_theme', 'light');
      });
      await attach12TeamMock(adminPage, 'admin');
      await adminPage.goto(baseURL + '/#/overview');
      await adminPage.getByRole('heading', { name: '工作台', exact: true }).waitFor();
      await adminPage.getByRole('heading', { name: '发布通道', exact: true }).waitFor();

      const adminRelSection = adminPage
        .locator('section')
        .filter({ has: adminPage.getByRole('heading', { name: '发布通道', exact: true }) })
        .first();
      const adminRelText = await adminRelSection.innerText();
      assert(adminRelText.includes('v1.0.0'), 'missing live v1.0.0');
      assert(adminRelText.includes('待生产审批'), 'missing pending approval stage');
      assert(adminRelText.includes('另有候选 v1.0.2（测试待验收）'), 'missing newer candidate distinction');
      assert(adminRelText.includes('测试已验收 · 待发生产'), 'missing neutral verified candidate stage');
      assert(adminRelText.includes('生产发布失败'), 'missing failed prod release stage');

      const adminProdTodo = await adminPage
        .locator('#kb-action-status-band a[href="#/approvals?q=req-cb-101"]')
        .innerText();
      assert(adminProdTodo.includes('去处理'), 'Platform Admin prod release todo must keep 去处理');
      assert(!adminProdTodo.includes('查看申请'), 'Platform Admin prod release todo must not say 查看申请');

      const refreshBtn = adminPage.locator('main').getByRole('button', { name: '刷新' });
      const adminRelAction = adminRelSection.getByRole('link', { name: '处理审批' }).first();
      await assertNoOverflowAndButtonsVisible(
        adminPage,
        [refreshBtn, adminRelAction],
        `admin-12teams-${vp.name}`
      );
      await snap(adminPage, `16_admin_12teams_zh_light_${vp.name}.png`);
      if (vp.width === 375) {
        await adminPage.getByRole('heading', { name: '发布通道', exact: true }).scrollIntoViewIfNeeded();
        await snap(adminPage, '16b_admin_12teams_tracks_teams_zh_light_375.png');
        await adminPage.locator('main').evaluate((el) => { el.scrollTop = 0; });
      }

      // Switch Admin to EN and verify Admin retains Review on both prod release todo and pending-approval track
      await adminPage.getByRole('button', { name: 'EN' }).click();
      await adminPage.getByRole('heading', { name: 'Release tracks', exact: true }).waitFor();
      const adminEnProdTodo = await adminPage
        .locator('#kb-action-status-band a[href="#/approvals?q=req-cb-101"]')
        .innerText();
      assert(adminEnProdTodo.includes('Review'), 'EN Admin prod release todo must retain Review');
      const adminEnRelSection = adminPage
        .locator('section')
        .filter({ has: adminPage.getByRole('heading', { name: 'Release tracks', exact: true }) })
        .first();
      assert((await adminEnRelSection.innerText()).includes('Review'), 'EN Admin pending-approval track must retain Review');

      assert.deepEqual(adminErrs, []);
      await adminPage.close();
      totalChecks++;
    }
  }

  // 7. Team AI Kit Preview / Copy / ZIP Download Parity, External Credential Isolation, Read-Failure & Zero-Config
  {
    const crc32Buf = (buf) => {
      let c = 0xffffffff;
      for (let i = 0; i < buf.length; i++) {
        c ^= buf[i];
        for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
      }
      return (c ^ 0xffffffff) >>> 0;
    };
    const buildZipBuffer = (files) => {
      const localParts = [];
      const centralParts = [];
      let offset = 0;
      for (const [name, content] of Object.entries(files)) {
        const nameBuf = Buffer.from(name, 'utf8');
        const rawBuf = Buffer.from(content, 'utf8');
        const compBuf = deflateRawSync(rawBuf);
        const sum = crc32Buf(rawBuf);
        const localHdr = Buffer.alloc(30);
        localHdr.writeUInt32LE(0x04034b50, 0);
        localHdr.writeUInt16LE(20, 4);
        localHdr.writeUInt16LE(8, 8);
        localHdr.writeUInt32LE(sum, 14);
        localHdr.writeUInt32LE(compBuf.length, 18);
        localHdr.writeUInt32LE(rawBuf.length, 22);
        localHdr.writeUInt16LE(nameBuf.length, 26);
        localParts.push(localHdr, nameBuf, compBuf);

        const centralHdr = Buffer.alloc(46);
        centralHdr.writeUInt32LE(0x02014b50, 0);
        centralHdr.writeUInt16LE(20, 4);
        centralHdr.writeUInt16LE(20, 6);
        centralHdr.writeUInt16LE(8, 10);
        centralHdr.writeUInt32LE(sum, 16);
        centralHdr.writeUInt32LE(compBuf.length, 20);
        centralHdr.writeUInt32LE(rawBuf.length, 24);
        centralHdr.writeUInt16LE(nameBuf.length, 28);
        centralHdr.writeUInt32LE(offset, 42);
        centralParts.push(centralHdr, nameBuf);
        offset += localHdr.length + nameBuf.length + compBuf.length;
      }
      const centralBuf = Buffer.concat(centralParts);
      const count = Object.keys(files).length;
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(count, 8);
      eocd.writeUInt16LE(count, 10);
      eocd.writeUInt32LE(centralBuf.length, 12);
      eocd.writeUInt32LE(offset, 16);
      return Buffer.concat([...localParts, centralBuf, eocd]);
    };
    const parseZipBuffer = (zipBuf) => {
      const out = {};
      let pos = 0;
      while (pos + 30 <= zipBuf.length && zipBuf.readUInt32LE(pos) === 0x04034b50) {
        const method = zipBuf.readUInt16LE(pos + 8);
        const compSize = zipBuf.readUInt32LE(pos + 18);
        const nameLen = zipBuf.readUInt16LE(pos + 26);
        const extraLen = zipBuf.readUInt16LE(pos + 28);
        const name = zipBuf.subarray(pos + 30, pos + 30 + nameLen).toString('utf8');
        const dataStart = pos + 30 + nameLen + extraLen;
        const compData = zipBuf.subarray(dataStart, dataStart + compSize);
        out[name] = (method === 8 ? inflateRawSync(compData) : compData).toString('utf8');
        pos = dataStart + compSize;
      }
      return out;
    };
    const readDownloadZip = async (download) => {
      const stream = await download.createReadStream();
      const chunks = [];
      for await (const ch of stream) chunks.push(ch);
      return parseZipBuffer(Buffer.concat(chunks));
    };

    const installClipboardSpy = async (page) => {
      await page.addInitScript(() => {
        window.__copiedHistory = [];
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            writeText: async (txt) => {
              window.__copiedHistory.push(txt);
              window.__lastCopied = txt;
            },
            readText: async () => window.__lastCopied || '',
          },
        });
      });
    };

    const syntheticBuiltinMarker = 'SYNTHETIC_SPACE_AUTH_MARKER';
    const extMcps = [
      {
        id: 'mcp-loki',
        slug: 'loki-logs',
        name: 'Loki 只读日志',
        description: '合成外部日志查询服务',
        scope: 'team',
        teamId: 'order-team',
        transport: 'http',
        url: 'https://loki-mcp.synthetic.invalid/mcp',
        authMode: 'env_bearer',
        envKeys: [{ name: 'LOKI_READ_VAR', description: '合成日志只读变量', required: true }],
        enabled: true,
        createdAt: '2026-12-20T00:00:00Z',
        updatedAt: '2026-12-20T00:00:00Z',
      },
      {
        id: 'mcp-pg',
        slug: 'pg-schema',
        name: 'Postgres 只读元数据',
        description: '合成本地 Stdio 元数据服务',
        scope: 'team',
        teamId: 'order-team',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@synthetic/mcp-pg'],
        authMode: 'none',
        envKeys: [{ name: 'PG_READ_DSN', description: '合成只读连接串变量', required: true }],
        enabled: true,
        createdAt: '2026-12-20T00:00:00Z',
        updatedAt: '2026-12-20T00:00:00Z',
      },
    ];

    const makeMcpTemplate = (includeBuiltin, mcps) => {
      const mcpServers = {};
      if (includeBuiltin) {
        mcpServers.kubeberth = {
          type: 'http',
          url: `${baseURL}/mcp`,
          headers: { Authorization: 'Bearer ${KB_TOKEN}' },
          _meta: {
            managedBy: 'kubeberth',
            note: 'KubeBerth built-in governed MCP (scoped to space RBAC & guardrails)',
          },
        };
      }
      for (const s of mcps) {
        if (s.transport === 'stdio') {
          mcpServers[s.slug] = {
            command: s.command,
            args: s.args,
            env: Object.fromEntries((s.envKeys || []).map((e) => [e.name, `\${${e.name}}`])),
            _meta: {
              managedBy: 'external',
              name: s.name,
              note: 'External MCP cataloged by team; authentication and permissions are enforced by the target MCP server.',
            },
          };
        } else {
          mcpServers[s.slug] = {
            type: s.transport,
            url: s.url,
            headers: { Authorization: `Bearer \${${s.envKeys[0].name}}` },
            _meta: {
              managedBy: 'external',
              name: s.name,
              note: 'External MCP cataloged by team; authentication and permissions are enforced by the target MCP server.',
            },
          };
        }
      }
      return JSON.stringify({ mcpServers }, null, 2);
    };

    const makePackPayload = ({ includeBuiltin, skills, mcps, kitHash }) => {
      const mcpTemplateJson = makeMcpTemplate(includeBuiltin, mcps);
      const mcpSlugs = [...(includeBuiltin ? ['kubeberth'] : []), ...mcps.map((m) => m.slug)];
      const zipFiles = {
        'README.md': '# Synthetic Pack\n',
        'manifest.json': JSON.stringify({ format: 'kubeberth-ai-kit/v1', kitHash, skills: skills.map((s) => s.slug), mcps: mcpSlugs }, null, 2),
        'kubeconfig.yaml': 'apiVersion: v1\nkind: Config\n',
        'SKILL.md': '# Synthetic Space Skill\n',
        'SKILL.en.md': '# Synthetic Space Skill\n',
        'mcp/mcp.template.json': mcpTemplateJson,
      };
      for (const sk of skills) zipFiles[`skills/${sk.slug}/SKILL.md`] = sk.content;
      const aiAccessPackB64 = buildZipBuffer(zipFiles).toString('base64');
      return {
        token: {
          id: 'tok-syn-1',
          name: 'alice-order-dev',
          username: 'alice',
          displayName: '李开发',
          memberId: 'mem-alice',
          teamId: 'order-team',
          clusterId: 'cls-local',
          clusterName: 'host-cluster',
          spaceId: 'sp-order-dev',
          spaceName: '订单中心-开发',
          namespace: 'dev-order',
          tokenPrefix: 'syn-prefix',
          permissions: { preset: 'deploy', allowWrite: true, allowDelete: true, allowPortForward: true, allowExec: false, allowSecrets: false },
          revoked: false,
          expiresAt: '2027-03-01T00:00:00Z',
          createdAt: '2026-12-25T00:00:00Z',
        },
        rawToken: syntheticBuiltinMarker,
        kubeconfigYaml: 'apiVersion: v1\nkind: Config\n',
        skillMd: '# Synthetic Space Skill\n',
        skillMdEn: '# Synthetic Space Skill\n',
        aiAccessPackB64,
        openApiUrl: `${baseURL}/openapi/v1`,
        mcpUrl: `${baseURL}/mcp`,
        aiKit: {
          teamId: 'order-team',
          teamName: '订单业务组',
          kitHash,
          includeBuiltinMcp: includeBuiltin,
          skillCount: skills.length,
          mcpCount: mcpSlugs.length,
          skillSlugs: skills.map((s) => s.slug),
          mcpSlugs,
        },
        mcpTemplateJson,
      };
    };

    // 7A. Normal bundle (built-in MCP ON + 2 external MCPs): Preview, Copy, Portal Rules Sync ZIP & Space Pack ZIP match 100%, zero credential propagation to external services
    {
      const skills = [
        {
          id: 'sk-syn-1',
          slug: 'go-idempotency',
          name: 'Go 幂等接口规范',
          description: '合成后端规范样例',
          category: 'backend',
          version: '1.0.0',
          scope: 'team',
          teamId: 'order-team',
          sourceType: 'manual',
          content: '# Go Idempotency\n',
          enabled: true,
          createdAt: '2026-12-20T00:00:00Z',
          updatedAt: '2026-12-20T00:00:00Z',
        },
      ];
      const pack = makePackPayload({ includeBuiltin: true, skills, mcps: extMcps, kitHash: 'synhash11223344' });
      const rulesZipBuf = buildZipBuffer({
        'README.md': '# Synthetic Rules Sync\n',
        'manifest.json': JSON.stringify({ format: 'kubeberth-ai-kit-sync/v1', kitHash: 'synhash11223344' }),
        'mcp/mcp.template.json': pack.mcpTemplateJson,
        'skills/go-idempotency/SKILL.md': '# Go Idempotency\n',
      });

      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      const errs = [];
      page.on('pageerror', (e) => errs.push(e.message));
      page.on('dialog', (d) => d.accept());
      await installClipboardSpy(page);
      await page.addInitScript(() => {
        localStorage.setItem('kb_token', 'mock-session-admin');
        localStorage.setItem('kb_lang', 'zh');
        localStorage.setItem('kb_theme', 'light');
      });
      await attachMockApi(page, { role: 'admin', mode: 'normal' });
      await page.route('**/api/v1/ai-kit/skills', (r) => r.fulfill({ json: { items: skills } }));
      await page.route('**/api/v1/ai-kit/mcps', (r) => r.fulfill({ json: { items: extMcps } }));
      await page.route('**/api/v1/ai-kit/teams', (r) =>
        r.fulfill({ json: { items: { 'order-team': pack.aiKit, default: { teamId: 'default', skillCount: 0, mcpCount: 1, includeBuiltinMcp: true, skillSlugs: [], mcpSlugs: ['kubeberth'] } } } })
      );
      await page.route('**/api/v1/teams/order-team/ai-kit', (r) =>
        r.fulfill({
          json: {
            teamId: 'order-team',
            teamName: '订单业务组',
            skillIds: ['sk-syn-1'],
            mcpIds: ['mcp-loki', 'mcp-pg'],
            includeBuiltinMcp: true,
            kitHash: pack.aiKit.kitHash,
            summary: pack.aiKit,
            skills,
            mcps: extMcps,
            mcpTemplateJson: pack.mcpTemplateJson,
            canEdit: true,
          },
        })
      );
      await page.route('**/api/v1/teams/order-team/ai-kit/preview', (r) =>
        r.fulfill({
          json: {
            teamId: 'order-team',
            teamName: '订单业务组',
            kitHash: pack.aiKit.kitHash,
            summary: pack.aiKit,
            files: ['README.md', 'manifest.json', 'kubeconfig.yaml (私有凭据 · 仅随授权签发)', 'skills/go-idempotency/SKILL.md', 'mcp/mcp.template.json'],
            mcpTemplateJson: pack.mcpTemplateJson,
            clientsGuideMd: '# Guide\n',
          },
        })
      );
      await page.route('**/api/v1/tokens/*/rotate', (r) => r.fulfill({ json: pack }));
      await page.route('**/api/v1/portal/ai-kit', (r) =>
        r.fulfill({
          json: {
            items: [
              {
                teamId: 'order-team',
                teamName: '订单业务组',
                kitHash: pack.aiKit.kitHash,
                includeBuiltinMcp: true,
                summary: pack.aiKit,
                skills,
                mcps: extMcps,
                mcpTemplateJson: pack.mcpTemplateJson,
                syncDownloadPath: '/api/v1/portal/teams/order-team/ai-kit.zip',
              },
            ],
          },
        })
      );
      await page.route('**/api/v1/portal/teams/order-team/ai-kit.zip', (r) =>
        r.fulfill({ status: 200, contentType: 'application/zip', body: rulesZipBuf })
      );
      await page.route('**/api/v1/portal/tokens/*/renew', (r) => r.fulfill({ json: pack }));

      // 1) TeamAIKitTab: verify Preview Bundle & Copy Template + External MCP registration blocks ${KB_TOKEN}
      await page.goto(baseURL + '/#/teams/aikit?team=order-team');
      await page.getByText('已绑 1 个规范 Skill').waitFor();
      await page.getByText('3 个 MCP（含内置 KubeBerth）').waitFor();

      await page.getByRole('button', { name: '预览接入包' }).click();
      await page.getByText('内置 KubeBerth MCP：已随包启用').waitFor();
      await page.getByRole('button', { name: '复制模板' }).click();
      const previewCopiedTpl = JSON.parse(await page.evaluate(() => window.__lastCopied));
      assert.deepEqual(Object.keys(previewCopiedTpl.mcpServers), ['kubeberth', 'loki-logs', 'pg-schema']);
      await snap(page, '17_aikit_preview_bundle_normal_zh_light_1440.png');
      await page.keyboard.press('Escape');

      // Verify external MCP registration modal does NOT offer kubeberth_token and blocks ${KB_TOKEN}
      await page.getByRole('button', { name: /MCP 目录/ }).click();
      await page.getByRole('button', { name: '登记外部 MCP' }).click();
      const authOptions = await page.locator('form select').last().locator('option').allInnerTexts();
      assert(!authOptions.some((t) => t.includes('复用 KubeBerth')), 'external MCP form must not offer built-in token reuse');

      // 2) PortalView: verify Portal Rules Sync ZIP, Copy MCP Template, and Renewed Space Pack Copy vs Downloaded Space ZIP
      await page.goto(baseURL + '/#/portal');
      await page.getByText('团队 AI 规范与工具（Skill & MCP）').waitFor();
      await page.getByRole('button', { name: '复制零明文 MCP 模板' }).click();
      const portalCopiedTpl = JSON.parse(await page.evaluate(() => window.__lastCopied));
      assert.deepEqual(portalCopiedTpl, previewCopiedTpl, 'Portal copied template must match TeamAIKitTab preview template');

      const [rulesDownload] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', { name: '下载纯规则同步包 (.zip)' }).click(),
      ]);
      const rulesZipEntries = await readDownloadZip(rulesDownload);
      assert.deepEqual(
        JSON.parse(rulesZipEntries['mcp/mcp.template.json']),
        portalCopiedTpl,
        'Portal rules sync ZIP mcp/mcp.template.json must match copied template'
      );

      // Renew space grant -> open AccessPackIssuedModal -> compare Copy Full MCP Config & Copy Template against Downloaded Full ZIP
      await page.getByRole('button', { name: '续期并更换接入包' }).first().click();
      await page.getByText('已随包装配团队 AI 能力包：1 个规范 Skill + 3 个 MCP').waitFor();

      const [fullPackDownload] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', { name: '下载完整接入包 (.zip)' }).click(),
      ]);
      const fullZipEntries = await readDownloadZip(fullPackDownload);
      const zipTplParsed = JSON.parse(fullZipEntries['mcp/mcp.template.json']);
      assert.deepEqual(zipTplParsed, previewCopiedTpl, 'Downloaded full ZIP mcp/mcp.template.json must match preview');

      await page.getByRole('button', { name: '① 复制完整 MCP 配置（仅内置项含凭据）' }).click();
      const fullMcpCopied = JSON.parse(await page.evaluate(() => window.__lastCopied));
      assert.deepEqual(
        Object.keys(fullMcpCopied.mcpServers),
        Object.keys(zipTplParsed.mcpServers),
        'Copied MCP config server list must match downloaded ZIP template'
      );
      assert.equal(fullMcpCopied.mcpServers.kubeberth.url, `${baseURL}/mcp`);
      assert.equal(fullMcpCopied.mcpServers.kubeberth.headers.Authorization, `Bearer ${syntheticBuiltinMarker}`);
      assert.equal(fullMcpCopied.mcpServers['loki-logs'].headers.Authorization, 'Bearer ${LOKI_READ_VAR}');
      assert.equal(fullMcpCopied.mcpServers['pg-schema'].env.PG_READ_DSN, '${PG_READ_DSN}');
      assert(!JSON.stringify(fullMcpCopied.mcpServers['loki-logs']).includes(syntheticBuiltinMarker));
      assert(!JSON.stringify(fullMcpCopied.mcpServers['pg-schema']).includes(syntheticBuiltinMarker));
      await snap(page, '18_portal_pack_modal_normal_zh_light_1440.png');

      assert.deepEqual(errs, []);
      await page.close();
      totalChecks++;
    }

    // 7B. Built-in MCP Switch OFF (includeBuiltinMcp = false + external loki-logs): Copy & Download both omit kubeberth & built-in credential
    {
      const onlyLoki = [extMcps[0]];
      const packNoBuiltin = makePackPayload({ includeBuiltin: false, skills: [], mcps: onlyLoki, kitHash: 'nobuiltin889900' });

      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      const errs = [];
      page.on('pageerror', (e) => errs.push(e.message));
      page.on('dialog', (d) => d.accept());
      await installClipboardSpy(page);
      await page.addInitScript(() => {
        localStorage.setItem('kb_token', 'mock-session-dev');
        localStorage.setItem('kb_lang', 'zh');
        localStorage.setItem('kb_theme', 'light');
      });
      await attachMockApi(page, { role: 'dev', mode: 'normal' });
      await page.route('**/api/v1/portal/ai-kit', (r) =>
        r.fulfill({
          json: {
            items: [
              {
                teamId: 'order-team',
                teamName: '订单业务组',
                kitHash: packNoBuiltin.aiKit.kitHash,
                includeBuiltinMcp: false,
                summary: packNoBuiltin.aiKit,
                skills: [],
                mcps: onlyLoki,
                mcpTemplateJson: packNoBuiltin.mcpTemplateJson,
                syncDownloadPath: '/api/v1/portal/teams/order-team/ai-kit.zip',
              },
            ],
          },
        })
      );
      await page.route('**/api/v1/portal/tokens/*/renew', (r) => r.fulfill({ json: packNoBuiltin }));

      await page.goto(baseURL + '/#/portal');
      await page.getByText('loki-logs (http)').waitFor();
      const kitCardText = await page.locator('main').innerText();
      assert(!kitCardText.includes('kubeberth (内置受控)'), 'Portal must not show built-in MCP badge when disabled');

      await page.getByRole('button', { name: '续期并更换接入包' }).first().click();
      const extCopyBtn = page.getByRole('button', { name: '① 复制团队外部 MCP 模板（不含内置 MCP）' });
      await extCopyBtn.waitFor();
      await extCopyBtn.click();
      const copiedNoBuiltinRaw = await page.evaluate(() => window.__lastCopied);
      const copiedNoBuiltin = JSON.parse(copiedNoBuiltinRaw);
      assert.deepEqual(Object.keys(copiedNoBuiltin.mcpServers), ['loki-logs']);
      assert(!copiedNoBuiltinRaw.includes(syntheticBuiltinMarker), 'must never include built-in auth marker when built-in MCP is off');

      assert.deepEqual(errs, []);
      await page.close();
      totalChecks++;
    }

    // 7C. AI Kit Read Failure: TeamAIKitTab, TeamsAccessView & PortalView NEVER display fake 0 Skill, 1 MCP, or 暂无 Skill
    {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      const errs = [];
      page.on('pageerror', (e) => errs.push(e.message));
      await page.addInitScript(() => {
        localStorage.setItem('kb_token', 'mock-session-admin');
        localStorage.setItem('kb_lang', 'zh');
        localStorage.setItem('kb_theme', 'light');
      });
      await attachMockApi(page, { role: 'admin', mode: 'normal' });
      await page.route('**/api/v1/ai-kit/teams', (r) => r.fulfill({ status: 503, json: { error: 'ai kit store unavailable' } }));
      await page.route('**/api/v1/ai-kit/skills', (r) => r.fulfill({ status: 503, json: { error: 'skills unavailable' } }));
      await page.route('**/api/v1/ai-kit/mcps', (r) => r.fulfill({ status: 503, json: { error: 'mcps unavailable' } }));
      await page.route('**/api/v1/teams/*/ai-kit', (r) => r.fulfill({ status: 503, json: { error: 'team ai kit unavailable' } }));
      await page.route('**/api/v1/portal/ai-kit', (r) => r.fulfill({ status: 503, json: { error: 'portal ai kit unavailable' } }));

      // Check TeamsAccessView row + TeamAIKitTab drill-down
      await page.goto(baseURL + '/#/teams');
      await page.getByRole('button', { name: '读取失败' }).first().waitFor();
      const teamsTableText = await page.locator('table').first().innerText();
      assert(!teamsTableText.includes('0 Skill'), 'TeamsAccessView failure must not render 0 Skill');
      assert(!teamsTableText.includes('1 MCP'), 'TeamsAccessView failure must not render 1 MCP');

      await page.getByRole('button', { name: '读取失败' }).first().click();
      await page.getByText('能力包配置读取失败（当前绑定状态未知）').waitFor();
      await page.getByText('未能读取团队 AI 能力包与 Skill 规范库').waitFor();
      const aikitFailText = await page.locator('main').innerText();
      for (const forbidden of ['0 个规范 Skill', '0 Skill', '1 个 MCP', '1 MCP', '暂无 Skill', 'Skill 规范库 (0)', 'MCP 目录 (1)']) {
        assert(!aikitFailText.includes(forbidden), `TeamAIKitTab failure must NOT show fake "${forbidden}"`);
      }
      await snap(page, '19_aikit_load_failure_zh_light_1440.png');

      // Check PortalView under AI Kit failure
      await page.goto(baseURL + '/#/portal');
      await page.getByText('团队 AI 规范与工具配置读取失败').waitFor();
      const portalFailText = await page.locator('main').innerText();
      for (const forbidden of ['0 个规范 Skill', '0 Skill', '1 个 MCP', '1 MCP', '暂无 Skill']) {
        assert(!portalFailText.includes(forbidden), `PortalView AI Kit failure must NOT show fake "${forbidden}"`);
      }

      assert.deepEqual(errs, []);
      await page.close();
      totalChecks++;
    }

    // 7D. Zero-Config Team (0 Skills, includeBuiltinMcp = false, 0 External MCPs): Honest 0 counts & empty MCP bundle guidance
    {
      const packZero = makePackPayload({ includeBuiltin: false, skills: [], mcps: [], kitHash: 'zerocfg00001111' });
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      const errs = [];
      page.on('pageerror', (e) => errs.push(e.message));
      page.on('dialog', (d) => d.accept());
      await installClipboardSpy(page);
      await page.addInitScript(() => {
        localStorage.setItem('kb_token', 'mock-session-admin');
        localStorage.setItem('kb_lang', 'zh');
        localStorage.setItem('kb_theme', 'light');
      });
      await attachMockApi(page, { role: 'admin', mode: 'normal' });
      await page.route('**/api/v1/ai-kit/teams', (r) =>
        r.fulfill({ json: { items: { 'order-team': packZero.aiKit, default: packZero.aiKit } } })
      );
      await page.route('**/api/v1/teams/order-team/ai-kit', (r) =>
        r.fulfill({
          json: {
            teamId: 'order-team',
            teamName: '订单业务组',
            skillIds: [],
            mcpIds: [],
            includeBuiltinMcp: false,
            kitHash: packZero.aiKit.kitHash,
            summary: packZero.aiKit,
            skills: [],
            mcps: [],
            mcpTemplateJson: packZero.mcpTemplateJson,
            canEdit: true,
          },
        })
      );
      await page.route('**/api/v1/portal/ai-kit', (r) =>
        r.fulfill({
          json: {
            items: [
              {
                teamId: 'order-team',
                teamName: '订单业务组',
                kitHash: packZero.aiKit.kitHash,
                includeBuiltinMcp: false,
                summary: packZero.aiKit,
                skills: [],
                mcps: [],
                mcpTemplateJson: packZero.mcpTemplateJson,
                syncDownloadPath: '/api/v1/portal/teams/order-team/ai-kit.zip',
              },
            ],
          },
        })
      );
      await page.route('**/api/v1/portal/tokens/*/renew', (r) => r.fulfill({ json: packZero }));

      await page.goto(baseURL + '/#/teams/aikit?team=order-team');
      await page.getByText('已绑 0 个规范 Skill').waitFor();
      await page.getByText('0 个随包 MCP（未启用内置与外部 MCP）').waitFor();

      await page.goto(baseURL + '/#/portal');
      await page.getByText('未启用（内置已关闭 · 0 外部 MCP）').waitFor();
      await page.getByRole('button', { name: '续期并更换接入包' }).first().click();
      await page.getByText('当前团队为零配置状态（0 规范 Skill · 内置与外部 MCP 均未启用）').waitFor();
      assert.equal(
        await page.getByRole('button', { name: /复制.*MCP 配置（.*凭据）/ }).count(),
        0,
        'zero-MCP pack must not offer a misleading credentialed MCP copy button'
      );
      await snap(page, '20_portal_zero_config_pack_zh_light_1440.png');

      assert.deepEqual(errs, []);
      await page.close();
      totalChecks++;
    }
  }

  console.log(
    `Passed ${totalChecks} isolated console & portal regression combinations (Login, Member 403 Directory Guard, Invite Join, Team Skill & MCP Drill-Down, Admin/Lead Workbench ordering, Live vs Pending-Approval separation, 24h Audit consistency, Failure/Empty/Zero honesty, Desktop & 390px Mobile, Light & Dark, ZH & EN).`
  );
} finally {
  await browser.close();
  server.close();
}
