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

function loadTsModule(relPath, cache = new Map()) {
  const fullPath = resolve(srcDir, relPath);
  if (cache.has(fullPath)) return cache.get(fullPath).exports;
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
  cache.set(fullPath, mod);
  const localRequire = (spec) => {
    if (spec.startsWith('./') || spec.startsWith('../')) {
      const target = resolve(dirname(fullPath), spec.endsWith('.ts') || spec.endsWith('.tsx') ? spec : `${spec}.ts`);
      return loadTsModule(target, cache);
    }
    return nodeRequire(spec);
  };
  const fn = new Function('require', 'module', 'exports', transpiled);
  fn(localRequire, mod, mod.exports);
  return mod.exports;
}

const flow = loadTsModule('components/gatewaySetupFlow.ts');

test('parseGatewayApiVersion parses standard semver strings and rejects malformed/missing values', () => {
  assert.deepEqual(flow.parseGatewayApiVersion('v1.7.0'), { raw: 'v1.7.0', major: 1, minor: 7, patch: 0 });
  assert.deepEqual(flow.parseGatewayApiVersion('1.7.1'), { raw: 'v1.7.1', major: 1, minor: 7, patch: 1 });
  assert.deepEqual(flow.parseGatewayApiVersion('v1.6.1-rc1'), { raw: 'v1.6.1-rc1', major: 1, minor: 6, patch: 1 });
  assert.equal(flow.parseGatewayApiVersion(''), null);
  assert.equal(flow.parseGatewayApiVersion(undefined), null);
  assert.equal(flow.parseGatewayApiVersion(null), null);
  assert.equal(flow.parseGatewayApiVersion('unknown'), null);
});

test('evaluateGatewayCompatibility blocks Envoy and recommends Traefik on v1.7+', () => {
  for (const ver of ['v1.7.0', 'v1.7.1', '1.8.0']) {
    const envoyZh = flow.evaluateGatewayCompatibility('envoy-gateway', ver, true);
    assert.equal(envoyZh.status, 'blocked');
    assert.equal(envoyZh.recommended, false);
    assert.match(envoyZh.reason, /1\.6\.1/);
    assert.match(envoyZh.reason, /禁用/);

    const envoyEn = flow.evaluateGatewayCompatibility('envoy-gateway', ver, false);
    assert.equal(envoyEn.status, 'blocked');
    assert.match(envoyEn.reason, /disabled/i);

    const traefikZh = flow.evaluateGatewayCompatibility('traefik', ver, true);
    assert.equal(traefikZh.status, 'allowed');
    assert.equal(traefikZh.recommended, true);
    assert.match(traefikZh.badgeLabel, /推荐/);
  }
});

test('evaluateGatewayCompatibility allows Envoy and blocks Traefik on v1.6.1', () => {
  const envoy = flow.evaluateGatewayCompatibility('envoy-gateway', 'v1.6.1', false);
  assert.equal(envoy.status, 'allowed');
  assert.equal(envoy.recommended, false);

  const traefik = flow.evaluateGatewayCompatibility('traefik', 'v1.6.1', true);
  assert.equal(traefik.status, 'blocked');
  assert.equal(traefik.recommended, false);
  assert.match(traefik.reason, /1\.7\+/);
});

test('evaluateGatewayCompatibility does not falsely block or recommend when gatewayApiVersion is unknown', () => {
  for (const ver of [undefined, '', 'not-a-version']) {
    const envoy = flow.evaluateGatewayCompatibility('envoy-gateway', ver, true);
    assert.equal(envoy.status, 'unknown');
    assert.equal(envoy.recommended, false);

    const traefik = flow.evaluateGatewayCompatibility('traefik', ver, true);
    assert.equal(traefik.status, 'unknown');
    assert.equal(traefik.recommended, false);
  }
});

