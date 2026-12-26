// Explicit Playwright browser regression suite for SpacesView, ReleasesView, ReleaseHistory,
// RolloutMonitorPanel, ApprovalsView, and AuditView.
// Uses Playwright in-process route fulfillment (http://kb.local) with zero TCP ports and zero live cluster access,
// reading compiled static assets from KB_DIST_DIR (defaulting to ../dist).
import test from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const { chromium } = await (process.env.PLAYWRIGHT_MODULE_PATH
  ? import(pathToFileURL(process.env.PLAYWRIGHT_MODULE_PATH).href)
  : import('playwright'));

const distDir = process.env.KB_DIST_DIR || fileURLToPath(new URL('../dist', import.meta.url));
await access(join(distDir, 'index.html'));

const ORIGIN = 'http://kb.local';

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

async function serveStaticFromDist(route) {
  const reqUrl = new URL(route.request().url());
  const urlPath = decodeURIComponent(reqUrl.pathname || '/');
  const rel = normalize(urlPath).replace(/^(\.\.(\/|\\|$))+/, '').replace(/^\/+/, '');
  let filePath = join(distDir, !rel ? 'index.html' : rel);
  let data;
  try {
    data = await readFile(filePath);
  } catch {
    if (!extname(rel)) {
      filePath = join(distDir, 'index.html');
      data = await readFile(filePath);
    } else {
      await route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not found' });
      return;
    }
  }
  await route.fulfill({
    status: 200,
    contentType: MIME[extname(filePath).toLowerCase()] || 'application/octet-stream',
    body: data,
  });
}

