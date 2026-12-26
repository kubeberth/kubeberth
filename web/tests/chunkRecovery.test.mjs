import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isChunkLoadError,
  loadChunkWithReload,
  tryRecoverFromChunkError,
} from '../src/chunkRecovery.ts';

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => {
      map.set(k, String(v));
    },
  };
}

test('isChunkLoadError matches browser dynamic import failures but ignores app bugs', () => {
  assert.equal(
    isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: http://host/assets/TeamsAccessView-old.js')),
    true,
  );
  assert.equal(isChunkLoadError(new TypeError('Importing a module script failed.')), true);
  assert.equal(isChunkLoadError(new TypeError('error loading dynamically imported module: /assets/x.js')), true);
  assert.equal(isChunkLoadError(new Error('Unable to preload CSS for /assets/index.css')), true);
  assert.equal(isChunkLoadError(Object.assign(new Error('boom'), { name: 'ChunkLoadError' })), true);

  // Genuine component/runtime bugs must not trigger reload
  assert.equal(isChunkLoadError(new TypeError("Cannot read properties of undefined (reading 'map')")), false);
  assert.equal(isChunkLoadError(new ReferenceError('foo is not defined')), false);
  assert.equal(isChunkLoadError(null), false);
});

test('tryRecoverFromChunkError reloads once and enforces cooldown against reload loops', () => {
  const store = memoryStorage();
  let reloads = 0;
  const reload = () => {
    reloads += 1;
  };

  assert.equal(tryRecoverFromChunkError(store, reload, 100_000), true);
  assert.equal(reloads, 1);

  // Within 15s cooldown: do not reload again
  assert.equal(tryRecoverFromChunkError(store, reload, 105_000), false);
  assert.equal(reloads, 1);

  // After 15s cooldown: allowed to reload again on a future upgrade
  assert.equal(tryRecoverFromChunkError(store, reload, 120_000), true);
  assert.equal(reloads, 2);
});

test('tryRecoverFromChunkError refuses to loop when storage throws', () => {
  let reloads = 0;
  const brokenStorage = {
    getItem: () => {
      throw new Error('blocked');
    },
    setItem: () => {
      throw new Error('blocked');
    },
  };
  assert.equal(tryRecoverFromChunkError(brokenStorage, () => { reloads += 1; }, 100_000), false);
  assert.equal(reloads, 0);
});

test('loadChunkWithReload holds promise pending while reloading and rethrows non-chunk errors', async () => {
  let recovered = 0;
  const pending = loadChunkWithReload(
    () => Promise.reject(new TypeError('Failed to fetch dynamically imported module: /assets/Teams-123.js')),
    () => {
      recovered += 1;
      return true;
    },
  );
  let settled = false;
  pending.then(() => { settled = true; }, () => { settled = true; });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(recovered, 1);
  assert.equal(settled, false);

  // Non-chunk error must reject immediately without calling recover
  await assert.rejects(
    loadChunkWithReload(
      () => Promise.reject(new ReferenceError('bad export')),
      () => {
        recovered += 1;
        return true;
      },
    ),
    /bad export/,
  );
  assert.equal(recovered, 1);

  // When recover returns false (cooldown active), chunk error must reject so ViewBoundary shows fallback
  await assert.rejects(
    loadChunkWithReload(
      () => Promise.reject(new TypeError('Failed to fetch dynamically imported module: /assets/Teams-123.js')),
      () => false,
    ),
    /dynamically imported module/,
  );
});