test('partitionClusterCatalog separates Traefik/Envoy from Zot local-registry trial', () => {
  const entries = [
    { id: 'envoy-gateway', name: 'envoy-gateway', category: 'gateway', gatewayKind: 'envoy-gateway' },
    { id: 'local-registry', name: 'local-registry', category: 'registry' },
    { id: 'traefik', name: 'traefik', category: 'gateway', gatewayKind: 'traefik' },
    { id: 'metrics-helper', name: 'metrics-helper', category: 'addon' },
  ];
  const parted = flow.partitionClusterCatalog(entries);
  assert.deepEqual(parted.gatewayControllers.map((e) => e.id), ['traefik', 'envoy-gateway']);
  assert.deepEqual(parted.registryTrials.map((e) => e.id), ['local-registry']);
  assert.deepEqual(parted.others.map((e) => e.id), ['metrics-helper']);
});

test('deriveGatewaySetupStep guides each lifecycle state accurately', () => {
  const baseAdapter = {
    id: 'gateway-api',
    name: 'Kubernetes Gateway API (Standard)',
    category: 'gateway-api',
    supportsHttp: true,
    supportsTcp: false,
    httpRouteReady: true,
    tcpRouteReady: false,
    detected: false,
    apiDetected: false,
    controllerReady: false,
    entrypointReady: false,
    active: false,
    acceptedClasses: [],
    readyGateways: [],
  };

  // Fresh cluster: shows skip hint
  const notInstalled = flow.deriveGatewaySetupStep({
    hasCluster: true,
    loading: false,
    error: '',
    adapters: [baseAdapter],
    watch: null,
    activeClusterId: 'c1',
    zh: true,
  });
  assert.equal(notInstalled.id, 'not-installed');
  assert.match(notInstalled.summary, /仅内网/);

  // CRD only
  const crdOnly = flow.deriveGatewaySetupStep({
    hasCluster: true,
    loading: false,
    error: '',
    adapters: [{ ...baseAdapter, detected: true, apiDetected: true }],
    watch: null,
    activeClusterId: 'c1',
    zh: false,
  });
  assert.equal(crdOnly.id, 'api-only-no-controller');
  assert.match(crdOnly.summary, /skip/i);

  // Post-install waiting: must not claim usable
  const waiting = flow.deriveGatewaySetupStep({
    hasCluster: true,
    loading: false,
    error: '',
    adapters: [baseAdapter],
    watch: {
      clusterId: 'c1',
      pluginId: 'traefik',
      startedAt: 1,
      attempts: 2,
      maxAttempts: 12,
      status: 'waiting',
    },
    activeClusterId: 'c1',
    zh: true,
  });
  assert.equal(waiting.id, 'waiting-controller');
  assert.match(waiting.summary, /2\/12/);
  assert.match(waiting.summary, /不代表网关可用/);

  // Watch belongs to another cluster: must not leak across cluster switch
  const otherClusterWatch = flow.deriveGatewaySetupStep({
    hasCluster: true,
    loading: false,
    error: '',
    adapters: [baseAdapter],
    watch: {
      clusterId: 'c1',
      pluginId: 'traefik',
      startedAt: 1,
      attempts: 2,
      maxAttempts: 12,
      status: 'waiting',
    },
    activeClusterId: 'c2',
    zh: true,
  });
  assert.equal(otherClusterWatch.id, 'not-installed');

  // Timeout
  const timeout = flow.deriveGatewaySetupStep({
    hasCluster: true,
    loading: false,
    error: '',
    adapters: [baseAdapter],
    watch: {
      clusterId: 'c1',
      pluginId: 'traefik',
      startedAt: 1,
      attempts: 12,
      maxAttempts: 12,
      status: 'timeout',
    },
    activeClusterId: 'c1',
    zh: false,
  });
  assert.equal(timeout.id, 'wait-timeout');
  assert.equal(timeout.nextActionLabel, 'Re-check');

  // Controller ready, default not selected
  const needSelect = flow.deriveGatewaySetupStep({
    hasCluster: true,
    loading: false,
    error: '',
    adapters: [
      baseAdapter,
      { ...baseAdapter, id: 'traefik', name: 'Traefik', detected: true, apiDetected: true, controllerReady: true, acceptedClasses: ['kubeberth-traefik'] },
    ],
    watch: null,
    activeClusterId: 'c1',
    zh: true,
  });
  assert.equal(needSelect.id, 'controller-ready-need-select');
  assert.match(needSelect.summary, /不会自动切换/);

  // Selected & controller ready, entrypoint missing
  const needEntrypoint = flow.deriveGatewaySetupStep({
    hasCluster: true,
    loading: false,
    error: '',
    adapters: [
      baseAdapter,
      { ...baseAdapter, id: 'traefik', name: 'Traefik', detected: true, apiDetected: true, controllerReady: true, entrypointReady: false, active: true, acceptedClasses: ['kubeberth-traefik'] },
    ],
    watch: null,
    activeClusterId: 'c1',
    zh: false,
  });
  assert.equal(needEntrypoint.id, 'controller-ready-need-entrypoint');
  assert.equal(needEntrypoint.nextActionLabel, 'Create default gateway');

  // Ready
  const ready = flow.deriveGatewaySetupStep({
    hasCluster: true,
    loading: false,
    error: '',
    adapters: [
      baseAdapter,
      {
        ...baseAdapter,
        id: 'traefik',
        name: 'Traefik',
        detected: true,
        apiDetected: true,
        controllerReady: true,
        entrypointReady: true,
        active: true,
        acceptedClasses: ['kubeberth-traefik'],
        readyGateways: ['kubeberth-system/kubeberth-gateway'],
      },
    ],
    watch: null,
    activeClusterId: 'c1',
    zh: true,
  });
  assert.equal(ready.id, 'ready');
  assert.match(ready.summary, /无需重复安装/);
});