function createFixture() {
  const clusters = [
    {
      id: 'cls-local',
      name: 'host-cluster',
      env: 'dev',
      status: 'connected',
      k8sVersion: 'v1.31.2',
      poolConfig: {
        gatewayPlugin: 'envoy-gateway',
        baseDomain: 'apps.local',
        approvalPolicy: { autoApproveStorageMaxGi: 10, autoApproveDevHttpRoute: true, defaultLeaseHours: 24 },
      },
    },
  ];
  const teams = [
    {
      id: 'order-team',
      name: '订单业务组',
      description: '订单核心交易链路',
      quota: { cpuLimit: '16', memoryLimit: '32Gi', storageLimit: '200Gi', maxPods: 80, maxSpaces: 6 },
    },
    {
      id: 'pay-team',
      name: '支付结算组',
      description: '支付清结算服务',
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
      clusterEnv: 'test',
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
    {
      id: 'sp-legacy-prod',
      name: '存量风控-生产',
      namespace: 'prod-legacy',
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
      createdAt: '2026-12-22T04:00:00Z',
    },
  ];

  // Track 1: Live v1.0.0 + Failed v1.0.1 + Pending Approval v1.0.2 + Newer Test Candidate v1.0.3
  // Track 2: First-time production release pending approval v0.1.0 (no live version yet, empty prod namespace)
  const tracks = [
    {
      id: 'trk-order',
      name: '订单中心',
      description: '订单主链路发布通道',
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
      createdBy: 'admin',
      createdAt: '2026-12-20T05:00:00Z',
      updatedAt: '2026-12-25T08:00:00Z',
      releases: [
        {
          id: 'rel-103',
          trackId: 'trk-order',
          version: 'v1.0.3',
          notes: '开发切出的更新候选版本',
          hasMigration: false,
          currentStage: 'test',
          testStatus: 'deployed',
          prodStatus: 'pending',
          createdBy: 'alice',
          createdAt: '2026-12-25T08:00:00Z',
          updatedAt: '2026-12-25T08:10:00Z',
        },
        {
          id: 'rel-102',
          trackId: 'trk-order',
          version: 'v1.0.2',
          notes: '修复连接池泄漏并提升生产副本至 3',
          hasMigration: false,
          currentStage: 'test',
          testStatus: 'verified',
          testVerifiedBy: 'wang.lead',
          testVerifiedAt: '2026-12-25T07:10:00Z',
          prodStatus: 'approval_pending',
          prodApprovalRequestId: 'req-order-102',
          createdBy: 'wang.lead',
          createdAt: '2026-12-25T07:00:00Z',
          updatedAt: '2026-12-25T07:20:00Z',
        },
        {
          id: 'rel-101',
          trackId: 'trk-order',
          version: 'v1.0.1',
          notes: '镜像拉取超时失败版本',
          hasMigration: false,
          currentStage: 'prod',
          testStatus: 'verified',
          testVerifiedAt: '2026-12-24T05:00:00Z',
          prodStatus: 'failed',
          prodDeployedAt: '2026-12-24T06:00:00Z',
          createdBy: 'wang.lead',
          createdAt: '2026-12-24T04:00:00Z',
          updatedAt: '2026-12-24T06:00:00Z',
        },
        {
          id: 'rel-100',
          trackId: 'trk-order',
          version: 'v1.0.0',
          notes: '当前稳定运行线上版本',
          hasMigration: false,
          currentStage: 'prod',
          testStatus: 'verified',
          testVerifiedAt: '2026-12-22T04:00:00Z',
          prodStatus: 'deployed',
          prodPreSnapshotState: 'first_deploy',
          prodDeployedBy: 'admin',
          prodDeployedAt: '2026-12-22T06:00:00Z',
          createdBy: 'wang.lead',
          createdAt: '2026-12-22T03:00:00Z',
          updatedAt: '2026-12-22T06:00:00Z',
        },
      ],
    },
    {
      id: 'trk-pay',
      name: '支付网关',
      description: '首次投产待审批通道',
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
      createdBy: 'admin',
      createdAt: '2026-12-25T05:00:00Z',
      updatedAt: '2026-12-25T06:30:00Z',
      releases: [
        {
          id: 'rel-pay-010',
          trackId: 'trk-pay',
          version: 'v0.1.0',
          notes: '支付网关首次生产上线申请',
          hasMigration: false,
          currentStage: 'dev',
          testStatus: 'pending',
          prodStatus: 'approval_pending',
          prodApprovalRequestId: 'req-pay-010',
          createdBy: 'admin',
          createdAt: '2026-12-25T06:10:00Z',
          updatedAt: '2026-12-25T06:30:00Z',
        },
      ],
    },
  ];

  const allRequests = [
    {
      id: 'req-order-102',
      type: 'release_prod',
      status: 'pending',
      riskTier: 'red',
      clusterId: 'cls-local',
      clusterName: 'host-cluster',
      teamId: 'order-team',
      spaceId: 'sp-order-prod',
      spaceName: '订单中心-生产',
      namespace: 'prod-order',
      memberId: 'mem-wang',
      username: 'wang.lead',
      trackName: '订单中心',
      releaseId: 'rel-102',
      releaseVersion: 'v1.0.2',
      reason: '申请上线 v1.0.2 修复连接池泄漏',
      createdAt: '2026-12-25T07:20:00Z',
    },
    {
      id: 'req-pay-010',
      type: 'release_prod',
      status: 'pending',
      riskTier: 'red',
      clusterId: 'cls-local',
      clusterName: 'host-cluster',
      teamId: 'pay-team',
      spaceId: 'sp-pay-prod',
      spaceName: '支付网关-生产',
      namespace: 'prod-pay',
      memberId: 'mem-admin',
      username: 'admin',
      trackName: '支付网关',
      releaseId: 'rel-pay-010',
      releaseVersion: 'v0.1.0',
      reason: '支付网关首次投产',
      createdAt: '2026-12-25T06:30:00Z',
    },
    {
      id: 'req-hist-approved',
      type: 'release_prod',
      status: 'approved',
      riskTier: 'red',
      autoApproved: false,
      clusterId: 'cls-local',
      clusterName: 'host-cluster',
      teamId: 'order-team',
      spaceId: 'sp-order-prod',
      spaceName: '订单中心-生产',
      namespace: 'prod-order',
      memberId: 'mem-wang',
      username: 'wang.lead',
      reviewedBy: 'admin',
      reviewedAt: '2026-12-22T06:00:00Z',
      trackName: '订单中心',
      releaseId: 'rel-100',
      releaseVersion: 'v1.0.0',
      reason: '订单中心首发上线',
      createdAt: '2026-12-22T05:30:00Z',
    },
    {
      id: 'req-hist-auto',
      type: 'storage',
      status: 'approved',
      riskTier: 'green',
      autoApproved: true,
      clusterId: 'cls-local',
      clusterName: 'host-cluster',
      teamId: 'order-team',
      spaceId: 'sp-order-dev',
      spaceName: '订单中心-开发',
      namespace: 'dev-order',
      memberId: 'mem-alice',
      username: 'alice',
      volumeName: 'order-cache',
      claimName: 'order-cache',
      size: '5Gi',
      reason: '订单本地缓存卷',
      reviewedAt: '2026-12-23T02:00:00Z',
      createdAt: '2026-12-23T02:00:00Z',
    },
    {
      id: 'req-hist-rejected',
      type: 'route',
      protocol: 'http',
      status: 'rejected',
      riskTier: 'red',
      clusterId: 'cls-local',
      clusterName: 'host-cluster',
      teamId: 'pay-team',
      spaceId: 'sp-pay-prod',
      spaceName: '支付网关-生产',
      namespace: 'prod-pay',
      memberId: 'mem-admin',
      username: 'admin',
      reviewedBy: 'admin',
      reviewedAt: '2026-12-23T04:00:00Z',
      serviceName: 'pay-gw',
      servicePort: 8080,
      subdomain: 'pay',
      rejectReason: '请走发布通道统一暴露域名',
      reason: '支付网关临时路由',
      createdAt: '2026-12-23T03:50:00Z',
    },
    {
      id: 'req-hist-expired',
      type: 'route',
      protocol: 'http',
      status: 'expired',
      riskTier: 'yellow',
      autoApproved: true,
      leaseHours: 24,
      clusterId: 'cls-local',
      clusterName: 'host-cluster',
      teamId: 'order-team',
      spaceId: 'sp-order-dev',
      spaceName: '订单中心-开发',
      namespace: 'dev-order',
      memberId: 'mem-alice',
      username: 'alice',
      serviceName: 'order-preview',
      servicePort: 8080,
      subdomain: 'order-preview',
      reason: '订单联调预览入口',
      expiresAt: '2026-12-24T02:00:00Z',
      reviewedAt: '2026-12-23T02:00:00Z',
      createdAt: '2026-12-23T02:00:00Z',
    },
    {
      id: 'req-hist-failed',
      type: 'release_prod',
      status: 'failed',
      riskTier: 'red',
      clusterId: 'cls-local',
      clusterName: 'host-cluster',
      teamId: 'order-team',
      spaceId: 'sp-order-prod',
      spaceName: '订单中心-生产',
      namespace: 'prod-order',
      memberId: 'mem-wang',
      username: 'wang.lead',
      reviewedBy: 'admin',
      reviewedAt: '2026-12-24T06:00:00Z',
      trackName: '订单中心',
      releaseId: 'rel-101',
      releaseVersion: 'v1.0.1',
      rejectReason: 'image pull backoff',
      reason: '订单中心升级 v1.0.1',
      createdAt: '2026-12-24T05:30:00Z',
    },
  ];

  const diffsByRelease = {
    'rel-102': {
      stage: 'prod',
      targetSpaceName: '订单中心-生产',
      targetNamespace: 'prod-order',
      clusterName: 'host-cluster',
      overlay: { replicas: 3 },
      renderedYaml: '',
      diffs: [
        {
          resource: 'Deployment/order-api',
          kind: 'Deployment',
          name: 'order-api',
          action: 'update',
          summary: '+2 / -2 lines modified',
          beforeYaml:
            'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: order-api\nspec:\n  replicas: 2\n  template:\n    spec:\n      containers:\n        - name: app\n          image: registry.local/order-api:1.0.0\n',
          afterYaml:
            'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: order-api\nspec:\n  replicas: 3\n  template:\n    spec:\n      containers:\n        - name: app\n          image: registry.local/order-api:1.0.2\n',
        },
        {
          resource: 'Service/order-api',
          kind: 'Service',
          name: 'order-api',
          action: 'unchanged',
          summary: 'No spec changes detected',
          beforeYaml: 'apiVersion: v1\nkind: Service\nmetadata:\n  name: order-api\n',
          afterYaml: 'apiVersion: v1\nkind: Service\nmetadata:\n  name: order-api\n',
        },
      ],
    },
    'rel-pay-010': {
      stage: 'prod',
      targetSpaceName: '支付网关-生产',
      targetNamespace: 'prod-pay',
      clusterName: 'host-cluster',
      overlay: { replicas: 2 },
      renderedYaml: '',
      diffs: [
        {
          resource: 'Deployment/pay-gw',
          kind: 'Deployment',
          name: 'pay-gw',
          action: 'create',
          summary: 'New resource will be created in prod-pay',
          afterYaml:
            'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: pay-gw\nspec:\n  replicas: 2\n  template:\n    spec:\n      containers:\n        - name: app\n          image: registry.local/pay-gw:0.1.0\n',
        },
      ],
    },
  };

  const auditEvents = [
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
      durationMs: 4,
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
      durationMs: 6,
      denied: true,
      detail: 'managed storage request required before creating PVC',
      createdAt: '2026-12-25T07:10:00Z',
    },
    {
      id: 903,
      clusterId: 'cls-local',
      spaceId: 'sp-order-prod',
      namespace: 'prod-order',
      username: 'admin',
      source: 'console',
      verb: 'approve',
      resource: 'requests',
      name: 'req-hist-approved',
      requestId: 'req-hist-approved',
      statusCode: 200,
      durationMs: 38,
      denied: false,
      detail: '1/1 · approved production release',
      createdAt: '2026-12-25T06:45:00Z',
    },
    {
      id: 904,
      clusterId: 'cls-local',
      spaceId: 'sp-order-prod',
      namespace: 'prod-order',
      username: 'admin',
      source: 'console',
      verb: 'approve',
      resource: 'requests',
      name: 'req-hist-failed',
      requestId: 'req-hist-failed',
      statusCode: 502,
      durationMs: 120,
      denied: false,
      detail: 'rollout apply error',
      createdAt: '2026-12-25T06:20:00Z',
    },
  ];

  const members = [
    { id: 'mem-admin', username: 'admin', displayName: '平台管理员', role: 'admin' },
    { id: 'mem-wang', username: 'wang.lead', displayName: '王负责人', role: 'lead', teamId: 'order-team', memberships: [{ teamId: 'order-team', role: 'lead' }] },
    { id: 'mem-alice', username: 'alice', displayName: '李开发', role: 'dev', teamId: 'order-team', memberships: [{ teamId: 'order-team', role: 'dev' }] },
  ];

  return { clusters, teams, spaces, tracks, allRequests, diffsByRelease, auditEvents, members };
}

function matchesSource(filterSource, eventSource) {
  if (!filterSource) return true;
  if (filterSource === 'ai') return eventSource === 'proxy' || eventSource === 'mcp';
  return eventSource === filterSource;
}

