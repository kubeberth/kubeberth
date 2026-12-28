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

function loadTsModule(relPath) {
  const fullPath = resolve(srcDir, relPath);
  const source = readFileSync(fullPath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    fileName: fullPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} };
  const fn = new Function('require', 'module', 'exports', transpiled);
  fn(nodeRequire, mod, mod.exports);
  return mod.exports;
}

const binding = loadTsModule('components/spaceDeliveryBinding.ts');

test('resolveDefaultRegistryForCreate preselects ONLY when a unique visible default exists', () => {
  assert.equal(
    binding.resolveDefaultRegistryForCreate([
      { id: 'reg-1', isDefault: false },
      { id: 'reg-2', isDefault: true },
    ]),
    'reg-2'
  );
  // Zero defaults -> empty
  assert.equal(
    binding.resolveDefaultRegistryForCreate([
      { id: 'reg-1', isDefault: false },
      { id: 'reg-2', isDefault: false },
    ]),
    ''
  );
  // Multiple defaults (ambiguous) -> empty, never guesses
  assert.equal(
    binding.resolveDefaultRegistryForCreate([
      { id: 'reg-1', isDefault: true },
      { id: 'reg-2', isDefault: true },
    ]),
    ''
  );
  // No visible registries (no access) -> empty
  assert.equal(binding.resolveDefaultRegistryForCreate([]), '');
});

test('resolveDefaultRegistryForCreate respects explicit skip and manual selection without overriding', () => {
  const regs = [
    { id: 'reg-default', isDefault: true },
    { id: 'reg-custom', isDefault: false },
  ];
  // User explicitly chose skip ('')
  assert.equal(
    binding.resolveDefaultRegistryForCreate(regs, { currentValue: '', manuallySelected: true }),
    ''
  );
  // User manually chose another registry
  assert.equal(
    binding.resolveDefaultRegistryForCreate(regs, { currentValue: 'reg-custom', manuallySelected: true }),
    'reg-custom'
  );
  // Existing non-empty value when not manually toggled is preserved if visible
  assert.equal(
    binding.resolveDefaultRegistryForCreate(regs, { currentValue: 'reg-custom', manuallySelected: false }),
    'reg-custom'
  );
});

test('SpacesView groups Source before Registry in both create and edit flows, preserves Ingress removal, and wires isDefault only for create', () => {
  const src = readFileSync(resolve(srcDir, 'components/SpacesView.tsx'), 'utf8');
  assert.match(src, /源码与镜像（可选）/);
  assert.match(src, /Source & Registry \(optional\)/);
  assert.match(src, /resolveDefaultRegistryForCreate\(/);
  // Edit flow must still use activeSpace.registryId || '' and never apply isDefault
  assert.match(src, /setEditRegistryId\(activeSpace\.registryId \|\| ''\)/);
  // Check order in create modal: sourceRef appears before registryId select inside the unified group
  const createGroupStart = src.lastIndexOf('源码与镜像（可选）');
  assert.ok(createGroupStart > 0);
  const createGroup = src.slice(createGroupStart, createGroupStart + 7000);
  const srcIdx = createGroup.indexOf('form.sourceRef');
  const regIdx = createGroup.indexOf('resolveDefaultRegistryForCreate');
  assert.ok(srcIdx > 0 && regIdx > srcIdx, 'Source repository must appear before Container registry in create modal');
  assert.match(createGroup, /暂不绑定（跳过）/);
  assert.match(createGroup, /不托管也不预检/);
  // Ensure KB13Yaml Ingress removal remains intact
  assert.doesNotMatch(src, /HTTPRoute \/ TCPRoute \/ Ingress/);
});

test('ResourcePoolsView and i18n clarify reusable registry scope and link to Project Spaces', () => {
  const poolsSrc = readFileSync(resolve(srcDir, 'components/ResourcePoolsView.tsx'), 'utf8');
  assert.match(poolsSrc, /前往项目空间绑定/);
  assert.match(poolsSrc, /Bind in Project Spaces/);
  assert.match(poolsSrc, /设为新建空间默认预选/);

  const zhSrc = readFileSync(resolve(srcDir, 'i18n/zh.ts'), 'utf8');
  assert.match(zhSrc, /平台仅接入可复用的镜像仓库连接与凭据/);
  const enSrc = readFileSync(resolve(srcDir, 'i18n/en.ts'), 'utf8');
  assert.match(enSrc, /Connect reusable registry endpoints and credentials here/);
});
