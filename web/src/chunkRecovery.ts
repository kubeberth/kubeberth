const RELOAD_STORAGE_KEY = 'kb_chunk_reload_at';
const RELOAD_COOLDOWN_MS = 15_000;

const CHUNK_ERROR_PATTERNS: RegExp[] = [
  /failed to fetch dynamically imported module/i,
  /importing a module script failed/i,
  /error loading dynamically imported module/i,
  /unable to preload css/i,
  /loading chunk [\w-]+ failed/i,
  /chunkloaderror/i,
  /failed to load module script/i,
  /^load failed$/i,
  /^failed to fetch$/i,
];

export function isChunkLoadError(err: unknown): boolean {
  if (!err) return false;
  const name = typeof err === 'object' && 'name' in err ? String((err as { name?: unknown }).name || '') : '';
  const message =
    typeof err === 'string'
      ? err
      : typeof err === 'object' && 'message' in err
        ? String((err as { message?: unknown }).message || '')
        : String(err);
  if (/chunkloaderror/i.test(name)) return true;
  return CHUNK_ERROR_PATTERNS.some((re) => re.test(message));
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * Triggers a single automatic page reload when a stale dynamic-import chunk
 * fails to load after a KubeBerth binary upgrade. Guarded by a sessionStorage
 * cooldown window so genuine network outages never enter a reload loop.
 */
export function tryRecoverFromChunkError(
  storage?: StorageLike | null,
  reload?: () => void,
  now: number = Date.now(),
): boolean {
  const store = storage === undefined ? (typeof window !== 'undefined' ? window.sessionStorage : null) : storage;
  const doReload = reload ?? (typeof window !== 'undefined' ? () => window.location.reload() : null);
  if (!store || !doReload) return false;
  try {
    const raw = store.getItem(RELOAD_STORAGE_KEY);
    const last = raw ? Number(raw) : 0;
    if (Number.isFinite(last) && last > 0 && now - last <= RELOAD_COOLDOWN_MS) {
      return false;
    }
    store.setItem(RELOAD_STORAGE_KEY, String(now));
  } catch {
    // If sessionStorage is unavailable (e.g. strict private mode), avoid risking a reload loop.
    return false;
  }
  doReload();
  return true;
}

/**
 * Wraps a dynamic import factory so stale-asset errors after an upgrade
 * silently trigger a guarded reload while keeping React Suspense pending.
 */
export function loadChunkWithReload<T>(
  loader: () => Promise<T>,
  recover: () => boolean = () => tryRecoverFromChunkError(),
): Promise<T> {
  return loader().catch((err) => {
    if (isChunkLoadError(err) && recover()) {
      return new Promise<T>(() => {});
    }
    throw err;
  });
}