async function setupContext(browser, lang, handlerOverrides = {}) {
  const fx = createFixture();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript((l) => {
    localStorage.setItem('kb_token', 'mock-session-token');
    localStorage.setItem('kb_lang', l);
    localStorage.setItem('kb_theme', 'light');
  }, lang);

  await context.route(`${ORIGIN}/**`, async (route) => {
    const reqUrl = new URL(route.request().url());
    const p = reqUrl.pathname;
    const q = reqUrl.searchParams;
    if (!p.startsWith('/api/v1/')) {
      return serveStaticFromDist(route);
    }

    if (handlerOverrides.onApi) {
      const handled = await handlerOverrides.onApi(route, p, q, fx);
      if (handled) return;
    }

    if (p === '/api/v1/health') return route.fulfill({ json: { ok: true, version: 'v0.1.0-rc1', mode: 'control' } });
    if (p === '/api/v1/auth/status') return route.fulfill({ json: { initialized: true, ssoEnabled: false, ssoProvider: '' } });
    if (p === '/api/v1/auth/me') {
      const user =
        handlerOverrides.role === 'lead'
          ? {
              id: 'mem-wang',
              username: 'wang.lead',
              displayName: '王负责人',
              role: 'lead',
              teamId: 'order-team',
              memberships: [{ teamId: 'order-team', teamName: '订单业务组', role: 'lead' }],
            }
          : { id: 'mem-admin', username: 'admin', displayName: '平台管理员', role: 'admin' };
      return route.fulfill({
        json: {
          mode: 'control',
          version: 'v0.1.0-rc1',
          user,
        },
      });
    }
    if (p === '/api/v1/clusters') return route.fulfill({ json: { items: fx.clusters } });
    if (p === '/api/v1/teams') {
      const items = handlerOverrides.role === 'lead' ? fx.teams.filter((t) => t.id === 'order-team') : fx.teams;
      return route.fulfill({ json: { items } });
    }
    if (p === '/api/v1/members') return route.fulfill({ json: { items: fx.members } });
    if (p === '/api/v1/spaces') {
      const teamId = q.get('teamId') || (handlerOverrides.role === 'lead' ? 'order-team' : '');
      const items = teamId ? fx.spaces.filter((s) => s.teamId === teamId) : fx.spaces;
      return route.fulfill({ json: { items } });
    }
    if (p === '/api/v1/release-tracks') return route.fulfill({ json: { items: fx.tracks } });
    if (p.startsWith('/api/v1/releases/') && p.endsWith('/diff')) {
      const relId = p.slice('/api/v1/releases/'.length, -'/diff'.length);
      const diff = fx.diffsByRelease[relId];
      if (!diff) return route.fulfill({ status: 404, json: { error: 'release diff not found' } });
      return route.fulfill({ json: diff });
    }
    if (p.startsWith('/api/v1/releases/')) {
      const relId = p.slice('/api/v1/releases/'.length);
      const found = fx.tracks.flatMap((t) => t.releases).find((r) => r.id === relId);
      if (!found) return route.fulfill({ status: 404, json: { error: 'release not found' } });
      return route.fulfill({ json: found });
    }
    if (p === '/api/v1/requests') {
      let items = [...fx.allRequests];
      if (handlerOverrides.role === 'lead') items = items.filter((r) => r.teamId === 'order-team');
      if (q.get('status')) items = items.filter((r) => r.status === q.get('status'));
      if (q.get('spaceId')) items = items.filter((r) => r.spaceId === q.get('spaceId'));
      return route.fulfill({ json: { items } });
    }
    if (p.startsWith('/api/v1/requests/') && p.endsWith('/approve') && route.request().method() === 'POST') {
      const reqId = p.slice('/api/v1/requests/'.length, -'/approve'.length);
      const target = fx.allRequests.find((r) => r.id === reqId);
      if (!target) return route.fulfill({ status: 404, json: { error: 'request not found' } });
      target.status = 'approved';
      target.reviewedBy = handlerOverrides.role === 'lead' ? 'wang.lead' : 'admin';
      target.reviewedAt = '2026-12-25T09:00:00Z';
      return route.fulfill({ json: target });
    }
    if (p === '/api/v1/spaces/sp-order-prod/production') {
      return route.fulfill({
        json: {
          sampledAt: '2026-12-25T08:30:00Z',
          serviceStatus: 'observed',
          verificationStatus: 'observed',
          items: [{ kind: 'Deployment', name: 'order-api', images: ['registry.local/order-api:1.0.0'], desired: 2, ready: 2, updated: 2, available: 2, generation: 1, observedGeneration: 1, status: 'ready' }],
          services: [{ name: 'order-api', status: 'ready', ready: 2 }],
          verifications: { 'order-api': { result: 'passed', by: 'admin', checkedAt: '2026-12-22T06:10:00Z' } },
        },
      });
    }
    if (p === '/api/v1/spaces/sp-pay-prod/production') {
      return route.fulfill({
        json: {
          sampledAt: '2026-12-25T08:30:00Z',
          serviceStatus: 'observed',
          verificationStatus: 'observed',
          items: [],
          services: [],
          verifications: {},
        },
      });
    }
    if (p === '/api/v1/spaces/sp-legacy-prod/production') {
      return route.fulfill({
        json: {
          sampledAt: '2026-12-25T08:30:00Z',
          serviceStatus: 'observed',
          verificationStatus: 'observed',
          items: [{ kind: 'Deployment', name: 'legacy-risk', images: ['registry.local/legacy:1.0'], desired: 1, ready: 1, updated: 1, available: 1, generation: 1, observedGeneration: 1, status: 'ready' }],
          services: [],
          verifications: {},
        },
      });
    }
    if (p === '/api/v1/clusters/cls-local/resources') {
      const ns = q.get('namespace') || '';
      if (ns === 'prod-order') {
        return route.fulfill({
          json: {
            items: [
              { kind: 'Deployment', name: 'order-api', namespace: ns, status: 'Healthy', ready: '2/2' },
              { kind: 'Pod', name: 'order-api-7d4b-abc', namespace: ns, status: 'Running', ready: '1/1' },
              { kind: 'Pod', name: 'order-api-7d4b-def', namespace: ns, status: 'Running', ready: '1/1' },
              { kind: 'Service', name: 'order-api', namespace: ns, status: 'Active' },
            ],
          },
        });
      }
      if (ns === 'prod-legacy') {
        return route.fulfill({
          json: {
            items: [
              { kind: 'Deployment', name: 'legacy-risk', namespace: ns, status: 'Healthy', ready: '1/1' },
              { kind: 'Pod', name: 'legacy-risk-0', namespace: ns, status: 'Running', ready: '1/1' },
            ],
          },
        });
      }
      return route.fulfill({ json: { items: [] } });
    }
    if (p.endsWith('/topology')) {
      if (p.includes('sp-order-prod')) {
        return route.fulfill({
          json: {
            nodes: [{ id: 'Deployment/order-api', layer: 'workload', kind: 'Deployment', name: 'order-api', status: 'Healthy', ready: '2/2' }],
            edges: [],
            summary: { totalPods: 2, readyPods: 2, routeCount: 0, pvcCount: 0 },
          },
        });
      }
      if (p.includes('sp-legacy-prod')) {
        return route.fulfill({
          json: {
            nodes: [{ id: 'Deployment/legacy-risk', layer: 'workload', kind: 'Deployment', name: 'legacy-risk', status: 'Healthy', ready: '1/1' }],
            edges: [],
            summary: { totalPods: 1, readyPods: 1, routeCount: 0, pvcCount: 0 },
          },
        });
      }
      return route.fulfill({
        json: { nodes: [], edges: [], summary: { totalPods: 0, readyPods: 0, routeCount: 0, pvcCount: 0 } },
      });
    }
    if (p.endsWith('/secrets') || p.endsWith('/snapshots') || p.endsWith('/builds')) {
      return route.fulfill({ json: { items: [] } });
    }
    if (p === '/api/v1/usage') {
      return route.fulfill({
        json: {
          hasLiveMetrics: true,
          total: { cpuRequestMilli: 1200, cpuLimitMilli: 4000, cpuActualMilli: 500, memRequestBytes: 1024 ** 3, memLimitBytes: 4 * 1024 ** 3, memActualBytes: 512 * 1024 ** 2, storageBytes: 0, runningPods: 3, podCount: 3, workloadCount: 2 },
          teams: [],
          spaces: [
            { spaceId: 'sp-order-prod', clusterId: 'cls-local', usage: { cpuRequestMilli: 600, cpuLimitMilli: 2000, cpuActualMilli: 250, memRequestBytes: 512 * 1024 ** 2, memLimitBytes: 2 * 1024 ** 3, memActualBytes: 256 * 1024 ** 2, storageBytes: 0, runningPods: 2, podCount: 2, workloadCount: 1 } },
            { spaceId: 'sp-legacy-prod', clusterId: 'cls-local', usage: { cpuRequestMilli: 400, cpuLimitMilli: 1000, cpuActualMilli: 150, memRequestBytes: 256 * 1024 ** 2, memLimitBytes: 1024 ** 3, memActualBytes: 128 * 1024 ** 2, storageBytes: 0, runningPods: 1, podCount: 1, workloadCount: 1 } },
            { spaceId: 'sp-pay-prod', clusterId: 'cls-local', usage: { cpuRequestMilli: 0, cpuLimitMilli: 0, cpuActualMilli: 0, memRequestBytes: 0, memLimitBytes: 0, memActualBytes: 0, storageBytes: 0, runningPods: 0, podCount: 0, workloadCount: 0 } },
          ],
        },
      });
    }
    if (p === '/api/v1/audit') {
      let pool = [...fx.auditEvents];
      const src = q.get('source') || '';
      const spaceId = q.get('spaceId') || '';
      const onlyDenied = q.get('onlyDenied') === 'true';
      const onlyFailed = q.get('onlyFailed') === 'true';
      if (spaceId) pool = pool.filter((e) => e.spaceId === spaceId);
      if (src) pool = pool.filter((e) => matchesSource(src, e.source));
      if (onlyDenied) pool = pool.filter((e) => e.denied);
      if (onlyFailed) pool = pool.filter((e) => e.denied || e.statusCode >= 400);
      return route.fulfill({ json: { items: pool } });
    }
    return route.fulfill({ json: { items: [] } });
  });

  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  return { context, page, pageErrors, fx };
}

