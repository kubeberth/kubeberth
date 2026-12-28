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
const iconMock = new Proxy({}, { get: () => () => null });
const firstMod = loadTsModule('components/FirstDeployment.tsx', {
  'lucide-react': iconMock,
  './ProductionReview': { isProduction: () => false },
  './StageArt': { StageArt: () => null },
  './SetupGuide': { guideURL: () => 'https://kubeberth.github.io/guide/first-deployment' },
  './onboardState': onboard,
});

test('FirstDeployment shows explicit two-path choice instead of saying all three are skippable (ZH & EN)', () => {
  const htmlZh = renderToStaticMarkup(
    React.createElement(firstMod.FirstDeployment, {
      zh: true,
      admin: true,
      clusters: [{ id: 'c1', name: 'dev-k3s', status: 'connected', poolConfig: { gatewayPlugin: 'none' } }],
      teams: [{ id: 't1', name: 'Default Team' }],
      spaces: [],
      tokens: [],
      registries: [],
      gatewayStates: { c1: 'unconfigured' },
      onGuide: () => {},
    })
  );
  assert.match(htmlZh, /只在集群内运行/);
  assert.match(htmlZh, /需要域名访问/);
  assert.match(htmlZh, /href="#\/spaces"/);
  assert.match(htmlZh, /href="#\/clusters\/components\?cluster=c1"/);
  assert.doesNotMatch(htmlZh, /这三项均可跳过/);
  assert.match(htmlZh, /镜像仓库由平台统一登记/);
  assert.match(htmlZh, /Git 指向各项目自己的仓库/);

  const htmlEn = renderToStaticMarkup(
    React.createElement(firstMod.FirstDeployment, {
      zh: false,
      admin: true,
      clusters: [{ id: 'c1', name: 'dev-k3s', status: 'connected', poolConfig: { gatewayPlugin: 'none' } }],
      teams: [{ id: 't1', name: 'Default Team' }],
      spaces: [],
      tokens: [],
      registries: [],
      gatewayStates: { c1: 'unconfigured' },
      onGuide: () => {},
    })
  );
  assert.match(htmlEn, /Cluster-internal only/);
  assert.match(htmlEn, /Need domain access/);
  assert.doesNotMatch(htmlEn, /All three items can be skipped/i);
  assert.match(htmlEn, /Registries are registered at platform level/i);
});

test('FirstDeployment and onboardState show ready gateway status without claiming external reachability', () => {
  const readyLabelZh = onboard.gatewayStateLabel('ok', true);
  const readyLabelEn = onboard.gatewayStateLabel('ok', false);
  assert.equal(readyLabelZh.tone, 'good');
  assert.match(readyLabelZh.label, /外网另核/);
  assert.match(readyLabelEn.label, /verify external/i);

  const htmlZh = renderToStaticMarkup(
    React.createElement(firstMod.FirstDeployment, {
      zh: true,
      admin: true,
      clusters: [{ id: 'c1', name: 'dev-k3s', status: 'connected', poolConfig: { gatewayPlugin: 'envoy-gateway' } }],
      teams: [{ id: 't1', name: 'Default Team' }],
      spaces: [],
      tokens: [],
      registries: [],
      gatewayStates: { c1: 'ok' },
      onGuide: () => {},
    })
  );
  assert.match(htmlZh, /已检测到就绪网关/);
  assert.match(htmlZh, /外部可达性请另核/);
  assert.match(htmlZh, /不代表外部已可达/);
});

test('FirstDeployment keeps 5 steps intact and hides admin gateway action link for non-admins', () => {
  const html = renderToStaticMarkup(
    React.createElement(firstMod.FirstDeployment, {
      zh: true,
      admin: false,
      clusters: [{ id: 'c1', name: 'dev-k3s', status: 'connected', poolConfig: { gatewayPlugin: 'none' } }],
      teams: [{ id: 't1', name: 'Default Team' }],
      spaces: [],
      tokens: [],
      registries: [],
      gatewayStates: { c1: 'unconfigured' },
      onGuide: () => {},
    })
  );
  assert.match(html, /第 1 步/);
  assert.match(html, /第 5 步/);
  assert.match(html, /请联系平台管理员安装或接入可用网关/);
  assert.doesNotMatch(html, /href="#\/clusters\/components\?cluster=c1"/);
});
