import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const testsDir = dirname(fileURLToPath(import.meta.url));
const srcDir = resolve(testsDir, '../src');

function extractSpacesGrantHelpers() {
  const fullPath = resolve(srcDir, 'components/SpacesView.tsx');
  const source = readFileSync(fullPath, 'utf8');
  const start = source.indexOf('export interface SpaceGrantSummaryState');
  const end = source.indexOf('export function summarizeProdSpaceRelease');
  assert.ok(start > 0 && end > start, 'SpaceGrantSummary helpers must be exported from SpacesView.tsx');
  const snippet = source.slice(start, end);
  const transpiled = ts.transpileModule(snippet, {
    fileName: 'SpacesGrantHelpers.ts',
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} };
  const fn = new Function('module', 'exports', transpiled);
  fn(mod, mod.exports);
  return mod.exports;
}

const helpers = extractSpacesGrantHelpers();

test('resolveSpaceGrantSummary maps TokenSummary spaces into active counts per space', () => {
  const res = helpers.resolveSpaceGrantSummary({
    summary: true,
    total: 12,
    active: 7,
    expiringSoon: 1,
    expiringDays: 7,
    spaces: [
      { spaceId: 'sp-1', teamId: 't-1', clusterId: 'c-1', total: 5, active: 3, expiringSoon: 1 },
      { spaceId: 'sp-2', teamId: 't-1', clusterId: 'c-1', total: 4, active: 0, expiringSoon: 0 },
      { spaceId: 'sp-3', teamId: 't-2', clusterId: 'c-1', total: 3, active: 4, expiringSoon: 0 },
    ],
    expiringSamples: [],
    expiringTeamIds: [],
    generatedAt: '2026-12-27T00:00:00Z',
  });
  assert.equal(res.state, 'ready');
  assert.deepEqual(res.counts, { 'sp-1': 3, 'sp-2': 0, 'sp-3': 4 });
});

test('resolveSpaceGrantSummary fails closed to error state on null, failure, or malformed payload', () => {
  assert.deepEqual(helpers.resolveSpaceGrantSummary(null), { state: 'error', counts: {} });
  assert.deepEqual(helpers.resolveSpaceGrantSummary(undefined), { state: 'error', counts: {} });
  assert.deepEqual(helpers.resolveSpaceGrantSummary({ summary: false, spaces: [] }), { state: 'error', counts: {} });
  assert.deepEqual(helpers.resolveSpaceGrantSummary({ summary: true }), { state: 'error', counts: {} });
});

test('formatSpaceGrantBadge distinguishes active count, true zero, loading unknown, and error without faking zero', () => {
  // Active grants on dev/test space
  assert.deepEqual(helpers.formatSpaceGrantBadge({ prod: false, state: 'ready', count: 3 }, true), {
    label: '· 3 AI',
    tone: 'active',
  });
  // True zero on dev/test space when summary succeeded
  assert.equal(helpers.formatSpaceGrantBadge({ prod: false, state: 'ready', count: 0 }, true), null);
  assert.equal(helpers.formatSpaceGrantBadge({ prod: false, state: 'ready', count: undefined }, true), null);
  // Loading / filter-switch state does not show stale count or fake zero
  assert.equal(helpers.formatSpaceGrantBadge({ prod: false, state: 'unknown', count: 5 }, true), null);
  // Error state explicitly shows unknown/unavailable indicator rather than pretending zero
  const errZh = helpers.formatSpaceGrantBadge({ prod: false, state: 'error', count: 0 }, true);
  assert.equal(errZh?.tone, 'error');
  assert.match(errZh?.label || '', /未知/);
  const errEn = helpers.formatSpaceGrantBadge({ prod: false, state: 'error', count: 0 }, false);
  assert.equal(errEn?.tone, 'error');
  assert.match(errEn?.title || '', /unavailable/i);
  // Prod spaces never show dev/test AI badge
  assert.equal(helpers.formatSpaceGrantBadge({ prod: true, state: 'ready', count: 3 }, true), null);
  assert.equal(helpers.formatSpaceGrantBadge({ prod: true, state: 'error', count: 0 }, true), null);
});

test('SpacesView.tsx uses api.tokenSummary instead of full api.listTokens and resets state on filter switch', () => {
  const src = readFileSync(resolve(srcDir, 'components/SpacesView.tsx'), 'utf8');
  assert.doesNotMatch(src, /api\.listTokens\(/);
  assert.match(src, /api\.tokenSummary\(\{\s*clusterId:\s*selectedClusterId \|\| undefined\s*\}\)/);
  assert.match(src, /setSpaceGrantState\('unknown'\)/);
  assert.match(src, /setSpaceGrantCounts\(\{\}\)/);
  // Ensure production release-track protection from KB10Release remains intact
  assert.match(src, /loadProdSpaceTracks\(/);
  assert.match(src, /prodSnapshotRestoreGuard\(/);
});