test('production spaces and approval confirmation separate live, pending, failed, first-deploy, and unknown release states (ZH & EN)', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    for (const lang of ['zh', 'en']) {
      const zh = lang === 'zh';
      let failTracks = false;
      const { context, page, pageErrors } = await setupContext(browser, lang, {
        onApi: async (route, p) => {
          if (failTracks && p === '/api/v1/release-tracks') {
            await route.fulfill({ status: 500, json: { error: 'tracks store unavailable' } });
            return true;
          }
          return false;
        },
      });

      // Production space with Live v1.0.0 + Failed v1.0.1 + Pending Approval v1.0.2 + Newer Test Candidate v1.0.3
      await page.goto(`${ORIGIN}/#/spaces/sp-order-prod`);
      await page.getByRole('heading', { name: '订单中心-生产', exact: true }).waitFor();
      await page.getByText('v1.0.0').first().waitFor();
      const orderProdText = await page.locator('main').innerText();
      assert(
        orderProdText.includes('v1.0.0') && orderProdText.includes(zh ? '已部署' : 'Deployed'),
        `[${lang}] sp-order-prod must display v1.0.0 as Deployed`
      );
      assert(
        orderProdText.includes(zh ? '待审批 v1.0.2' : 'Pending v1.0.2'),
        `[${lang}] sp-order-prod must preserve pending approval v1.0.2 even with newer candidate v1.0.3`
      );
      assert(
        orderProdText.includes(zh ? '最新失败 v1.0.1' : 'Latest failed v1.0.1'),
        `[${lang}] sp-order-prod must distinguish latest failed v1.0.1 instead of showing it as live`
      );

      // Empty first-deploy production space with pending approval v0.1.0 must NOT lose pending-approval status
      await page.goto(`${ORIGIN}/#/spaces/sp-pay-prod`);
      await page.getByRole('heading', { name: '支付网关-生产', exact: true }).waitFor();
      await page.getByText(zh ? '待审批 v0.1.0' : 'Pending approval v0.1.0').waitFor();
      const payProdText = await page.locator('main').innerText();
      assert(
        payProdText.includes(zh ? '当前已部署：尚未部署' : 'Deployed: None yet'),
        `[${lang}] first-deploy prod space must state no deployed version yet`
      );

      // Untracked production space with running workloads -> release KPI card never guesses Manual / 手动
      await page.goto(`${ORIGIN}/#/spaces/sp-legacy-prod`);
      await page.getByRole('heading', { name: '存量风控-生产', exact: true }).waitFor();
      const prodRelCard = page.locator('main a').filter({ hasText: zh ? '生产版本' : 'Prod release' });
      await prodRelCard.getByText(zh ? '未绑定通道' : 'No track').waitFor();
      const legacyCardText = await prodRelCard.innerText();
      assert(
        !legacyCardText.includes('手动') && !legacyCardText.includes('Manual'),
        `[${lang}] untracked prod release card must not guess Manual: ${legacyCardText}`
      );

      // Release tracks fetch error -> Unknown (状态未知), never fabricated, while still retaining pending request version
      failTracks = true;
      await Promise.all([
        page.waitForResponse(
          (res) => res.url().includes('/api/v1/requests') && res.url().includes('spaceId=sp-order-prod') && res.status() === 200
        ),
        page.waitForResponse((res) => res.url().endsWith('/api/v1/release-tracks') && res.status() === 500),
        page.goto(`${ORIGIN}/#/spaces/sp-order-prod`),
      ]);
      await page.getByRole('heading', { name: '订单中心-生产', exact: true }).waitFor();
      const orderErrRelCard = page.locator('main a').filter({ hasText: zh ? '生产版本' : 'Prod release' });
      await orderErrRelCard.getByText(zh ? '状态未知' : 'Unknown', { exact: true }).waitFor();
      const errCardText = await orderErrRelCard.innerText();
      const errTrackText = await page.locator('main').innerText();
      assert(
        errCardText.includes(zh ? '状态未知' : 'Unknown') &&
          errCardText.includes(zh ? '待审批 v1.0.2' : 'Pending v1.0.2') &&
          errTrackText.includes(zh ? '待审批 v1.0.2' : 'Pending v1.0.2'),
        `[${lang}] pending request version must survive track fetch failure (${errCardText})`
      );
      assert(
        !errCardText.includes('v1.0.0') &&
          !errCardText.includes(zh ? '已部署' : 'Deployed') &&
          !errCardText.includes('手动') &&
          !errCardText.includes('Manual'),
        `[${lang}] track fetch failure must not fabricate deployed or manual version (${errCardText})`
      );
      failTracks = false;

      // ReleasesView table shows Live v1.0.0, Pending v1.0.2, AND Latest failed v1.0.1 together
      await page.goto(`${ORIGIN}/#/releases`);
      await page.getByRole('heading', { name: zh ? '版本发布' : 'Releases', exact: true }).waitFor();
      await page.getByText(zh ? '待审批 v1.0.2' : 'In review v1.0.2').waitFor();
      const relTableText = await page.locator('table').innerText();
      assert(relTableText.includes('v1.0.0') && relTableText.includes(zh ? '线上' : 'Live'));
      assert(relTableText.includes(zh ? '最新失败 v1.0.1' : 'Latest failed v1.0.1'));
      assert(relTableText.includes(zh ? '待审批 v0.1.0' : 'In review v0.1.0'));

      // Approvals Center production release confirmation matches ReleasesView (online version, target version, failed version, diff summary, and YAML diff modal)
      await page.goto(`${ORIGIN}/#/approvals`);
      await page.getByRole('heading', { name: zh ? '审批中心' : 'Approvals' }).waitFor();
      const orderRow = page.locator('tbody tr').filter({ hasText: 'v1.0.2' });
      await orderRow.getByRole('button', { name: zh ? '审核发布' : 'Review' }).click();

      const confirmDialog = page.getByRole('dialog', { name: zh ? '确认生产发布' : 'Confirm production release' });
      await confirmDialog.waitFor();
      await confirmDialog.getByText('order-api', { exact: true }).waitFor();
      const dialogText = await confirmDialog.innerText();
      assert(
        dialogText.includes('v1.0.0') && dialogText.includes(zh ? '已部署' : 'Live'),
        `[${lang}] approval modal must display current live version v1.0.0`
      );
      assert(
        dialogText.includes('v1.0.2') && dialogText.includes(zh ? '待审批' : 'Pending approval'),
        `[${lang}] approval modal must display target version v1.0.2`
      );
      assert(
        dialogText.includes(zh ? '最新失败 v1.0.1' : 'Latest failed v1.0.1'),
        `[${lang}] approval modal must surface latest failed v1.0.1`
      );
      assert(
        dialogText.includes(zh ? '变更影响：1 项变更 · 1 项无变化跳过' : 'Impact: 1 changed · 1 unchanged'),
        `[${lang}] approval modal must render exact component change impact summary`
      );
      assert(
        dialogText.includes('1.0.0 → 1.0.2') && dialogText.includes(zh ? '副本 2 → 3' : 'Rep 2 → 3'),
        `[${lang}] approval modal must render image & replica change details`
      );

      // Open raw YAML diff modal directly from approval confirmation, verify lines, and close with Escape
      await confirmDialog.getByRole('button', { name: zh ? 'YAML 差异' : 'YAML diff' }).click();
      const yamlDialog = page.getByRole('dialog', { name: zh ? '资源配置变更' : 'Manifest Diff' });
      await yamlDialog.waitFor();
      const yamlText = await yamlDialog.innerText();
      assert(yamlText.includes('registry.local/order-api:1.0.2'), `[${lang}] YAML diff modal must show target image`);
      await page.keyboard.press('Escape');
      assert.equal(await yamlDialog.count(), 0, `[${lang}] Escape closes YAML diff modal first`);
      assert.equal(await confirmDialog.count(), 1, `[${lang}] approval confirmation modal stays open after closing YAML diff`);
      await confirmDialog.getByRole('button', { name: zh ? '取消' : 'Cancel' }).click();

      // First-deploy pending approval in Approvals Center explicitly states Not live (first deploy) -> v0.1.0
      const payRow = page.locator('tbody tr').filter({ hasText: 'v0.1.0' });
      await payRow.getByRole('button', { name: zh ? '审核发布' : 'Review' }).click();
      await confirmDialog.getByText('pay-gw', { exact: true }).waitFor();
      const payDialogText = await confirmDialog.innerText();
      assert(
        payDialogText.includes(zh ? '尚未上线（首次投产）' : 'Not live (first deploy)'),
        `[${lang}] first-deploy approval modal must explicitly show Not live (first deploy)`
      );
      assert(
        payDialogText.includes(zh ? '新增' : 'New'),
        `[${lang}] first-deploy approval modal must show New resource badge`
      );
      await confirmDialog.getByRole('button', { name: zh ? '取消' : 'Cancel' }).click();

      // Unknown track state in Approvals Center when /release-tracks fails -> never guesses Not live
      failTracks = true;
      await payRow.getByRole('button', { name: zh ? '审核发布' : 'Review' }).click();
      await confirmDialog.getByText(zh ? '未知（未能读取发布通道）' : 'Unknown (track unavailable)').waitFor();

      assert.deepEqual(pageErrors, []);
      await context.close();
    }
  } finally {
    await browser.close();
  }
});

