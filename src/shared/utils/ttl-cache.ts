/**
 * Small in-process TTL cache with bounded size and single-flight loading.
 *
 * Entries expire after a per-entry TTL. When the cache is full the oldest
 * inserted entry is evicted (Map insertion order). `getOrLoad` coalesces
 * concurrent loads for the same key so only one upstream call is made.
 *
 * The cache can store `null`/`undefined` values, which lets callers keep
 * negative ("not found") results for a shorter TTL than positive ones.
 */
export interface TtlCacheOptions {
  /** Maximum number of live entries; values below 1 disable caching. */
  maxEntries: number;
  /** Clock override for tests. */
  now?: () => number;
}

interface TtlCacheEntry<V> {
  value: V;
  expiresAt: number;
}

export class TtlCache<V> {
  private readonly entries = new Map<string, TtlCacheEntry<V>>();
  private readonly inFlight = new Map<string, Promise<V>>();
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: TtlCacheOptions) {
    this.maxEntries = Math.max(0, Math.floor(options.maxEntries));
    this.now = options.now || (() => Date.now());
  }

  /** Number of stored entries, including any not yet pruned expired ones. */
  get size(): number {
    return this.entries.size;
  }

  /**
   * Returns the cached entry wrapper, or `undefined` on miss/expiry.
   * The wrapper distinguishes a cached `null` from a miss.
   */
  get(key: string): { value: V } | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      return undefined;
    }

    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }

    return { value: entry.value };
  }

  /**
   * Stores a value for `ttlMs` milliseconds. Non-positive TTLs are ignored.
   */
  set(key: string, value: V, ttlMs: number): void {
    if (!(ttlMs > 0) || this.maxEntries < 1) {
      return;
    }

    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: this.now() + ttlMs });

    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.entries.delete(oldestKey);
    }
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  /**
   * Returns an in-flight load promise for `key`, if any.
   */
  getInFlight(key: string): Promise<V> | undefined {
    return this.inFlight.get(key);
  }

  /**
   * Returns a cached value or loads it once, sharing the in-flight promise
   * with concurrent callers for the same key.
   *
   * @param key cache key
   * @param loader upstream loader; rejections are propagated and not cached
   * @param ttlForValue TTL in ms for the loaded value; `<= 0` skips caching
   */
  async getOrLoad(
    key: string,
    loader: () => Promise<V>,
    ttlForValue: (value: V) => number,
  ): Promise<V> {
    const cached = this.get(key);
    if (cached) {
      return cached.value;
    }

    const pending = this.inFlight.get(key);
    if (pending) {
      return pending;
    }

    const load = (async () => {
      try {
        const value = await loader();
        this.set(key, value, ttlForValue(value));
        return value;
      } finally {
        this.inFlight.delete(key);
      }
    })();
    this.inFlight.set(key, load);

    return load;
  }

  /**
   * Registers an externally created promise as the in-flight load for `key`.
   * Used when one upstream batch call resolves several keys.
   */
  trackInFlight(key: string, promise: Promise<V>): void {
    this.inFlight.set(key, promise);
    const cleanup = () => {
      if (this.inFlight.get(key) === promise) {
        this.inFlight.delete(key);
      }
    };
    promise.then(cleanup, cleanup);
  }
}
