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

const guidance = loadTsModule('components/upgradeGuidance.ts');
const onboard = loadTsModule('components/onboardState.ts');

test('getClusterArchState classifies amd64, arm64, and unknown architectures accurately', () => {
  assert.equal(guidance.getClusterArchState('amd64'), 'amd64');
  assert.equal(guidance.getClusterArchState('x86_64'), 'amd64');
  assert.equal(guidance.getClusterArchState('linux/amd64'), 'amd64');
  assert.equal(guidance.getClusterArchState('arm64'), 'arm64');
  assert.equal(guidance.getClusterArchState('aarch64'), 'arm64');
  assert.equal(guidance.getClusterArchState('linux/arm64'), 'arm64');
  assert.equal(guidance.getClusterArchState(''), 'unknown');
  assert.equal(guidance.getClusterArchState(undefined), 'unknown');
});

test('getLocalRegistryNotice blocks ARM64, warns on unknown arch, and documents Zot constraints in ZH & EN', () => {
  const armZh = guidance.getLocalRegistryNotice('arm64', true);
  assert.equal(armZh.archState, 'arm64');
  assert.equal(armZh.installBlocked, true);
  assert.match(armZh.summary, /受控单租户测试/);
  assert.match(armZh.summary, /未启认证/);
  assert.match(armZh.summary, /HTTP/);
  assert.match(armZh.constraints, /内部 DNS/);
  assert.match(armZh.constraints, /StorageClass/);
  assert.match(armZh.archNote, /ARM64/);
  assert.match(armZh.archNote, /AMD64/);

  const armEn = guidance.getLocalRegistryNotice('aarch64', false);
  assert.equal(armEn.installBlocked, true);
  assert.match(armEn.summary, /single-tenant testing/i);
  assert.match(armEn.summary, /auth is disabled/i);
  assert.match(armEn.constraints, /internal cluster DNS/i);
  assert.match(armEn.constraints, /StorageClass/i);

  const unknownZh = guidance.getLocalRegistryNotice('', true);
  assert.equal(unknownZh.archState, 'unknown');
  assert.equal(unknownZh.installBlocked, false);
  assert.match(unknownZh.archNote, /未知/);
  assert.match(unknownZh.archNote, /核实/);

  const amdZh = guidance.getLocalRegistryNotice('amd64', true);
  assert.equal(amdZh.archState, 'amd64');
  assert.equal(amdZh.installBlocked, false);
});

test('onboardState registry row routes to #/pools/registries without promoting Zot on homepage', () => {
  const res = onboard.computeOnboardProgress({
    zh: true,
    admin: true,
    clusters: [],
    teams: [],
    spaces: [],
    tokens: [],
    registries: [],
    gatewayStates: {},
  });
  const regRow = res.envRows.find((r) => r.id === 'registry');
  assert.ok(regRow);
  assert.equal(regRow.href, '#/pools/registries');
  assert.equal(regRow.actionLabel, '接入仓库');
  assert.doesNotMatch(regRow.actionLabel, /Zot/i);
  assert.match(regRow.purpose, /已有或内置仓库/);
});

test('ResourcePoolsView and PluginsView treat Zot as secondary trial and block known ARM64 default install', () => {
  const poolsSrc = readFileSync(resolve(srcDir, 'components/ResourcePoolsView.tsx'), 'utf8');
  assert.match(poolsSrc, /getLocalRegistryNotice/);
  assert.match(poolsSrc, /内置试用（Zot）/);
  assert.match(poolsSrc, /Built-in trial \(Zot\)/);
  assert.doesNotMatch(poolsSrc, /一键部署集群内置仓库/);

  const pluginsSrc = readFileSync(resolve(srcDir, 'components/PluginsView.tsx'), 'utf8');
  assert.match(pluginsSrc, /isLocalRegistryPlugin/);
  assert.match(pluginsSrc, /getLocalRegistryNotice/);
  assert.match(pluginsSrc, /installBlocked/);
});