test('space live workbench separates loading, failed cluster probes, scaled-to-zero workloads, and empty spaces (ZH & EN)', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    for (const lang of ['zh', 'en']) {
      const zh = lang === 'zh';
      // Modes: 'hold' (unloaded) | 'k8s_down_swallowed' (real Go backend 200 [] + 502 secrets) | 'true_zero' | 'empty'
      let devMode = 'hold';
      let releaseHold = null;

      const { context, page, pageErrors } = await setupContext(browser, lang, {
        onApi: async (route, p, q) => {
          if (p === '/api/v1/clusters/cls-local/resources' && q.get('namespace') === 'dev-order') {
            if (devMode === 'hold') {
              await new Promise((r) => {
                releaseHold = r;
              });
              await route.fulfill({ json: { items: [] } });
              return true;
            }
            if (devMode === 'k8s_down_swallowed' || devMode === 'empty') {
              await route.fulfill({ json: { items: [] } });
              return true;
            }
            if (devMode === 'true_zero') {
              await route.fulfill({
                json: {
                  items: [
                    { kind: 'Deployment', name: 'order-worker', namespace: 'dev-order', status: 'Healthy', ready: '0/0' },
                    { kind: 'Service', name: 'order-worker', namespace: 'dev-order', status: 'Active' },
                    { kind: 'ConfigMap', name: 'order-cfg', namespace: 'dev-order', status: '2 keys' },
                  ],
                },
              });
              return true;
            }
          }
          if (p === '/api/v1/spaces/sp-order-dev/topology') {
            if (devMode === 'hold') {
              await new Promise(() => {});
              return true;
            }
            if (devMode === 'true_zero') {
              await route.fulfill({
                json: {
                  nodes: [{ id: 'Deployment/order-worker', layer: 'workload', kind: 'Deployment', name: 'order-worker', status: 'Healthy', ready: '0/0' }],
                  edges: [],
                  summary: { totalPods: 0, readyPods: 0, routeCount: 0, pvcCount: 0 },
                },
              });
              return true;
            }
            await route.fulfill({
              json: { nodes: [], edges: [], summary: { totalPods: 0, readyPods: 0, routeCount: 0, pvcCount: 0 } },
            });
            return true;
          }
          if (p === '/api/v1/spaces/sp-order-dev/secrets') {
            if (devMode === 'k8s_down_swallowed') {
              await route.fulfill({ status: 502, json: { error: 'dial tcp 127.0.0.1:6443: connect: connection refused' } });
              return true;
            }
          }
          if (p === '/api/v1/spaces/sp-order-dev/diagnose') {
            await route.fulfill({
              json: {
                spaceId: 'sp-order-dev',
                namespace: 'dev-order',
                diagnosedAt: '2026-12-25T08:30:00Z',
                healthy: true,
                totalPods: 0,
                readyPods: 0,
                unhealthyPods: [],
                services: [],
                warningEvents: [],
                summary: 'Space is healthy: 0/0 Pods ready, 0 Services, 0 warning events.',
                hints: [],
              },
            });
            return true;
          }
          return false;
        },
      });

      // Unloaded (未加载): shows loading spinner and (…) tab badges, never green Ready or 0 / 0
      await page.goto(`${ORIGIN}/#/spaces/sp-order-dev`);
      await page.getByText(zh ? '正在读取空间实时状态…' : 'Loading live space status…').waitFor();
      const loadingText = await page.locator('main').innerText();
      assert(loadingText.includes('(…)'), `[${lang}] unloaded tabs must display (…)`);
      assert(!loadingText.includes('0 / 0'), `[${lang}] unloaded state must not display 0 / 0`);
      if (releaseHold) releaseHold();

      // Failed (失败): K8s unreachable (secrets returns 502 while resources/topology return swallowed 200 [])
      devMode = 'k8s_down_swallowed';
      await page.goto(`${ORIGIN}/#/spaces`);
      await page.getByRole('heading', { name: zh ? '项目空间' : 'Project Spaces', exact: true }).waitFor();
      await page.goto(`${ORIGIN}/#/spaces/sp-order-dev`);
      await page.getByText(zh ? '无法读取空间实时状态' : 'Failed to load live space status').waitFor();
      const failedMain = await page.locator('main').innerText();
      assert(
        failedMain.includes(zh ? '读取失败' : 'Unavailable'),
        `[${lang}] failed live status cards must display 读取失败 / Unavailable`
      );
      assert(
        failedMain.includes('(—)'),
        `[${lang}] failed K8s resource tabs must display (—) instead of (0)`
      );
      assert(
        !failedMain.includes('0 / 0') &&
          !failedMain.includes(zh ? '当前为空' : 'has no workloads yet'),
        `[${lang}] failed live status must NOT render 0 / 0 cards or empty-space onboarding`
      );
      // Even if Diagnose returns swallowed 0/0 Healthy, UI must warn that live status is unavailable
      await page.getByRole('button', { name: zh ? '一键诊断' : 'Diagnose', exact: true }).click();
      await page
        .getByText(
          zh
            ? '实时状态读取失败，无法确认实例就绪情况'
            : 'Live cluster status unavailable; pod readiness cannot be confirmed'
        )
        .waitFor();
      await page.locator('.fixed button').first().click();

      // True Zero (真零): Deployment scaled to 0/0, 0 routes (1 Service), 0 PVCs (1 ConfigMap), 0 secrets, 0 snapshots
      devMode = 'true_zero';
      await page.locator('main').getByRole('button', { name: zh ? '刷新' : 'Refresh' }).first().click();
      await page.getByText('0 / 0').waitFor();
      const zeroMain = await page.locator('main').innerText();
      assert(
        zeroMain.includes(zh ? '1 个工作负载 · 期望副本为 0' : '1 workloads · scaled to 0'),
        `[${lang}] true-zero workload card must explain scaled-to-0 state`
      );
      const replicaValueCls = await page.getByText('0 / 0', { exact: true }).getAttribute('class');
      assert(
        !replicaValueCls?.includes('emerald'),
        `[${lang}] 0 / 0 scaled-to-zero value must be neutral, not emerald green (${replicaValueCls})`
      );

      // Empty (空状态): 0 resources across all succeeded endpoints -> shows onboarding guide
      devMode = 'empty';
      await page.locator('main').getByRole('button', { name: zh ? '刷新' : 'Refresh' }).first().click();
      await page
        .getByText(zh ? '当前为空，等待首次应用部署' : 'has no workloads yet — awaiting your first deployment')
        .waitFor();

      assert.deepEqual(pageErrors, []);
      await context.close();
    }
  } finally {
    await browser.close();
  }
});