test('shouldApplyClusterResponse prevents cross-cluster and stale updates', () => {
  assert.equal(flow.shouldApplyClusterResponse(3, 3, 'c1', 'c1'), true);
  assert.equal(flow.shouldApplyClusterResponse(2, 3, 'c1', 'c1'), false);
  assert.equal(flow.shouldApplyClusterResponse(3, 3, 'c1', 'c2'), false);
  assert.equal(flow.shouldApplyClusterResponse(3, 3, '', ''), false);
});

test('dedupeAcceptedAdapters hides generic gateway-api wrapper when concrete controller covers the accepted class', () => {
  const generic = {
    id: 'gateway-api',
    name: 'Kubernetes Gateway API (Standard)',
    category: 'gateway-api',
    supportsHttp: true,
    supportsTcp: false,
    httpRouteReady: true,
    tcpRouteReady: false,
    detected: true,
    apiDetected: true,
    controllerReady: true,
    entrypointReady: false,
    active: false,
    acceptedClasses: ['kubeberth-traefik'],
    readyGateways: [],
  };
  const traefik = {
    ...generic,
    id: 'traefik',
    name: 'Traefik (Gateway API)',
    acceptedClasses: ['kubeberth-traefik'],
  };

  assert.deepEqual(
    flow.dedupeAcceptedAdapters([generic, traefik]).map((g) => g.id),
    ['traefik']
  );

  // Unknown extra class keeps generic gateway-api available
  const genericExtra = { ...generic, acceptedClasses: ['kubeberth-traefik', 'custom-class'] };
  assert.deepEqual(
    flow.dedupeAcceptedAdapters([genericExtra, traefik]).map((g) => g.id),
    ['traefik', 'gateway-api']
  );

  // Only unknown class with no concrete controller keeps generic gateway-api
  const onlyUnknown = { ...generic, acceptedClasses: ['custom-class'] };
  assert.deepEqual(
    flow.dedupeAcceptedAdapters([onlyUnknown]).map((g) => g.id),
    ['gateway-api']
  );
});

