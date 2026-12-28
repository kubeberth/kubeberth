import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const nodeRequire = createRequire(import.meta.url);
const React = nodeRequire('react');
const { renderToStaticMarkup } = nodeRequire('react-dom/server');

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

const onboard = loadTsModule('components/onboardState.ts');

test('classifyClusterGateway checks exact configured gateway namespace/name and ignores unrelated ready gateways', () => {
  assert.equal(onboard.classifyClusterGateway('', { adapters: [] }), 'unconfigured');
  assert.equal(onboard.classifyClusterGateway('none', { adapters: [] }), 'unconfigured');
  assert.equal(onboard.classifyClusterGateway('envoy-gateway', null, true), 'unknown');

  // Unrelated ready gateway must NOT mark the user's configured gateway as ok
  assert.equal(
    onboard.classifyClusterGateway(
      'envoy-gateway',
      {
        adapters: [
          {
            id: 'envoy-gateway',
            active: true,
            apiDetected: true,
            controllerReady: true,
            entrypointReady: true,
            readyGateways: ['other-ns/other-gw'],
          },
        ],
      },
      false,
      { namespace: 'kubeberth-system', name: 'kubeberth-gateway' }
    ),
    'not-ready'
  );

  // Exact namespace/name match marks ok
  assert.equal(
    onboard.classifyClusterGateway(
      'envoy-gateway',
      {
        adapters: [
          {
            id: 'envoy-gateway',
            active: true,
            apiDetected: true,
            controllerReady: true,
            entrypointReady: true,
            readyGateways: ['kubeberth-system/kubeberth-gateway'],
          },
        ],
      },
      false,
      { namespace: 'kubeberth-system', name: 'kubeberth-gateway' }
    ),
    'ok'
  );

  // Missing readyGateways array when specific gateway configured -> unknown
  assert.equal(
    onboard.classifyClusterGateway(
      'envoy-gateway',
      {
        adapters: [
          {
            id: 'envoy-gateway',
            active: true,
            apiDetected: true,
            controllerReady: true,
            entrypointReady: true,
          },
        ],
      },
      false,
      { namespace: 'kubeberth-system', name: 'kubeberth-gateway' }
    ),
    'unknown'
  );

  // CRD-only -> crd-only
  assert.equal(
    onboard.classifyClusterGateway('gateway-api', {
      adapters: [
        {
          id: 'gateway-api',
          active: true,
          apiDetected: true,
          httpRouteReady: true,
          controllerReady: false,
          entrypointReady: false,
        },
      ],
    }),
    'crd-only'
  );
});

test('computeOnboardProgress rejects revoked, expired, and other-space tokens, and blocks zero-space verification', () => {
  const now = Date.parse('2026-12-27T06:00:00Z');

  // Zero spaces: verifiedDeploy=true must still NOT complete step 5
  const zeroSpace = onboard.computeOnboardProgress({
    zh: true,
    admin: true,
    clusters: [{ id: 'c1', name: 'dev', status: 'connected', poolConfig: { gatewayPlugin: 'none' } }],
    teams: [{ id: 't1', name: 'Default Team' }],
    spaces: [],
    tokens: [{ id: 'tk1', spaceId: 'other-space', revoked: false }],
    registries: [],
    gatewayStates: { c1: 'unconfigured' },
    verifiedDeploy: true,
    now,
  });
  assert.equal(zeroSpace.steps[3].done, false);
  assert.equal(zeroSpace.steps[4].done, false);
  assert.equal(zeroSpace.allDone, false);

  // Revoked, expired, and other-space tokens must NOT satisfy step 4
  const invalidTokens = onboard.computeOnboardProgress({
    zh: true,
    admin: true,
    clusters: [{ id: 'c1', name: 'dev', status: 'connected', poolConfig: { gatewayPlugin: 'none' } }],
    teams: [{ id: 't1', name: 'Default Team' }],
    spaces: [{ id: 's1', name: 'demo', clusterId: 'c1', teamId: 't1', namespace: 'demo' }],
    tokens: [
      { id: 'revoked', spaceId: 's1', revoked: true },
      { id: 'expired', spaceId: 's1', revoked: false, expiresAt: '2026-12-26T00:00:00Z' },
      { id: 'other', spaceId: 's2', revoked: false },
    ],
    registries: [],
    gatewayStates: { c1: 'unconfigured' },
    verifiedDeploy: false,
    now,
  });
  assert.equal(invalidTokens.steps[3].done, false);

  // Valid token for scoped space marks step 4 as 已签发
  const validToken = onboard.computeOnboardProgress({
    zh: true,
    admin: true,
    clusters: [{ id: 'c1', name: 'dev', status: 'connected', poolConfig: { gatewayPlugin: 'none' } }],
    teams: [{ id: 't1', name: 'Default Team' }],
    spaces: [{ id: 's1', name: 'demo', clusterId: 'c1', teamId: 't1', namespace: 'demo' }],
    tokens: [{ id: 'ok', spaceId: 's1', revoked: false, expiresAt: '2027-01-10T00:00:00Z' }],
    registries: [],
    gatewayStates: { c1: 'unconfigured' },
    verifiedDeploy: true,
    now,
  });
  assert.equal(validToken.steps[3].done, true);
  assert.equal(validToken.steps[3].stateLabel, '已签发');
  assert.match(validToken.steps[3].info, /已签发/);
  assert.equal(validToken.steps[4].done, true);
  assert.match(validToken.steps[4].info, /管理员本人确认/);
  assert.equal(validToken.allDone, true);
});

