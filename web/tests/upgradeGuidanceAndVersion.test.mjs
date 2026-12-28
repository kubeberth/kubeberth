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

const guidance = loadTsModule('components/upgradeGuidance.ts');

test('defaultHttpPortForGatewayClass sets 8000 for kubeberth-traefik and preserves 80/fallback for others', () => {
  assert.equal(guidance.defaultHttpPortForGatewayClass('kubeberth-traefik', 80), 8000);
  assert.equal(guidance.defaultHttpPortForGatewayClass('kubeberth-traefik', 8081), 8000);
  assert.equal(guidance.defaultHttpPortForGatewayClass('eg', 80), 80);
  assert.equal(guidance.defaultHttpPortForGatewayClass('eg', 8081), 8081);
  assert.equal(guidance.defaultHttpPortForGatewayClass('', 0), 80);
});

test('supportsChinaMirrorForPlugin hides ineffective mirror toggle for traefik and envoy-gateway', () => {
  assert.equal(guidance.supportsChinaMirrorForPlugin({ id: 'traefik' }), false);
  assert.equal(guidance.supportsChinaMirrorForPlugin({ id: 'envoy-gateway', gatewayKind: 'envoy-gateway' }), false);
  assert.equal(guidance.supportsChinaMirrorForPlugin({ id: 'local-registry' }), true);
});

test('getBuiltinGatewayPackageMeta encodes Traefik 0.1.0 and Envoy 0.1.2 constraints in both languages', () => {
  const traefikZh = guidance.getBuiltinGatewayPackageMeta({ id: 'traefik' }, true);
  assert.equal(traefikZh.packageVersion, '0.1.0');
  assert.equal(traefikZh.expectedControllerVersion, 'v3.8.3');
  assert.equal(traefikZh.gatewayClassName, 'kubeberth-traefik');
  assert.match(traefikZh.compatibilityNote, /1\.7/);
  assert.match(traefikZh.listenerNote, /8000/);
  assert.match(traefikZh.costWarning, /LoadBalancer/);
  assert.match(traefikZh.costWarning, /费用/);
  assert.match(traefikZh.nonSwitchNote, /不会自动切换/);

  const traefikEn = guidance.getBuiltinGatewayPackageMeta({ id: 'traefik' }, false);
  assert.match(traefikEn.costWarning, /billing charges/i);
  assert.match(traefikEn.nonSwitchNote, /does not switch/i);

  const envoyZh = guidance.getBuiltinGatewayPackageMeta({ id: 'envoy-gateway' }, true);
  assert.equal(envoyZh.packageVersion, '0.1.2');
  assert.equal(envoyZh.expectedControllerVersion, 'v1.10.1');
  assert.match(envoyZh.compatibilityNote, /1\.7\+/);
  assert.match(envoyZh.nonSwitchNote, /不会自动切换/);

  const envoyEn = guidance.getBuiltinGatewayPackageMeta({ id: 'envoy-gateway' }, false);
  assert.match(envoyEn.compatibilityNote, /v1\.7\+/);
  assert.match(envoyEn.nonSwitchNote, /does not switch/i);
});

test('getGatewayAdapterState relies strictly on structured fields and treats missing fields as unknown', () => {
  const crdOnly = guidance.getGatewayAdapterState({
    id: 'gateway-api',
    name: 'Kubernetes Gateway API (Standard)',
    category: 'gateway-api',
    supportsHttp: true,
    supportsTcp: false,
    httpRouteReady: true,
    tcpRouteReady: false,
    detected: true,
    apiDetected: true,
    controllerReady: false,
    entrypointReady: false,
    active: false,
    gatewayClasses: ['unaccepted-class'],
    acceptedClasses: [],
    readyGateways: [],
  });
  assert.equal(crdOnly.canSelectDefault, false);
  assert.equal(crdOnly.canCreateEntrypoint, false);
  assert.equal(crdOnly.isUsable, false);

  const noEntrypoint = guidance.getGatewayAdapterState({
    id: 'envoy-gateway',
    name: 'Envoy Gateway',
    category: 'gateway-api',
    supportsHttp: true,
    supportsTcp: true,
    httpRouteReady: true,
    tcpRouteReady: true,
    detected: true,
    apiDetected: true,
    controllerReady: true,
    entrypointReady: false,
    active: true,
    acceptedClasses: ['eg'],
    readyGateways: [],
  });
  assert.equal(noEntrypoint.canSelectDefault, true);
  assert.equal(noEntrypoint.canCreateEntrypoint, true);
  assert.equal(noEntrypoint.isUsable, false);

  const ready = guidance.getGatewayAdapterState({
    id: 'envoy-gateway',
    name: 'Envoy Gateway',
    category: 'gateway-api',
    supportsHttp: true,
    supportsTcp: true,
    httpRouteReady: true,
    tcpRouteReady: true,
    detected: true,
    apiDetected: true,
    controllerReady: true,
    entrypointReady: true,
    active: true,
    acceptedClasses: ['eg'],
    readyGateways: ['kubeberth-system/kubeberth-gateway'],
  });
  assert.equal(ready.canSelectDefault, true);
  assert.equal(ready.isUsable, true);

  const unknown = guidance.getGatewayAdapterState({
    id: 'gateway-api',
    name: 'Kubernetes Gateway API (Standard)',
    category: 'gateway-api',
    supportsHttp: true,
    supportsTcp: false,
    httpRouteReady: true,
    tcpRouteReady: false,
    detected: true,
    active: false,
    gatewayClasses: ['eg'],
  });
  assert.equal(unknown.controllerReady, null);
  assert.equal(unknown.canSelectDefault, false);
});