test('sanitizeCatalogError redacts raw DNS IPs, URLs, and bearer tokens', () => {
  const raw = 'fetch plugin index https://kubeberth.github.io/plugins/index.json: Get "https://kubeberth.github.io/plugins/index.json": dial tcp: lookup kubeberth.github.io on 127.0.0.11:53: server misbehaving Bearer secret123';
  const cleaned = flow.sanitizeCatalogError(raw);
  assert.doesNotMatch(cleaned, /127\.0\.0\.11:53/);
  assert.doesNotMatch(cleaned, /https:\/\//);
  assert.doesNotMatch(cleaned, /secret123/);
  assert.match(cleaned, /\[dns\]/);
  assert.match(cleaned, /\[redacted\]/);
});

test('PluginsView source guards cluster switching, reads gatewayApiVersion, separates Zot, and never auto-switches default', () => {
  const src = readFileSync(resolve(srcDir, 'components/PluginsView.tsx'), 'utf8');
  assert.match(src, /gatewayApiVersion/);
  assert.match(src, /shouldApplyClusterResponse/);
  assert.match(src, /dedupeAcceptedAdapters/);
  assert.match(src, /sanitizeCatalogError/);
  assert.match(src, /startGatewayWatch/);
  assert.match(src, /mode:\s*'entrypoint'/);
  assert.match(src, /isTargetGatewayReady/);
  assert.match(src, /isTargetControllerAccepted/);
  assert.match(src, /httpRouteReadyKnown/);
  assert.match(src, /startPostInstallWatch/);
  assert.match(src, /partitionClusterCatalog/);
  assert.match(src, /registryTrials/);
  assert.match(src, /evaluateGatewayCompatibility/);
  assert.match(src, /setGatewayApiVersion\(undefined\)/);
  assert.match(src, /setWatch\(null\)/);
  assert.match(src, /lockedClusterId/);
  assert.match(src, /不会自动切换/);
  assert.match(src, /非开箱即用/);
  assert.match(src, /可能自动初始化默认网关入口/);
  assert.doesNotMatch(src, /复用已有网关（重新探测）/);
  // Must not auto-call updateClusterPoolConfig inside handleInstallCatalog
  const installFn = src.slice(src.indexOf('const handleInstallCatalog'), src.indexOf('const handleInstallTgz'));
  assert.doesNotMatch(installFn, /updateClusterPoolConfig/);
});

test('target controller and entrypoint readiness checks do not stop prematurely for unrelated resources', () => {
  const traefik = {
    id: 'traefik',
    name: 'Traefik',
    category: 'gateway-api',
    supportsHttp: true,
    supportsTcp: false,
    httpRouteReady: true,
    tcpRouteReady: false,
    detected: true,
    apiDetected: true,
    controllerReady: true,
    entrypointReady: true,
    active: false,
    acceptedClasses: ['kubeberth-traefik'],
    readyGateways: ['other-ns/other-gw'],
  };
  const envoyNotReady = {
    id: 'envoy-gateway',
    name: 'Envoy Gateway',
    category: 'gateway-api',
    supportsHttp: true,
    supportsTcp: true,
    httpRouteReady: true,
    tcpRouteReady: false,
    detected: true,
    apiDetected: true,
    controllerReady: false,
    entrypointReady: false,
    active: true,
    acceptedClasses: [],
    readyGateways: [],
  };
  assert.equal(flow.isTargetControllerAccepted([traefik, envoyNotReady], 'envoy-gateway'), false);
  assert.equal(flow.isTargetControllerAccepted([traefik, envoyNotReady], 'traefik'), true);

  // Envoy Accepted but target Gateway not yet Ready
  const envoyAcceptedSlow = { ...envoyNotReady, controllerReady: true, acceptedClasses: ['eg'] };
  assert.equal(
    flow.isTargetGatewayReady([traefik, envoyAcceptedSlow], 'envoy-gateway', 'kubeberth-system/kubeberth-gateway'),
    false
  );
  // Ready only when exact target namespace/name is in readyGateways of exact target adapter
  const envoyReadyWrongGw = { ...envoyAcceptedSlow, entrypointReady: true, readyGateways: ['other-ns/other-gw'] };
  assert.equal(
    flow.isTargetGatewayReady([envoyReadyWrongGw], 'envoy-gateway', 'kubeberth-system/kubeberth-gateway'),
    false
  );
  const envoyReadyExact = { ...envoyAcceptedSlow, entrypointReady: true, readyGateways: ['kubeberth-system/kubeberth-gateway'] };
  assert.equal(
    flow.isTargetGatewayReady([envoyReadyExact], 'envoy-gateway', 'kubeberth-system/kubeberth-gateway'),
    true
  );
});

test('deriveGatewaySetupStep distinguishes waiting-entrypoint, entrypoint-not-ready, entrypoint-timeout, and missing entrypoint', () => {
  const envoyAccepted = {
    id: 'envoy-gateway',
    name: 'Envoy Gateway',
    category: 'gateway-api',
    supportsHttp: true,
    supportsTcp: true,
    httpRouteReady: true,
    tcpRouteReady: false,
    detected: true,
    apiDetected: true,
    controllerReady: true,
    entrypointReady: false,
    active: true,
    acceptedClasses: ['eg'],
    readyGateways: [],
  };
  const key = 'kubeberth-system/kubeberth-gateway';

  const waiting = flow.deriveGatewaySetupStep({
    hasCluster: true,
    loading: false,
    error: '',
    adapters: [envoyAccepted],
    clusterGateways: [key],
    targetGatewayKey: key,
    watch: {
      clusterId: 'c1',
      pluginId: 'envoy-gateway',
      mode: 'entrypoint',
      targetGatewayKey: key,
      startedAt: 1,
      attempts: 3,
      maxAttempts: 24,
      status: 'waiting',
    },
    activeClusterId: 'c1',
    zh: true,
  });
  assert.equal(waiting.id, 'waiting-entrypoint');
  assert.match(waiting.summary, /3\/24/);
  assert.match(waiting.summary, /无需重复创建/);

  const timeout = flow.deriveGatewaySetupStep({
    hasCluster: true,
    loading: false,
    error: '',
    adapters: [envoyAccepted],
    clusterGateways: [key],
    targetGatewayKey: key,
    watch: {
      clusterId: 'c1',
      pluginId: 'envoy-gateway',
      mode: 'entrypoint',
      targetGatewayKey: key,
      startedAt: 1,
      attempts: 24,
      maxAttempts: 24,
      status: 'timeout',
    },
    activeClusterId: 'c1',
    zh: true,
  });
  assert.equal(timeout.id, 'entrypoint-timeout');
  assert.match(timeout.summary, /负载均衡地址/);
  assert.match(timeout.summary, /请勿重复创建/);

  const existsNotReady = flow.deriveGatewaySetupStep({
    hasCluster: true,
    loading: false,
    error: '',
    adapters: [envoyAccepted],
    clusterGateways: [key],
    targetGatewayKey: key,
    watch: null,
    activeClusterId: 'c1',
    zh: true,
  });
  assert.equal(existsNotReady.id, 'entrypoint-not-ready');
  assert.match(existsNotReady.summary, /请勿重复创建/);

  const missingEntrypoint = flow.deriveGatewaySetupStep({
    hasCluster: true,
    loading: false,
    error: '',
    adapters: [envoyAccepted],
    clusterGateways: [],
    targetGatewayKey: key,
    watch: null,
    activeClusterId: 'c1',
    zh: true,
  });
  assert.equal(missingEntrypoint.id, 'controller-ready-need-entrypoint');
  assert.equal(missingEntrypoint.nextActionLabel, '创建默认网关入口');
});

test('evaluateGatewayCompatibility blocks Traefik when HTTPRoute CRD is definitively missing, not when detection failed', () => {
  const blocked = flow.evaluateGatewayCompatibility('traefik', undefined, true, {
    httpRouteReadyKnown: true,
    httpRouteReady: false,
  });
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.reason, /HTTPRoute CRD/);

  const unknown = flow.evaluateGatewayCompatibility('traefik', undefined, true, {
    httpRouteReadyKnown: false,
    httpRouteReady: false,
  });
  assert.equal(unknown.status, 'unknown');
  assert.doesNotMatch(unknown.badgeLabel, /缺少/);
});