test('filter tab counts, result rows, scope summaries, and URL reset stay aligned across releases, spaces, audit, and approvals (ZH & EN)', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    for (const lang of ['zh', 'en']) {
      const zh = lang === 'zh';
      const { context, page, pageErrors } = await setupContext(browser, lang);

      // ReleasesView: Team filter + Keyword search + Status tab counts + Reset
      await page.goto(`${ORIGIN}/#/releases`);
      await page.getByRole('heading', { name: zh ? '版本发布' : 'Releases', exact: true }).waitFor();
      await page.getByRole('button', { name: `${zh ? '全部' : 'All'} (2)` }).waitFor();
      await page.getByRole('button', { name: `${zh ? '已上线' : 'Live'} (1)` }).waitFor();
      await page.getByRole('button', { name: `${zh ? '待验收/审批' : 'Pending'} (2)` }).waitFor();

      const relTeamSelect = page.locator('main select').first();
      await relTeamSelect.selectOption('pay-team');
      await page.getByRole('button', { name: `${zh ? '全部' : 'All'} (1)` }).waitFor();
      const liveZeroBtn = page.getByRole('button', { name: `${zh ? '已上线' : 'Live'} (0)` });
      await liveZeroBtn.waitFor();
      await liveZeroBtn.click();
      await page.getByText(zh ? '没有匹配的发布通道。' : 'No matching release tracks.').waitFor();

      await page.getByRole('button', { name: zh ? '重置' : 'Reset', exact: true }).click();
      await page.getByRole('button', { name: `${zh ? '全部' : 'All'} (2)` }).waitFor();
      assert.equal(await page.locator('tbody tr').count(), 2);

      await page.locator('input[type="search"]').fill('v0.1.0');
      await page.getByRole('button', { name: `${zh ? '全部' : 'All'} (1)` }).waitFor();
      assert.equal(await page.locator('tbody tr').count(), 1);
      await page.getByRole('button', { name: zh ? '重置' : 'Reset', exact: true }).click();
      assert.equal(await page.locator('tbody tr').count(), 2);

      // SpacesView: URL env filter + Search filter + Tab counts + Reset
      await page.goto(`${ORIGIN}/#/spaces?env=__prod__`);
      await page.getByRole('heading', { name: zh ? '项目空间' : 'Project Spaces', exact: true }).waitFor();
      await page.getByRole('button', { name: `${zh ? '全部' : 'All'} (5)` }).waitFor();
      assert.equal(await page.locator('.kb-space-row').count(), 3);

      await page.locator('input[type="search"]').fill('支付网关');
      await page.getByRole('button', { name: `${zh ? '全部' : 'All'} (1)` }).waitFor();
      const devZeroTab = page.getByRole('button', { name: `${zh ? '开发/测试' : 'Dev/Test'} (0)` });
      await devZeroTab.waitFor();
      await devZeroTab.click();
      await page.getByText(zh ? '没有匹配的空间。' : 'No matching spaces.').waitFor();

      await page.getByRole('button', { name: zh ? '重置' : 'Reset', exact: true }).click();
      await page.getByRole('button', { name: `${zh ? '全部' : 'All'} (5)` }).waitFor();
      assert.equal(await page.locator('.kb-space-row').count(), 5);
      assert.equal(await page.evaluate(() => window.location.hash), '#/spaces');

      // AuditView: Source filter updates header blocked count & Result tab counts + URL Reset
      await page.goto(`${ORIGIN}/#/audit?denied=1&hours=24`);
      await page.getByRole('heading', { name: zh ? '操作审计' : 'Operation Audit', exact: true }).waitFor();
      await page.getByRole('button', { name: `${zh ? '仅拦截' : 'Blocked'} (2)` }).waitFor();
      assert.equal(await page.locator('tbody tr').count(), 2);

      const sourceSelect = page.locator(`select[aria-label="${zh ? '来源' : 'Source'}"]`);
      await sourceSelect.selectOption('console');
      await page.getByRole('button', { name: `${zh ? '仅拦截' : 'Blocked'} (0)` }).waitFor();
      await page.getByRole('button', { name: `${zh ? '异常' : 'Errors'} (1)` }).waitFor();
      await page.getByRole('button', { name: `${zh ? '全部' : 'All'} (2)` }).waitFor();
      assert.equal(await page.locator('tbody tr').count(), 0, `[${lang}] Console + Blocked must show 0 rows matching (0)`);
      const headerText = await page.locator('h1').locator('..').innerText();
      assert(!headerText.includes(zh ? '次拦截' : 'blocked'), `[${lang}] top blocked pill must not leak global blocked count`);

      await page.getByRole('button', { name: `${zh ? '异常' : 'Errors'} (1)` }).click();
      await page.locator('tbody tr').first().waitFor();
      assert.equal(await page.locator('tbody tr').count(), 1);

      await page.getByRole('button', { name: `${zh ? '全部' : 'All'} (2)` }).click();
      await page.waitForFunction(() => document.querySelectorAll('tbody tr').length === 2);

      await page.getByRole('button', { name: zh ? '重置' : 'Reset', exact: true }).click();
      await page.getByRole('button', { name: `${zh ? '全部' : 'All'} (4)` }).waitFor();
      assert.equal(await page.locator('tbody tr').count(), 4);
      assert.equal(await page.evaluate(() => window.location.hash), '#/audit');

      // ApprovalsView: History excludes pending queue; disjoint outcome counts match clicked rows + Reset clears hash query
      await page.goto(`${ORIGIN}/#/approvals/history?q=${encodeURIComponent('订单')}`);
      await page.getByRole('heading', { name: zh ? '审批中心' : 'Approvals' }).waitFor();
      await page.getByRole('button', { name: `${zh ? '全部' : 'All'} (4)` }).waitFor();
      await page.getByRole('button', { name: `${zh ? '人工批准' : 'Manual approved'} (1)` }).waitFor();
      await page.getByRole('button', { name: `${zh ? '自动放行' : 'Auto-approved'} (1)` }).waitFor();
      await page.getByRole('button', { name: `${zh ? '已驳回' : 'Rejected'} (0)` }).waitFor();
      await page.getByRole('button', { name: `${zh ? '已到期' : 'Expired'} (1)` }).waitFor();
      await page.getByRole('button', { name: `${zh ? '执行失败' : 'Failed'} (1)` }).waitFor();

      assert(
        (await page.locator('main').innerText()).includes(
          zh ? '筛选结果 4 / 已处理历史共 5 条（不含待审批）' : 'Showing 4 of 5 processed (excludes pending)'
        ),
        `[${lang}] Approvals history must state processed-only scope and distinguish filtered count from history total`
      );

      await page.getByRole('button', { name: `${zh ? '自动放行' : 'Auto-approved'} (1)` }).click();
      assert.equal(await page.locator('tbody tr').count(), 1);
      await page.getByRole('button', { name: `${zh ? '执行失败' : 'Failed'} (1)` }).click();
      assert.equal(await page.locator('tbody tr').count(), 1);
      await page.getByRole('button', { name: `${zh ? '已驳回' : 'Rejected'} (0)` }).click();
      assert.equal(await page.locator('tbody tr').count(), 0);

      await page.getByRole('button', { name: zh ? '重置筛选' : 'Reset' }).first().click();
      await page.waitForFunction(() => window.location.hash === '#/approvals/history' && document.querySelectorAll('tbody tr').length === 5);
      await page.getByRole('button', { name: `${zh ? '全部' : 'All'} (5)` }).waitFor();
      assert.equal(await page.locator('tbody tr').count(), 5);
      assert.equal(await page.evaluate(() => window.location.hash), '#/approvals/history');

      await page.goto(`${ORIGIN}/#/approvals?space=sp-order-prod`);
      await page.getByRole('button', { name: `${zh ? '全部待审批' : 'All pending'} (1)` }).waitFor();
      await page.getByRole('button', { name: `${zh ? '待我处理' : 'Actionable by me'} (1)` }).waitFor();
      await page.getByRole('button', { name: `${zh ? '我提交的' : 'Submitted by me'} (0)` }).waitFor();
      assert.equal(await page.locator('tbody tr').count(), 1);
      await page.getByRole('button', { name: zh ? '重置筛选' : 'Reset' }).click();
      await page.waitForFunction(() => window.location.hash === '#/approvals' && document.querySelectorAll('tbody tr').length === 2);
      await page.getByRole('button', { name: `${zh ? '全部待审批' : 'All pending'} (2)` }).waitFor();
      assert.equal(await page.evaluate(() => window.location.hash), '#/approvals');

      assert.deepEqual(pageErrors, []);
      await context.close();
    }
  } finally {
    await browser.close();
  }
});

