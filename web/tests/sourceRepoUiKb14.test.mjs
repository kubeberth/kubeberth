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

test('validateSourceRepoPresetInput enforces credential-free HTTPS URLs and rejects query, fragment, and control chars (Go parity)', () => {
  assert.equal(
    binding.validateSourceRepoPresetInput(
      { name: 'orders-api', teamId: 't-1', url: 'https://github.com/org/orders.git', branch: 'main' },
      true
    ),
    null
  );
  assert.match(
    binding.validateSourceRepoPresetInput({ name: '', teamId: 't-1', url: 'https://github.com/org/a.git' }, true) || '',
    /名称/
  );
  assert.match(
    binding.validateSourceRepoPresetInput({ name: 'a', teamId: '', url: 'https://github.com/org/a.git' }, false) || '',
    /Team/i
  );
  // Reject HTTP, SSH, embedded credentials, query string, fragment, control chars
  assert.match(
    binding.validateSourceRepoPresetInput({ name: 'a', teamId: 't-1', url: 'http://github.com/org/a.git' }, true) || '',
    /HTTPS/
  );
  assert.match(
    binding.validateSourceRepoPresetInput({ name: 'a', teamId: 't-1', url: 'git@github.com:org/a.git' }, false) || '',
    /HTTPS/i
  );
  assert.match(
    binding.validateSourceRepoPresetInput(
      { name: 'a', teamId: 't-1', url: 'https://user:secret@github.com/org/a.git' },
      true
    ) || '',
    /凭据|令牌/
  );
  assert.match(
    binding.validateSourceRepoPresetInput(
      { name: 'a', teamId: 't-1', url: 'https://github.com/org/a.git?token=abc' },
      true
    ) || '',
    /查询参数/
  );
  assert.match(
    binding.validateSourceRepoPresetInput(
      { name: 'a', teamId: 't-1', url: 'https://github.com/org/a.git#readme' },
      false
    ) || '',
    /fragments/i
  );
  assert.match(
    binding.validateSourceRepoPresetInput(
      { name: 'a', teamId: 't-1', url: 'https://github.com/org/a.git\n' },
      true
    ) || '',
    /控制字符/
  );
  assert.match(
    binding.validateSourceRepoPresetInput(
      { name: 'a', teamId: 't-1', url: 'https://github.com/org/a.git', branch: 'main\r\n' },
      false
    ) || '',
    /control characters/i
  );
  // Go ValidateSourceBranch parity: spaces, .., //, @{, .lock, leading -/./, trailing /., unsafe chars
  for (const badBranch of ['feature/foo bar', 'release/v1.lock', 'a..b', 'a//b', 'main@{1}', '-bad', '/bad', '.bad', 'bad/', 'bad.', 'bad$ref', 'bad%0Aref']) {
    const errZh = binding.validateSourceRepoBranch(badBranch, true);
    assert.ok(errZh, `expected branch ${badBranch} to be rejected`);
    assert.ok(!errZh.includes(badBranch), 'error message must never echo raw input');
  }
  // Valid non-main branches pass
  assert.equal(binding.validateSourceRepoBranch('release/v2.1', true), null);
  assert.equal(binding.validateSourceRepoBranch('feature/order-api_1', false), null);
  // Credentials must never be echoed in URL validation error
  const secretToken = 'ghp_SUPERSECRETTOKEN999';
  const credErr = binding.validateSourceRepoUrl(`https://${secretToken}@github.com/org/a.git`, true) || '';
  assert.ok(credErr.length > 0 && !credErr.includes(secretToken), 'URL error must never echo embedded credentials');
});

test('resolveBuildGitRefOnUrlChange resets auto-filled non-main branch on repo switch, respects manual edit, and restores on switch-back', () => {
  const boundUrl = 'https://github.com/org/repo-a.git';
  const boundBranch = 'release/v2';

  // Switching to repo-b resets auto-filled release/v2 -> main
  assert.equal(
    binding.resolveBuildGitRefOnUrlChange({
      nextUrl: 'https://github.com/org/repo-b.git',
      currentRef: 'release/v2',
      boundUrl,
      boundBranch,
      branchManuallyEdited: false,
    }),
    'main'
  );
  // Switching back to repo-a restores release/v2 when not manually edited
  assert.equal(
    binding.resolveBuildGitRefOnUrlChange({
      nextUrl: boundUrl,
      currentRef: 'main',
      boundUrl,
      boundBranch,
      branchManuallyEdited: false,
    }),
    'release/v2'
  );
  // Explicit user branch edit is always respected even when changing URL
  assert.equal(
    binding.resolveBuildGitRefOnUrlChange({
      nextUrl: 'https://github.com/org/repo-b.git',
      currentRef: 'custom-tag-1',
      boundUrl,
      boundBranch,
      branchManuallyEdited: true,
    }),
    'custom-tag-1'
  );
});