test('buildOnboardVerifyStorageKey isolates by user, cluster, and space', () => {
  const k1 = onboard.buildOnboardVerifyStorageKey('admin:t1', 'c1', 's1');
  const k2 = onboard.buildOnboardVerifyStorageKey('admin:t2', 'c1', 's1');
  const k3 = onboard.buildOnboardVerifyStorageKey('admin:t1', 'c2', 's1');
  const k4 = onboard.buildOnboardVerifyStorageKey('admin:t1', 'c1', 's2');
  assert.notEqual(k1, k2);
  assert.notEqual(k1, k3);
  assert.notEqual(k1, k4);
});

test('FirstDeployment uses LucideIcon typing, defaults existing users collapsed, and exposes reopen/confirm actions', () => {
  const firstSrc = readFileSync(resolve(srcDir, 'components/FirstDeployment.tsx'), 'utf8');
  assert.match(firstSrc, /import type \{ LucideIcon \} from 'lucide-react'/);
  assert.match(firstSrc, /new Map<OnboardStep\['id'\], LucideIcon>/);
  assert.match(firstSrc, /new Map<OnboardEnvRow\['id'\], LucideIcon>/);
  assert.match(firstSrc, /我已验证访问/);
  assert.match(firstSrc, /重新打开引导/);

  const iconMock = new Proxy({}, { get: () => () => null });
  const mod = loadTsModule('components/FirstDeployment.tsx', {
    'lucide-react': iconMock,
    './ProductionReview': { isProduction: () => false },
    './StageArt': { StageArt: () => null },
    './SetupGuide': { guideURL: () => 'https://kubeberth.github.io/guide/first-deployment' },
    './onboardState': onboard,
  });

  // New single-space setup: expanded with manual confirm button
  const expandedHtml = renderToStaticMarkup(
    React.createElement(mod.OnboardContinuationCard, {
      zh: true,
      admin: true,
      clusters: [{ id: 'c1', name: 'dev', status: 'connected', poolConfig: { gatewayPlugin: 'envoy-gateway' } }],
      teams: [{ id: 't1', name: 'Default Team' }],
      spaces: [{ id: 's1', name: 'demo', clusterId: 'c1', teamId: 't1', namespace: 'demo' }],
      tokens: [],
      registries: [],
      gatewayStates: { c1: 'crd-only' },
      isExistingEnv: false,
    })
  );
  assert.match(expandedHtml, /第 4 步 · 邀请成员领包/);
  assert.match(expandedHtml, /第 5 步 · 首次部署并验证访问/);
  assert.match(expandedHtml, /我已验证访问/);

  // Existing environment: defaults collapsed with expand button
  const collapsedHtml = renderToStaticMarkup(
    React.createElement(mod.OnboardContinuationCard, {
      zh: true,
      admin: true,
      clusters: [{ id: 'c1', name: 'dev', status: 'connected', poolConfig: { gatewayPlugin: 'none' } }],
      teams: [{ id: 't1', name: 'Default Team' }],
      spaces: [
        { id: 's1', name: 'demo1', clusterId: 'c1', teamId: 't1', namespace: 'demo1' },
        { id: 's2', name: 'demo2', clusterId: 'c1', teamId: 't1', namespace: 'demo2' },
      ],
      tokens: [],
      registries: [],
      gatewayStates: { c1: 'unconfigured' },
      isExistingEnv: true,
    })
  );
  assert.match(collapsedHtml, /引导清单已折叠/);
  assert.match(collapsedHtml, /展开引导/);
});