test('release rollout failure recovery, single-fetch stage status, audit and release list error states, and team lead approval scope parity (ZH & EN)', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    for (const lang of ['zh', 'en']) {
      const zh = lang === 'zh';
      let failTracksList = true;
      let failRolloutStatus = true;
      let failAudit = true;
      const rolloutHits = { 'sp-order-dev': 0, 'sp-order-test': 0, 'sp-order-prod': 0 };

      // Part A: Admin Flows (Releases List, Release Detail + RolloutMonitorPanel, Audit) Failure -> Recovery -> Real Data
      const adminCtx = await setupContext(browser, lang, {
        onApi: async (route, p) => {
          if (failTracksList && p === '/api/v1/release-tracks') {
            await route.fulfill({ status: 503, json: { error: 'release store unavailable' } });
            return true;
          }
          if (p.endsWith('/rollout-status')) {
            const m = p.match(/^\/api\/v1\/spaces\/([^/]+)\/rollout-status$/);
            if (m && m[1] in rolloutHits) rolloutHits[m[1]] += 1;
            if (failRolloutStatus) {
              await route.fulfill({ status: 502, json: { error: 'read rollout status: dial tcp 10.0.0.1:6443: i/o timeout' } });
              return true;
            }
            if (p.includes('sp-order-test')) {
              await route.fulfill({
                json: {
                  spaceId: 'sp-order-test',
                  clusterId: 'cls-local',
                  namespace: 'test-order',
                  sampledAt: '2026-12-25T08:45:00Z',
                  summary: { total: 0, ready: 0, updating: 0, failed: 0, stopped: 0 },
                  workloads: [],
                  events: [],
                },
              });
              return true;
            }
            await route.fulfill({
              json: {
                spaceId: p.includes('sp-order-prod') ? 'sp-order-prod' : 'sp-order-dev',
                clusterId: 'cls-local',
                namespace: p.includes('sp-order-prod') ? 'prod-order' : 'dev-order',
                sampledAt: '2026-12-25T08:45:00Z',
                summary: { total: 1, ready: 1, updating: 0, failed: 0, stopped: 0 },
                workloads: [
                  {
                    kind: 'Deployment',
                    name: 'order-api',
                    images: ['registry.local/order-api:1.0.0'],
                    desired: 2,
                    ready: 2,
                    updated: 2,
                    available: 2,
                    generation: 3,
                    observedGeneration: 3,
                    status: 'ready',
                    pods: [
                      {
                        name: 'order-api-7d4b-pod1',
                        phase: 'Running',
                        ready: true,
                        restarts: 0,
                        stateReason: 'Running',
                        image: 'registry.local/order-api:1.0.0',
                        createdAt: '2026-12-25T08:00:00Z',
                        terminating: false,
                        isNew: true,
                      },
                    ],
                  },
                ],
                events: [],
              },
            });
            return true;
          }
          if (failAudit && p === '/api/v1/audit') {
            await route.fulfill({ status: 500, json: { error: 'audit db offline' } });
            return true;
          }
          return false;
        },
      });

      const { page } = adminCtx;

      // 1. ReleasesView list failure: NO (0) tabs and NO "没有匹配的发布通道", then Retry recovers real data
      await page.goto(`${ORIGIN}/#/releases`);
      await page.getByRole('heading', { name: zh ? '版本发布' : 'Releases', exact: true }).waitFor();
      await page.locator('main [role="alert"]').waitFor();
      const relFailText = await page.locator('main').innerText();
      assert(!relFailText.includes('(0)'), `[${lang}] Releases list failure must not render (0) tab counts`);
      assert(
        !relFailText.includes(zh ? '没有匹配的发布通道' : 'No matching release tracks'),
        `[${lang}] Releases list failure must not claim no matching tracks`
      );
      assert.equal(await page.locator('tbody tr').count(), 0);

      failTracksList = false;
      await page.getByRole('button', { name: zh ? '重新加载' : 'Retry' }).click();
      await page.getByRole('button', { name: `${zh ? '全部' : 'All'} (2)` }).waitFor();
      assert.equal(await page.locator('tbody tr').count(), 2, `[${lang}] Releases list must recover to 2 real tracks`);

      // 2. Release Detail (#/releases?track=trk-order) rollout-status failure -> single fetch per stage & NO "暂无运行组件 / No workloads"
      await page.locator('tbody tr').filter({ hasText: 'v1.0.3' }).click();
      await page.locator('main [role="alert"]').waitFor();
      await page.getByText(zh ? '实时组件状态读取失败' : 'Component status unavailable').first().waitFor();
      assert.deepEqual(
        rolloutHits,
        { 'sp-order-dev': 1, 'sp-order-test': 1, 'sp-order-prod': 1 },
        `[${lang}] Release detail must fetch rollout-status exactly once per bound stage`
      );
      const detailFailText = await page.locator('main').innerText();
      assert(
        !detailFailText.includes(zh ? '暂无运行组件' : 'No workloads'),
        `[${lang}] Release detail must never show 暂无运行组件 / No workloads when rollout-status fails`
      );

      // Open RolloutMonitorPanel on failed stage -> NO "全部 0 / All 0" and NO "暂无 Deployment", then recover via Retry inside modal
      await page.getByRole('button', { name: zh ? '状态未获取' : 'Unavailable' }).first().click();
      const rolloutModal = page.getByRole('dialog');
      await rolloutModal.waitFor();
      await rolloutModal.locator('[role="alert"]').waitFor();
      const modalFailText = await rolloutModal.innerText();
      assert(
        !modalFailText.includes(zh ? '全部 0' : 'All 0') &&
          !modalFailText.includes(zh ? '已就绪 0' : 'Ready 0') &&
          !modalFailText.includes(zh ? '暂无 Deployment' : 'No workloads in this space'),
        `[${lang}] RolloutMonitorPanel failure must not show All 0 / Ready 0 / No workloads`
      );

      failRolloutStatus = false;
      await rolloutModal.getByRole('button', { name: zh ? '重试' : 'Retry' }).click();
      await rolloutModal.getByRole('button', { name: zh ? '全部 1' : 'All 1' }).waitFor();
      await rolloutModal.getByText('order-api-7d4b-pod1').waitFor();
      await rolloutModal.getByRole('button', { name: zh ? '关闭' : 'Close', exact: true }).last().click();

      // Dev stage already synced from RolloutMonitorPanel without duplicate fetch; Retry status retries only failed Test & Prod stages
      await page.getByText(zh ? '1 个组件 · order-api' : '1 component · order-api').first().waitFor();
      const hitsBeforeStageRetry = { ...rolloutHits };
      await page.getByRole('button', { name: zh ? '重试组件状态' : 'Retry status' }).click();
      await page.waitForFunction(() => document.querySelectorAll('main [role="alert"]').length === 0);
      assert.equal(
        rolloutHits['sp-order-dev'],
        hitsBeforeStageRetry['sp-order-dev'],
        `[${lang}] already-recovered Dev stage must not be re-fetched during failed-stage retry`
      );
      const detailRecoveredText = await page.locator('main').innerText();
      assert(
        detailRecoveredText.includes(zh ? '暂无运行组件' : 'No workloads'),
        `[${lang}] Test stage with genuine 0 workloads displays 暂无运行组件 / No workloads after recovery`
      );

      // 3. AuditView failure: NO "共 0 条记录 / 0 records" or "(0)" tabs, then Retry recovers real rows & detail dialog
      await page.goto(`${ORIGIN}/#/audit?denied=1&hours=24`);
      await page.getByRole('heading', { name: zh ? '操作审计' : 'Operation Audit', exact: true }).waitFor();
      await page.locator('main [role="alert"]').waitFor();
      const auditFailText = await page.locator('main').innerText();
      assert(
        !auditFailText.includes(zh ? '共 0 条' : '0 records') &&
          !auditFailText.includes(zh ? '筛选结果 0 条' : 'Showing 0') &&
          !auditFailText.includes('(0)'),
        `[${lang}] AuditView failure must not display 0 records or (0) tab badges`
      );
      assert.equal(await page.locator('table').count(), 0, `[${lang}] AuditView failure must not render empty table`);

      failAudit = false;
      await page.locator('main [role="alert"]').getByRole('button', { name: zh ? '重试' : 'Retry' }).click();
      await page.getByRole('button', { name: `${zh ? '仅拦截' : 'Blocked'} (2)` }).waitFor();
      assert.equal(await page.locator('tbody tr').count(), 2);
      await page.getByRole('button', { name: zh ? '重置' : 'Reset', exact: true }).click();
      await page.getByRole('button', { name: `${zh ? '全部' : 'All'} (4)` }).waitFor();
      assert.equal(await page.locator('tbody tr').count(), 4);
      await page.locator('tbody tr').first().getByRole('button', { name: zh ? '详情' : 'Details' }).click();
      const auditDetailDialog = page.getByRole('dialog', { name: zh ? '操作审计详情' : 'Operation details' });
      await auditDetailDialog.waitFor();
      await auditDetailDialog.getByRole('button', { name: zh ? '关闭' : 'Close', exact: true }).last().click();

      assert.deepEqual(adminCtx.pageErrors, []);
      await adminCtx.context.close();

      // Part B: Team Lead Flow (Approvals Actionable Count on Prod Releases, Pending vs History Separation, End-to-End Approve & Error Recovery)
      let failLeadRequests = false;
      const leadCtx = await setupContext(browser, lang, {
        role: 'lead',
        onApi: async (route, p) => {
          if (failLeadRequests && p === '/api/v1/requests') {
            await route.fulfill({ status: 503, json: { error: 'requests store timeout' } });
            return true;
          }
          return false;
        },
      });
      leadCtx.fx.allRequests.unshift({
        id: 'req-lead-dev-pvc',
        type: 'storage',
        status: 'pending',
        riskTier: 'red',
        clusterId: 'cls-local',
        clusterName: 'host-cluster',
        teamId: 'order-team',
        spaceId: 'sp-order-dev',
        spaceName: '订单中心-开发',
        namespace: 'dev-order',
        memberId: 'mem-alice',
        username: 'alice',
        volumeName: 'dev-pgdata',
        claimName: 'dev-pgdata',
        size: '20Gi',
        reason: '开发环境数据库卷扩容',
        createdAt: '2026-12-25T08:10:00Z',
      });

      const leadPage = leadCtx.page;
      await leadPage.goto(`${ORIGIN}/#/approvals`);
      await leadPage.getByRole('heading', { name: zh ? '审批中心' : 'Approvals' }).waitFor();

      await leadPage.getByRole('button', { name: `${zh ? '全部待审批' : 'All pending'} (2)` }).waitFor();
      await leadPage.getByRole('button', { name: `${zh ? '待我处理' : 'Actionable by me'} (1)` }).waitFor();
      await leadPage.getByRole('button', { name: `${zh ? '我提交的' : 'Submitted by me'} (1)` }).waitFor();
      assert.equal(await leadPage.locator('tbody tr').count(), 2);
      assert.equal(
        await leadPage.locator('tbody').getByRole('button', { name: zh ? '批准并下发' : 'Approve' }).count(),
        1,
        `[${lang}] Team Lead must have exactly 1 actionable Approve button matching 待我处理 (1)`
      );

      await leadPage
        .getByRole('group', { name: zh ? '按类型筛选' : 'Filter by type' })
        .getByRole('button', { name: zh ? '生产发布' : 'Releases' })
        .click();
      await leadPage.getByRole('button', { name: `${zh ? '全部待审批' : 'All pending'} (1)` }).waitFor();
      const leadActionableZero = leadPage.getByRole('button', { name: `${zh ? '待我处理' : 'Actionable by me'} (0)` });
      await leadActionableZero.waitFor();
      await leadPage.getByRole('button', { name: `${zh ? '我提交的' : 'Submitted by me'} (1)` }).waitFor();
      assert.equal(await leadPage.locator('tbody tr').count(), 1);
      assert.equal(
        await leadPage.locator('tbody').getByRole('button', { name: /批准|审核发布|Approve|Review/ }).count(),
        0,
        `[${lang}] Team Lead filtering prod releases must see 0 approve/review buttons`
      );

      await leadActionableZero.click();
      assert.equal(await leadPage.locator('tbody tr').count(), 0);
      await leadPage.getByText(zh ? '没有匹配筛选条件的申请单' : 'No matching requests').waitFor();

      await leadPage.getByRole('button', { name: zh ? '重置筛选' : 'Reset' }).first().click();
      await leadPage.getByRole('button', { name: `${zh ? '全部待审批' : 'All pending'} (2)` }).waitFor();
      await leadPage.locator('tbody').getByRole('button', { name: zh ? '批准并下发' : 'Approve' }).click();
      const approveModal = leadPage.getByRole('dialog', { name: zh ? '批准并下发' : 'Approve & Provision' });
      await approveModal.waitFor();
      await approveModal.getByRole('button', { name: zh ? '确认批准并下发' : 'Approve & Provision' }).click();

      await leadPage.getByRole('button', { name: `${zh ? '全部待审批' : 'All pending'} (1)` }).waitFor();
      await leadPage.getByRole('button', { name: `${zh ? '待我处理' : 'Actionable by me'} (0)` }).waitFor();

      await leadPage.locator('.kb-section-tabs').getByRole('button', { name: zh ? '申请记录' : 'Request History' }).click();
      await leadPage.getByRole('button', { name: `${zh ? '全部' : 'All'} (5)` }).waitFor();
      await leadPage.getByRole('button', { name: `${zh ? '人工批准' : 'Manual approved'} (2)` }).waitFor();
      assert.equal(await leadPage.locator('tbody tr').count(), 5);
      assert((await leadPage.locator('tbody').innerText()).includes('dev-pgdata'), `[${lang}] newly approved request appears in History`);
      assert(!(await leadPage.locator('tbody').innerText()).includes('v1.0.2'), `[${lang}] pending v1.0.2 must NOT appear in History`);

      await leadPage.locator('input[type="search"]').fill('req-order-102');
      assert.equal(await leadPage.locator('tbody tr').count(), 0);
      const jumpToPending = leadPage.getByRole('button', {
        name: zh ? '待审批队列中有 1 条匹配项 →' : '1 matching in pending queue →',
      });
      await jumpToPending.waitFor();
      await jumpToPending.click();
      await leadPage.getByRole('button', { name: `${zh ? '全部待审批' : 'All pending'} (1)` }).waitFor();
      assert.equal(await leadPage.locator('tbody tr').count(), 1);

      failLeadRequests = true;
      await leadPage.locator('main').getByRole('button', { name: zh ? '刷新' : 'Refresh' }).click();
      const approvalsAlert = leadPage
        .locator('main [role="alert"]')
        .filter({ hasText: zh ? '未能读取申请单记录' : 'Unable to load requests' });
      await approvalsAlert.waitFor();
      assert(!(await leadPage.locator('main').innerText()).includes('(0)'));
      failLeadRequests = false;
      await approvalsAlert.getByRole('button', { name: zh ? '重试' : 'Retry' }).click();
      await leadPage.getByRole('button', { name: `${zh ? '全部待审批' : 'All pending'} (1)` }).waitFor();
      assert.equal(await leadPage.locator('tbody tr').count(), 1);

      assert.deepEqual(leadCtx.pageErrors, []);
      await leadCtx.context.close();
    }
  } finally {
    await browser.close();
  }
});