test('assessComponentUpgradeImpact uses recorded versions only without latest-package fallback', () => {
  const envoyNoExpected = guidance.assessComponentUpgradeImpact(
    { id: 'envoy-gateway', packageVersion: '0.1.1' },
    true
  );
  assert.equal(envoyNoExpected.packageVersion, '0.1.1');
  assert.equal(envoyNoExpected.expectedControllerVersion, undefined);
  assert.equal(envoyNoExpected.controllerVersion, undefined);
  assert.equal(envoyNoExpected.isStandardApiOnly, false);
  assert.equal(envoyNoExpected.officialReleaseUrl, 'https://github.com/envoyproxy/gateway/releases');

  const envoyRecorded = guidance.assessComponentUpgradeImpact(
    { id: 'envoy-gateway', packageVersion: '0.1.2', expectedControllerVersion: 'v1.10.1', controllerVersion: 'v1.9.0' },
    true
  );
  assert.equal(envoyRecorded.expectedControllerVersion, 'v1.10.1');
  assert.equal(envoyRecorded.controllerVersion, 'v1.9.0');

  const gwApi = guidance.assessComponentUpgradeImpact({ id: 'gateway-api' }, true);
  assert.equal(gwApi.isStandardApiOnly, true);
  assert.equal(gwApi.expectedControllerVersion, undefined);
  assert.equal(gwApi.controllerVersion, undefined);

  const unknown = guidance.assessComponentUpgradeImpact({ id: 'custom-unknown-addon' }, true);
  assert.equal(unknown.hasKnownData, false);
  assert.match(unknown.trafficImpact, /影响未知/);
});

test('PlatformVersionView renders real version, official links, concise manual upgrade notice, and collapsed details', () => {
  const renderWithLang = (lang, version, mode) => {
    const mod = loadTsModule('components/PlatformVersionView.tsx', {
      'lucide-react': new Proxy({}, { get: () => () => null }),
      '../i18n': { useI18n: () => ({ lang }) },
    });
    return renderToStaticMarkup(React.createElement(mod.PlatformVersionView, { version, mode }));
  };

  const zhHtml = renderWithLang('zh', 'v0.1.0-beta.6', 'control');
  assert.match(zhHtml, /v0\.1\.0-beta\.6/);
  assert.match(zhHtml, /当前版本支持手动升级。升级平台不会同时升级集群组件。/);
  assert.match(zhHtml, /<details[^>]*>/);
  assert.doesNotMatch(zhHtml, /<details[^>]*\bopen\b/i);
  assert.doesNotMatch(zhHtml, /<button\b/i);
});

