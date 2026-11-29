interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const MAX_CACHE_ENTRIES = 300;
const store = new Map<string, CacheEntry<unknown>>();
const inFlight = new Map<string, Promise<unknown>>();

/**
 * SingleFlight in-memory cache with concurrent promise deduplication and LRU eviction.
 * Eliminates cache stampedes and thundering herd load spikes on Neon PostgreSQL.
 */
export async function getOrSetCache<T>(
  key: string,
  ttlMs: number,
  loader: () => Promise<T>
): Promise<T> {
  const now = Date.now();
  const cached = store.get(key);
  if (cached && cached.expiresAt > now) {
    // Refresh recency order so hot keys stay cached
    store.delete(key);
    store.set(key, cached);
    return cached.value as T;
  }

  // SingleFlight: piggyback on currently executing loader promise for this key
  const existing = inFlight.get(key);
  if (existing) {
    return existing as Promise<T>;
  }

  const promise = (async () => {
    try {
      const value = await loader();
      const writeNow = Date.now();
      if (store.size >= MAX_CACHE_ENTRIES) {
        for (const [k, entry] of store.entries()) {
          if (entry.expiresAt <= writeNow) {
            store.delete(k);
          }
        }
        if (store.size >= MAX_CACHE_ENTRIES) {
          const oldestKey = store.keys().next().value;
          if (oldestKey !== undefined) {
            store.delete(oldestKey);
          }
        }
      }
      store.set(key, { value, expiresAt: writeNow + ttlMs });
      return value;
    } finally {
      inFlight.delete(key);
    }
  })();

  inFlight.set(key, promise);
  return promise;
}

export function invalidateCache(prefix?: string): void {
  if (!prefix) {
    store.clear();
    inFlight.clear();
    return;
  }
  for (const key of store.keys()) {
    if (key.startsWith(prefix)) {
      store.delete(key);
    }
  }
  for (const key of inFlight.keys()) {
    if (key.startsWith(prefix)) {
      inFlight.delete(key);
    }
  }
}