test('PluginsView setWatch updates ref synchronously without React updater side effects and guards stale watch generations', async () => {
  const src = readFileSync(resolve(srcDir, 'components/PluginsView.tsx'), 'utf8');
  // Must NOT mutate watchStateRef.current inside setPostInstallWatch updater
  const setWatchBlock = src.slice(src.indexOf('const setWatch ='), src.indexOf('const stopPostInstallWatch ='));
  assert.match(setWatchBlock, /watchStateRef\.current\s*=\s*resolved;/);
  assert.match(setWatchBlock, /setPostInstallWatch\(resolved\);/);
  assert.doesNotMatch(setWatchBlock, /setPostInstallWatch\(\s*\(prev\)\s*=>/);

  // Must increment watchGenerationRef on stop and check it before poll, after await, and inside timer
  assert.match(src, /const watchGenerationRef = React\.useRef\(0\);/);
  const stopBlock = src.slice(src.indexOf('const stopPostInstallWatch ='), src.indexOf('const loadGateways ='));
  assert.match(stopBlock, /watchGenerationRef\.current\+\+;/);
  const startBlock = src.slice(src.indexOf('const startGatewayWatch ='), src.indexOf('const startPostInstallWatch ='));
  assert.match(startBlock, /const watchGen = watchGenerationRef\.current;/);
  const genChecks = startBlock.match(/watchGen !== watchGenerationRef\.current/g) || [];
  assert.ok(genChecks.length >= 3, `Expected >=3 watchGenerationRef checks in startGatewayWatch, got ${genChecks.length}`);

  // Simulate React 18 deferred batching against the exact setWatch + generation pattern
  let renderedWatch = null;
  const pendingStateUpdates = [];
  const setPostInstallWatch = (val) => pendingStateUpdates.push(val);
  const watchStateRef = { current: null };
  const watchGenerationRef = { current: 0 };
  const activeClusterIdRef = { current: 'c1' };
  const scheduled = [];
  let timerId = 0;
  let calls = 0;

  const setWatch = (next) => {
    const resolved = typeof next === 'function' ? next(watchStateRef.current) : next;
    watchStateRef.current = resolved;
    setPostInstallWatch(resolved);
  };
  const stopWatch = () => {
    watchGenerationRef.current++;
    scheduled.length = 0;
  };
  let resolvers = [];
  const fakeLoad = () => new Promise((resolve) => {
    calls++;
    resolvers.push(resolve);
  });

  const startWatch = (cid, pluginId, mode, targetGatewayKey) => {
    stopWatch();
    const watchGen = watchGenerationRef.current;
    setWatch({ clusterId: cid, pluginId, mode, targetGatewayKey, startedAt: 0, attempts: 0, maxAttempts: 5, status: 'waiting' });
    const poll = async (attempt) => {
      if (watchGen !== watchGenerationRef.current || activeClusterIdRef.current !== cid) return;
      if (!watchStateRef.current || watchStateRef.current.clusterId !== cid || watchStateRef.current.mode !== mode) return;
      setWatch((prev) => (prev && prev.clusterId === cid && prev.mode === mode ? { ...prev, attempts: attempt, status: 'waiting' } : prev));
      const snap = await fakeLoad();
      if (watchGen !== watchGenerationRef.current || activeClusterIdRef.current !== cid) return;
      const done = mode === 'entrypoint'
        ? flow.isTargetGatewayReady(snap.adapters, pluginId, targetGatewayKey)
        : flow.isTargetControllerAccepted(snap.adapters, pluginId);
      if (done) {
        stopWatch();
        setWatch(null);
        return;
      }
      scheduled.push({ id: ++timerId, fn: () => { if (watchGen !== watchGenerationRef.current || activeClusterIdRef.current !== cid) return; void poll(attempt + 1); } });
    };
    void poll(1);
  };

  const envoyNotReady = { id: 'envoy-gateway', name: 'Envoy', category: 'gateway-api', supportsHttp: true, supportsTcp: true, httpRouteReady: true, tcpRouteReady: false, detected: true, apiDetected: true, controllerReady: true, entrypointReady: false, active: true, acceptedClasses: ['eg'], readyGateways: [] };
  const envoyReady = { ...envoyNotReady, entrypointReady: true, readyGateways: ['kubeberth-system/kubeberth-gateway'] };

  // Start entrypoint watch WITHOUT flushing React state updates
  startWatch('c1', 'envoy-gateway', 'entrypoint', 'kubeberth-system/kubeberth-gateway');
  assert.equal(calls, 1, 'poll(1) must fire immediately even when React batches setState');
  assert.equal(pendingStateUpdates.length, 2, 'state updates queued for React flush');

  // Resolve attempt 1: controller Accepted, entrypoint NOT ready -> MUST schedule attempt 2
  resolvers.shift()({ adapters: [envoyNotReady] });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(scheduled.length, 1, 'must continue polling when only controller is Accepted');

  // Run attempt 2 and stop watch before attempt 2 resolves -> stale response must NOT schedule attempt 3
  scheduled.shift().fn();
  assert.equal(calls, 2);
  stopWatch();
  resolvers.shift()({ adapters: [envoyNotReady] });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(scheduled.length, 0, 'stale async response must not schedule a new timer after stop');

  // Start fresh watch and resolve attempt 1 as Ready -> stops cleanly and sets null
  startWatch('c1', 'envoy-gateway', 'entrypoint', 'kubeberth-system/kubeberth-gateway');
  assert.equal(calls, 3);
  resolvers.shift()({ adapters: [envoyReady] });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(scheduled.length, 0);
  assert.equal(watchStateRef.current, null);
  renderedWatch = pendingStateUpdates[pendingStateUpdates.length - 1];
  assert.equal(renderedWatch, null);
});

test('formatTcpRouteStatus reports served version without hardcoding v1alpha2 or claiming TCP readiness', () => {
  assert.match(flow.formatTcpRouteStatus({ tcpRouteReady: true, tcpRouteVersion: 'v1' }, true), /TCPRoute v1/);
  assert.match(flow.formatTcpRouteStatus({ tcpRouteReady: true, tcpRouteVersion: 'v1' }, true), /不代表控制器支持 TCP/);
  assert.doesNotMatch(flow.formatTcpRouteStatus({ tcpRouteReady: true, tcpRouteVersion: 'v1' }, false), /v1alpha2/);
  assert.match(flow.formatTcpRouteStatus({ tcpRouteReady: true, tcpRouteVersion: 'v1alpha2' }, false), /TCPRoute v1alpha2/);
  assert.match(flow.formatTcpRouteStatus({ tcpRouteReady: true, tcpRouteVersion: '' }, true), /已检测到 TCPRoute 定义/);
  assert.doesNotMatch(flow.formatTcpRouteStatus({ tcpRouteReady: true, tcpRouteVersion: undefined }, false), /v1alpha2/);
  assert.match(flow.formatTcpRouteStatus({ tcpRouteReady: false }, true), /可选/);

  for (const rel of ['i18n/zh.ts', 'i18n/en.ts', 'components/ClustersView.tsx', 'components/PluginsView.tsx']) {
    const content = readFileSync(resolve(srcDir, rel), 'utf8');
    assert.doesNotMatch(content, /TCPRoute v1alpha2/, `${rel} must not hardcode TCPRoute v1alpha2`);
  }
});