test('Actual App, PluginsView, ClustersView, and api code satisfy authorization, install form, and port contracts', () => {
  const appSrc = readFileSync(resolve(srcDir, 'App.tsx'), 'utf8');
  assert.match(appSrc, /activeTab === 'settings' && isGlobalAdmin/);
  assert.match(appSrc, /\['plugins', 'clusters', 'pools', 'audit', 'settings'\]\.includes\(activeTab\) && !isGlobalAdmin/);

  const pluginsSrc = readFileSync(resolve(srcDir, 'components/PluginsView.tsx'), 'utf8');
  assert.match(pluginsSrc, /getBuiltinGatewayPackageMeta/);
  assert.match(pluginsSrc, /supportsChinaMirrorForPlugin/);
  assert.match(pluginsSrc, /defaultHttpPortForGatewayClass/);
  assert.match(pluginsSrc, /TRAEFIK_GATEWAY_CLASS/);
  assert.match(pluginsSrc, /Service 80 对外 → 监听 8000/);
  assert.match(pluginsSrc, /高风险 · 升级可能中断业务访问/);
  assert.match(pluginsSrc, /已有连接可能断开，部分请求可能失败。影响范围未核实，请在维护窗口内操作。/);
  assert.match(pluginsSrc, /AlertTriangle/);
  assert.match(pluginsSrc, /未取得版本信息/);
  assert.match(pluginsSrc, /pl\.config\?\.expectedControllerVersion/);
  assert.match(pluginsSrc, /installedHere \? \(/);
  assert.match(pluginsSrc, /setImpactTarget\(/);
  assert.match(pluginsSrc, /source:\s*installTarget\.builtin\s*\?\s*'builtin'\s*:\s*undefined/);
  assert.match(pluginsSrc, /包内预期版本/);
  assert.match(pluginsSrc, /实时控制器版本/);
  assert.match(pluginsSrc, /deriveGatewaySetupStep/);
  assert.match(pluginsSrc, /isLocalRegistryPlugin\(installTarget\) && getLocalRegistryNotice\(targetCluster\?\.arch, zh\)\.installBlocked/);
  assert.doesNotMatch(pluginsSrc, /绝不执行升级/);
  assert.doesNotMatch(pluginsSrc, /detectedDetail\s*\??\.\s*(includes|toLowerCase|match)/);

  const flow = loadTsModule('components/gatewaySetupFlow.ts', {
    './upgradeGuidance': guidance,
  });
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
  assert.equal(flow.isGatewayControllerCatalogEntry({ id: 'traefik', name: 'traefik', category: 'gateway' }), true);
  assert.equal(flow.isGatewayControllerCatalogEntry({ id: 'local-registry', name: 'local-registry', category: 'registry' }), false);

  const crdOnlyZh = flow.deriveGatewaySetupStep({
    hasCluster: true,
    loading: false,
    error: '',
    adapters: [{ ...baseAdapter, detected: true, apiDetected: true }],
    watch: null,
    activeClusterId: 'c1',
    zh: true,
  });
  assert.equal(crdOnlyZh.id, 'api-only-no-controller');
  assert.match(crdOnlyZh.title, /仅有 Gateway API 定义 · 尚无可用控制器/);

  const crdOnlyEn = flow.deriveGatewaySetupStep({
    hasCluster: true,
    loading: false,
    error: '',
    adapters: [{ ...baseAdapter, detected: true, apiDetected: true }],
    watch: null,
    activeClusterId: 'c1',
    zh: false,
  });
  assert.equal(crdOnlyEn.id, 'api-only-no-controller');
  assert.match(crdOnlyEn.title, /Gateway API CRDs only · No controller ready/);

  const unknownStatus = flow.deriveGatewaySetupStep({
    hasCluster: true,
    loading: false,
    error: '',
    adapters: [{ ...baseAdapter, detected: true, apiDetected: true, controllerReady: undefined }],
    watch: null,
    activeClusterId: 'c1',
    zh: true,
  });
  assert.notEqual(unknownStatus.id, 'ready');
  assert.notEqual(unknownStatus.id, 'controller-ready-need-select');

  const selectedNoController = flow.deriveGatewaySetupStep({
    hasCluster: true,
    loading: false,
    error: '',
    adapters: [{ ...baseAdapter, active: true, detected: true, apiDetected: true, controllerReady: false }],
    watch: null,
    activeClusterId: 'c1',
    zh: true,
  });
  assert.notEqual(selectedNoController.id, 'ready');
  assert.equal(selectedNoController.id, 'api-only-no-controller');

  const clustersSrc = readFileSync(resolve(srcDir, 'components/ClustersView.tsx'), 'utf8');
  assert.match(clustersSrc, /withEnvoyGateway:\s*false/);
  assert.doesNotMatch(clustersSrc, /Traefik \/ APISIX/);
  assert.match(clustersSrc, /Traefik \(Gateway API\)/);
});