test('resolveBuildTargetSummary separates stale/unbound/load-failed and blocks cross-registry or cross-prefix explicit targetImage', () => {
  const regs = [{ id: 'reg-1', name: 'Corp ACR', url: 'registry.example.com', namespacePrefix: 'orders' }];

  // Stale binding (registryId non-empty but missing from registries) != unbound
  const stale = binding.resolveBuildTargetSummary({ registryId: 'reg-deleted' }, regs, { appName: 'api', targetImage: '' }, true);
  assert.equal(stale.bindingState, 'stale');
  assert.equal(stale.blocked, true);
  assert.match(stale.detail, /已失效或当前不可见/);
  assert.doesNotMatch(stale.detail, /尚未绑定/);

  // Load failed is distinct from unbound & stale
  const failed = binding.resolveBuildTargetSummary(
    { registryId: 'reg-1' },
    [],
    { appName: 'api', targetImage: '' },
    true,
    { registriesLoadFailed: true }
  );
  assert.equal(failed.bindingState, 'load_failed');
  assert.match(failed.detail, /暂时无法读取镜像仓库列表/);

  // Explicit targetImage on a DIFFERENT registry must NOT claim credential reuse and must block
  const diffHost = binding.resolveBuildTargetSummary(
    { registryId: 'reg-1' },
    regs,
    { appName: 'api', targetImage: 'ghcr.io/other/api:v1' },
    true
  );
  assert.equal(diffHost.blocked, true);
  assert.match(diffHost.detail, /不会复用原仓库凭据/);
  assert.match(diffHost.detail, /不允许跨绑定仓库推送/);

  // Explicit targetImage on same host but DIFFERENT namespacePrefix must block
  const diffPrefix = binding.resolveBuildTargetSummary(
    { registryId: 'reg-1' },
    regs,
    { appName: 'api', targetImage: 'registry.example.com/other-team/api:v1' },
    true
  );
  assert.equal(diffPrefix.blocked, true);
  assert.match(diffPrefix.detail, /超出本空间绑定仓库的目录前缀/);

  // Explicit targetImage within bound host + namespacePrefix is allowed and reuses credentials
  const okExplicit = binding.resolveBuildTargetSummary(
    { registryId: 'reg-1' },
    regs,
    { appName: 'api', targetImage: 'registry.example.com/orders/api:v2' },
    true
  );
  assert.equal(okExplicit.blocked, false);
  assert.equal(okExplicit.tone, 'ready');
  assert.match(okExplicit.detail, /复用已绑定仓库/);

  // Registry registered with https:// scheme strips scheme in OCI target preview
  const httpsRegs = [{ id: 'reg-https', name: 'HTTPS Reg', url: 'https://registry.example.com:5000/team', namespacePrefix: 'orders' }];
  const httpsPreview = binding.resolveBuildTargetSummary({ registryId: 'reg-https' }, httpsRegs, { appName: 'api', targetImage: '' }, true);
  assert.equal(httpsPreview.blocked, false);
  assert.equal(httpsPreview.destination, 'registry.example.com:5000/team/orders/api:<tag>');
  assert.doesNotMatch(httpsPreview.destination, /^https?:\/\//);

  // Invalid explicit targetImage (scheme, embedded credentials, query, empty segment, bad tag) blocked with ZERO credential echo
  const secretTok = 'SECRET_PASS_888999';
  for (const badImg of [
    `https://user:${secretTok}@registry.example.com/orders/api:v1`,
    `user:${secretTok}@registry.example.com/orders/api:v1`,
    'https://registry.example.com/orders/api:v1',
    'registry.example.com/orders/api:v1?foo=1',
    'registry.example.com//orders/api:v1',
    'registry.example.com/orders/api:.badtag',
    'registry.example.com/orders/api:bad tag',
  ]) {
    const res = binding.resolveBuildTargetSummary({ registryId: 'reg-1' }, regs, { appName: 'api', targetImage: badImg }, true);
    assert.equal(res.blocked, true, `expected bad targetImage ${badImg} to be blocked`);
    assert.equal(res.destination, '', 'invalid targetImage must not be echoed in destination');
    assert.ok(!res.detail.includes(secretTok), 'invalid targetImage error must never echo credentials');
  }
});

test('validateRegistryUrlInput accepts host:port/path and https:// while rejecting embedded credentials, query, and fragment', () => {
  assert.equal(binding.validateRegistryUrlInput('registry.example.com:5000/org', true), null);
  assert.equal(binding.validateRegistryUrlInput('https://registry.example.com/org', false), null);
  assert.equal(binding.validateRegistryUrlInput('http://reg.local:5000', true, { insecure: true }), null);
  assert.ok(binding.validateRegistryUrlInput('http://reg.local:5000', true, { insecure: false }));

  const secret = 'REG_SECRET_777';
  const credErr = binding.validateRegistryUrlInput(`https://admin:${secret}@registry.example.com`, true) || '';
  assert.match(credErr, /认证字段/);
  assert.ok(!credErr.includes(secret), 'registry URL error must never echo credentials');
  assert.ok(binding.validateRegistryUrlInput('https://registry.example.com?token=1', false));
  assert.ok(binding.validateRegistryUrlInput('https://registry.example.com#frag', false));
});

test('clearSourceRepoPresetSelection clears prefilled URL/branch on explicit cancel while preserving manual typing', () => {
  const selected = binding.applySourceRepoPresetSelection(
    { id: 'r1', teamId: 'team-alpha', url: 'https://github.com/org/alpha.git', branch: 'release/v2' },
    { sourceRef: '', sourceBranch: '' }
  );
  // Actively clearing dropdown back to "" clears BOTH URL and branch so nothing can leak to another team
  const cancelled = binding.clearSourceRepoPresetSelection(
    { sourceRef: selected.sourceRef, sourceBranch: 'edited-branch' },
    selected.origin
  );
  assert.equal(cancelled.cleared, true);
  assert.equal(cancelled.sourceRef, '');
  assert.equal(cancelled.sourceBranch, '');
  assert.equal(cancelled.origin, null);

  // Manual entry (origin === null) is untouched
  const manual = binding.clearSourceRepoPresetSelection(
    { sourceRef: 'https://github.com/manual/app.git', sourceBranch: 'dev' },
    null
  );
  assert.equal(manual.cleared, false);
  assert.equal(manual.sourceRef, 'https://github.com/manual/app.git');
  assert.equal(manual.sourceBranch, 'dev');
});

test('transitionSourceOnTeamChange clears preset-filled URL and edited branch on team switch, while preserving fully manual input', () => {
  const alphaPreset = {
    id: 'r1',
    teamId: 'team-alpha',
    url: 'https://github.com/org/alpha.git',
    branch: 'release-1',
  };
  const selected = binding.applySourceRepoPresetSelection(alphaPreset, { sourceRef: '', sourceBranch: '' });
  assert.equal(selected.sourceRef, 'https://github.com/org/alpha.git');
  assert.equal(selected.sourceBranch, 'release-1');
  assert.equal(selected.origin?.teamId, 'team-alpha');

  // Even after user edits the branch to 'hotfix-2', switching team to team-beta MUST clear BOTH sourceRef and sourceBranch
  const switched = binding.transitionSourceOnTeamChange(
    'team-beta',
    { sourceRef: selected.sourceRef, sourceBranch: 'hotfix-2' },
    selected.origin
  );
  assert.equal(switched.clearedFromPreset, true);
  assert.equal(switched.sourceRef, '');
  assert.equal(switched.sourceBranch, '');
  assert.equal(switched.origin, null);

  // Completely manual input (origin === null) is preserved across team switch
  const manualSwitch = binding.transitionSourceOnTeamChange(
    'team-beta',
    { sourceRef: 'https://github.com/manual/app.git', sourceBranch: 'dev' },
    null
  );
  assert.equal(manualSwitch.clearedFromPreset, false);
  assert.equal(manualSwitch.sourceRef, 'https://github.com/manual/app.git');
  assert.equal(manualSwitch.sourceBranch, 'dev');
});

test('validateSpaceSourceBeforeSubmit blocks cross-team preset mismatch and invalid URLs', () => {
  const crossTeamErr = binding.validateSpaceSourceBeforeSubmit(
    {
      targetTeamId: 'team-beta',
      sourceRef: 'https://github.com/org/alpha.git',
      sourceBranch: 'main',
      origin: { presetId: 'r1', teamId: 'team-alpha', url: 'https://github.com/org/alpha.git' },
    },
    true
  );
  assert.match(crossTeamErr || '', /不属于当前团队/);

  const queryErr = binding.validateSpaceSourceBeforeSubmit(
    {
      targetTeamId: 'team-beta',
      sourceRef: 'https://github.com/org/beta.git?foo=1',
      sourceBranch: 'main',
      origin: null,
    },
    false
  );
  assert.match(queryErr || '', /query/i);

  assert.equal(
    binding.validateSpaceSourceBeforeSubmit(
      {
        targetTeamId: 'team-beta',
        sourceRef: 'https://github.com/org/beta.git',
        sourceBranch: 'main',
        origin: { presetId: 'r2', teamId: 'team-beta', url: 'https://github.com/org/beta.git' },
      },
      true
    ),
    null
  );
});

test('filterSourceReposForTeam strictly isolates entries per team and resolveBuildTargetSummary explains push target', () => {
  const repos = [
    { id: 'r1', name: 'a', teamId: 'team-a', url: 'https://github.com/a/repo.git', branch: 'main' },
    { id: 'r2', name: 'b', teamId: 'team-b', url: 'https://github.com/b/repo.git', branch: 'release' },
  ];
  assert.deepEqual(
    binding.filterSourceReposForTeam(repos, 'team-a').map((r) => r.id),
    ['r1']
  );
  assert.deepEqual(binding.filterSourceReposForTeam(repos, ''), []);

  const regs = [{ id: 'reg-1', name: 'Corp ACR', url: 'registry.example.com', namespacePrefix: 'orders' }];
  const bound = binding.resolveBuildTargetSummary({ registryId: 'reg-1' }, regs, { appName: 'api', targetImage: '' }, true);
  assert.equal(bound.hasTarget, true);
  assert.equal(bound.destination, 'registry.example.com/orders/api:<tag>');
  const unbound = binding.resolveBuildTargetSummary({ registryId: '' }, regs, { appName: 'api', targetImage: '' }, true);
  assert.equal(unbound.hasTarget, false);
  assert.equal(unbound.tone, 'warn');
});

test('App, i18n, ResourcePoolsView, and SpacesView wire active tabs, URL copy/tooltip, jargon-free copy, and team-change guards', () => {
  const appSrc = readFileSync(resolve(srcDir, 'App.tsx'), 'utf8');
  const zhSrc = readFileSync(resolve(srcDir, 'i18n/zh.ts'), 'utf8');
  const enSrc = readFileSync(resolve(srcDir, 'i18n/en.ts'), 'utf8');
  const poolsSrc = readFileSync(resolve(srcDir, 'components/ResourcePoolsView.tsx'), 'utf8');
  const spacesSrc = readFileSync(resolve(srcDir, 'components/SpacesView.tsx'), 'utf8');

  assert.doesNotMatch(appSrc, /listSourceRepositories/);
  assert.match(appSrc, /平台设置 \/ 仓库连接/);
  assert.match(zhSrc, /registries:\s*'仓库连接'/);
  assert.match(enSrc, /registries:\s*'Repositories'/);

  // Active tab state via aria-pressed + inline-flex single-row icon+text
  assert.match(poolsSrc, /aria-pressed=\{repoSubTab === 'registries'\}/);
  assert.match(poolsSrc, /aria-pressed=\{repoSubTab === 'source'\}/);
  assert.match(poolsSrc, /inline-flex items-center gap-1\.5 whitespace-nowrap/);
  // Long URL uses truncate + title tooltip + copy button (no break-all mid-word split)
  assert.match(poolsSrc, /title=\{sr\.url\}/);
  assert.match(poolsSrc, /复制完整地址/);
  // Jargon-free user copy (no 预设 / 快照 in source repo UI)
  assert.match(poolsSrc, /登记后团队可直接选用/);
  assert.match(poolsSrc, /移除登记不影响现有项目/);

  // SpacesView cross-team clear + submit guard + activeSpace reset + editRegistryDirty + buildUrl branch reset
  assert.match(spacesSrc, /transitionSourceOnTeamChange/);
  assert.match(spacesSrc, /validateSpaceSourceBeforeSubmit/);
  assert.match(spacesSrc, /从本团队已登记仓库选用（可选）/);
  assert.match(spacesSrc, /setEditRegistryDirty\(false\)/);
  assert.match(spacesSrc, /\.\.\.\(editRegistryDirty \? \{ registryId: editRegistryId \} : \{\}\)/);
  assert.match(spacesSrc, /resolveBuildGitRefOnUrlChange/);
  assert.match(spacesSrc, /classifySpaceRegistryBinding/);
});