test('onboardState streamlines copy, uses neutral tone for unconfigured items, and links Git row to bound space', () => {
  // Multiple spaces where the SECOND space has sourceRef bound -> must link to s2, not s1
  const boundRes = onboard.computeOnboardProgress({
    zh: true,
    admin: true,
    clusters: [{ id: 'c1', name: 'dev', status: 'connected', poolConfig: { gatewayPlugin: 'none' } }],
    teams: [{ id: 't1', name: 'Default Team' }],
    spaces: [
      { id: 's1', name: 'unbound', clusterId: 'c1', teamId: 't1', namespace: 'unbound' },
      { id: 's2', name: 'bound', clusterId: 'c1', teamId: 't1', namespace: 'bound', sourceRef: 'https://github.com/org/repo.git' },
    ],
    tokens: [],
    registries: [],
    gatewayStates: { c1: 'unconfigured' },
  });
  assert.equal(boundRes.envRows[0].tone, 'neutral');
  assert.equal(boundRes.envRows[1].tone, 'neutral');
  assert.equal(boundRes.envRows[2].href, '#/spaces/s2');
  assert.equal(boundRes.envRows[2].actionLabel, '查看绑定空间');

  // Multiple unbound spaces -> must link to #/spaces list, not guess s1
  const multiUnbound = onboard.computeOnboardProgress({
    zh: true,
    admin: true,
    clusters: [{ id: 'c1', name: 'dev', status: 'connected', poolConfig: { gatewayPlugin: 'none' } }],
    teams: [{ id: 't1', name: 'Default Team' }],
    spaces: [
      { id: 's1', name: 'a', clusterId: 'c1', teamId: 't1', namespace: 'a' },
      { id: 's2', name: 'b', clusterId: 'c1', teamId: 't1', namespace: 'b' },
    ],
    tokens: [],
    registries: [],
    gatewayStates: { c1: 'unconfigured' },
  });
  assert.equal(multiUnbound.envRows[2].href, '#/spaces');
  assert.equal(multiUnbound.envRows[2].actionLabel, '选择空间绑定');

  // Streamlined Step 2 copy without repeated 可选 / 可跳过
  assert.equal(boundRes.steps[1].label, '准备研发环境');
  assert.equal(boundRes.steps[1].stateLabel, '可跳过');
  assert.match(boundRes.steps[1].info, /再补配/);
  for (const row of boundRes.envRows) {
    assert.doesNotMatch(row.purpose, /可选|可跳过|optional|skip/i);
  }
});

test('App, OverviewView, and FirstDeployment isolate verify/collapse keys per user id/username without shared fallback', () => {
  const appSrc = readFileSync(resolve(srcDir, 'App.tsx'), 'utf8');
  assert.match(appSrc, /currentUserKey=\{user\.id\?\.trim\(\) \|\| user\.username\?\.trim\(\) \|\| ''\}/);

  const overviewSrc = readFileSync(resolve(srcDir, 'components/OverviewView.tsx'), 'utf8');
  assert.match(overviewSrc, /currentUserKey\?: string;/);
  assert.match(overviewSrc, /userScope=\{currentUserKey \|\| ''\}/);
  assert.doesNotMatch(overviewSrc, /admin:\$\{currentTeamId\}/);

  const firstSrc = readFileSync(resolve(srcDir, 'components/FirstDeployment.tsx'), 'utf8');
  assert.match(firstSrc, /userScope = ''/);
  assert.doesNotMatch(firstSrc, /userScope = 'admin'/);
  assert.match(firstSrc, /primarySpace\.namespace/);
  assert.match(firstSrc, /verifiedState\.key === verifyKey/);
  assert.match(firstSrc, /collapsedState\.key === collapseKey/);

  // Same team, different users, missing userScope, and different namespaces must not share verification state
  const kUserA = onboard.buildOnboardVerifyStorageKey('user-a', 'c1', 's1:ns-a');
  const kUserB = onboard.buildOnboardVerifyStorageKey('user-b', 'c1', 's1:ns-a');
  const kOtherNs = onboard.buildOnboardVerifyStorageKey('user-a', 'c1', 's1:ns-b');
  assert.notEqual(kUserA, kUserB);
  assert.notEqual(kUserA, kOtherNs);
});

test('useWorkbench passes configured gateway namespace/name and keeps bounded queries', () => {
  const wbSrc = readFileSync(resolve(srcDir, 'components/useWorkbench.ts'), 'utf8');
  assert.match(wbSrc, /classifyClusterGateway/);
  assert.match(wbSrc, /gatewayNamespace/);
  assert.match(wbSrc, /gatewayName/);
  assert.doesNotMatch(wbSrc, /res\.gatewayClasses\?\.length\s*&&\s*res\.gateways\?\.length/);
  assert.match(wbSrc, /production\.slice\(0, 6\)/);
  assert.match(wbSrc, /configuredGateways\.slice\(0, 4\)/);
});
