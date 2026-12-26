// Unit tests for QuotaCheckNotice, isQuotaCheckBlocked, sanitizeDisplayReason,
// and quota/reason integration across ReleaseActionModal, ApprovalsView, and ReleaseHistory.
// Zero browser/network/private-path dependencies.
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

const quotaMod = loadTsModule('components/QuotaCheckNotice.tsx', {
  'lucide-react': new Proxy({}, { get: () => () => null }),
});

test('isQuotaCheckBlocked only blocks explicit allowed === false', () => {
  assert.equal(quotaMod.isQuotaCheckBlocked(undefined), false);
  assert.equal(quotaMod.isQuotaCheckBlocked(null), false);
  assert.equal(quotaMod.isQuotaCheckBlocked({ enforced: true, allowed: true, liveInspected: true, requiredCpu: '500m', requiredMemory: '512Mi', requiredPods: 1 }), false);
  assert.equal(quotaMod.isQuotaCheckBlocked({ enforced: true, allowed: false, liveInspected: true, requiredCpu: '2000m', requiredMemory: '2Gi', requiredPods: 2 }), true);
});

test('sanitizeDisplayReason preserves failure reasons while redacting obvious secrets', () => {
  const clean = quotaMod.sanitizeDisplayReason('FailedCreate: pods "api-1" is forbidden: exceeded quota: space-quota');
  assert.equal(clean, 'FailedCreate: pods "api-1" is forbidden: exceeded quota: space-quota');

  const redacted = quotaMod.sanitizeDisplayReason('auth failed Bearer eyJhbGciOiJIUzI1NiJ9.abc password=supersecret token=tok_123');
  assert.ok(!redacted.includes('eyJhbGciOiJIUzI1NiJ9'));
  assert.ok(!redacted.includes('supersecret'));
  assert.ok(!redacted.includes('tok_123'));
  assert.match(redacted, /Bearer \[redacted\]/);
});

test('QuotaCheckNotice returns null when quotaCheck is absent (legacy API compatibility)', () => {
  const html = renderToStaticMarkup(React.createElement(quotaMod.QuotaCheckNotice, { quotaCheck: undefined, zh: true }));
  assert.equal(html, '');
});

test('QuotaCheckNotice renders blocked quota dimensions, summary, and remediation in ZH and EN', () => {
  const qc = {
    enforced: true,
    allowed: false,
    liveInspected: true,
    configOnly: false,
    requiredCpu: '2000m',
    requiredMemory: '2Gi',
    requiredPods: 2,
    limitCpu: '1500m',
    limitMemory: '2Gi',
    limitPods: 4,
    dimensions: [
      {
        dimension: 'cpu',
        required: '2000m',
        limit: '1500m',
        release: '2000m',
        retained: '0m',
        exceeded: true,
        reason: 'CPU 超出目标空间配额：需 2000m，空间上限 1500m',
      },
    ],
    warnings: ['滚动升级峰值提示：maxSurge 期间可能短暂超额'],
    summary: '目标空间配额不足，请先在「项目空间」扩容该空间配额，或在「编辑通道」调低副本数后重试。',
  };

  const htmlZh = renderToStaticMarkup(React.createElement(quotaMod.QuotaCheckNotice, { quotaCheck: qc, zh: true }));
  assert.match(htmlZh, /目标空间配额不足/);
  assert.match(htmlZh, /2000m/);
  assert.match(htmlZh, /1500m/);
  assert.match(htmlZh, /项目空间/);
  assert.match(htmlZh, /滚动升级峰值风险提示/);
  assert.match(htmlZh, /maxSurge/);

  const htmlEn = renderToStaticMarkup(React.createElement(quotaMod.QuotaCheckNotice, { quotaCheck: { ...qc, summary: '' }, zh: false }));
  assert.match(htmlEn, /Target space quota exceeded/);
  assert.match(htmlEn, /req 2000m \/ limit 1500m/);
  assert.match(htmlEn, /Expand the target space quota in Spaces/);
  assert.match(htmlEn, /Rolling update peak risk/);
});

test('QuotaCheckNotice renders unverified live-inspection notice when enforced and !liveInspected', () => {
  const qc = {
    enforced: true,
    allowed: true,
    liveInspected: false,
    configOnly: false,
    requiredCpu: '500m',
    requiredMemory: '512Mi',
    requiredPods: 1,
  };
  const htmlZh = renderToStaticMarkup(React.createElement(quotaMod.QuotaCheckNotice, { quotaCheck: qc, zh: true }));
  const htmlEn = renderToStaticMarkup(React.createElement(quotaMod.QuotaCheckNotice, { quotaCheck: qc, zh: false }));
  assert.match(htmlZh, /未能核对目标空间实时配额/);
  assert.match(htmlEn, /Could not verify live target quota/);
});

test('ReleaseActionModal, ApprovalsView, and ReleaseHistory wire quota blocking, cleanup, reject button, and prodStatusReason', () => {
  const modal = readFileSync(resolve(srcDir, 'components/ReleaseActionModal.tsx'), 'utf8');
  const approvals = readFileSync(resolve(srcDir, 'components/ApprovalsView.tsx'), 'utf8');
  const history = readFileSync(resolve(srcDir, 'components/ReleaseHistory.tsx'), 'utf8');

  assert.match(modal, /setQuotaCheck\(null\)/);
  assert.match(modal, /blockedByQuota/);
  assert.match(modal, /QuotaCheckNotice/);
  assert.match(modal, /prodStatusReason/);

  assert.match(approvals, /prodBlockedByQuota/);
  assert.match(approvals, /QuotaCheckNotice/);
  assert.match(approvals, /setRejectTarget\(target\)/);
  assert.match(approvals, /setErrMsg\(''\)/);
  assert.match(approvals, /prodStatusReason/);

  assert.match(history, /sanitizeDisplayReason\(rel\.prodStatusReason\)/);
});
