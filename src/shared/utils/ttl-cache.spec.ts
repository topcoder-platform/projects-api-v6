import { readNonNegativeIntEnv } from './env.utils';
import { TtlCache } from './ttl-cache';

describe('TtlCache', () => {
  let now: number;
  const clock = () => now;

  beforeEach(() => {
    now = 1_000_000;
  });

  it('returns cached values until the TTL elapses, including null', () => {
    const cache = new TtlCache<string | null>({ maxEntries: 10, now: clock });
    cache.set('found', 'value', 1000);
    cache.set('missing', null, 100);

    expect(cache.get('found')).toEqual({ value: 'value' });
    expect(cache.get('missing')).toEqual({ value: null });

    now += 100;
    expect(cache.get('missing')).toBeUndefined();
    expect(cache.get('found')).toEqual({ value: 'value' });

    now += 900;
    expect(cache.get('found')).toBeUndefined();
  });

  it('ignores non-positive TTLs and evicts the oldest entry when full', () => {
    const cache = new TtlCache<number>({ maxEntries: 2, now: clock });
    cache.set('zero', 0, 0);
    expect(cache.get('zero')).toBeUndefined();

    cache.set('a', 1, 1000);
    cache.set('b', 2, 1000);
    cache.set('c', 3, 1000);

    expect(cache.size).toBe(2);
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('b')).toEqual({ value: 2 });
    expect(cache.get('c')).toEqual({ value: 3 });
  });

  it('shares one in-flight load between concurrent callers', async () => {
    const cache = new TtlCache<string>({ maxEntries: 10, now: clock });
    let resolveLoad: (value: string) => void = () => undefined;
    const loader = jest.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveLoad = resolve;
        }),
    );

    const first = cache.getOrLoad('key', loader, () => 1000);
    const second = cache.getOrLoad('key', loader, () => 1000);
    resolveLoad('loaded');

    await expect(Promise.all([first, second])).resolves.toEqual([
      'loaded',
      'loaded',
    ]);
    expect(loader).toHaveBeenCalledTimes(1);
    await expect(cache.getOrLoad('key', loader, () => 1000)).resolves.toBe(
      'loaded',
    );
    expect(loader).toHaveBeenCalledTimes(1);
    expect(cache.getInFlight('key')).toBeUndefined();
  });

  it('does not cache loader failures', async () => {
    const cache = new TtlCache<string>({ maxEntries: 10, now: clock });
    const loader = jest
      .fn<Promise<string>, []>()
      .mockRejectedValueOnce(new Error('upstream down'))
      .mockResolvedValueOnce('recovered');

    await expect(cache.getOrLoad('key', loader, () => 1000)).rejects.toThrow(
      'upstream down',
    );
    await expect(cache.getOrLoad('key', loader, () => 1000)).resolves.toBe(
      'recovered',
    );
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('disables caching when maxEntries is zero', async () => {
    const cache = new TtlCache<string>({ maxEntries: 0, now: clock });
    const loader = jest.fn().mockResolvedValue('value');

    await cache.getOrLoad('key', loader, () => 1000);
    await cache.getOrLoad('key', loader, () => 1000);

    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('clears tracked in-flight promises once they settle', async () => {
    const cache = new TtlCache<string>({ maxEntries: 10, now: clock });
    const failing = Promise.reject(new Error('batch failed'));
    cache.trackInFlight('key', failing);
    expect(cache.getInFlight('key')).toBe(failing);

    await expect(failing).rejects.toThrow('batch failed');
    await Promise.resolve();
    expect(cache.getInFlight('key')).toBeUndefined();
  });
});

describe('readNonNegativeIntEnv', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('falls back to the default for missing, invalid or negative values', () => {
    delete process.env.TTL_CACHE_TEST_VALUE;
    expect(readNonNegativeIntEnv('TTL_CACHE_TEST_VALUE', 5)).toBe(5);

    process.env.TTL_CACHE_TEST_VALUE = 'abc';
    expect(readNonNegativeIntEnv('TTL_CACHE_TEST_VALUE', 5)).toBe(5);

    process.env.TTL_CACHE_TEST_VALUE = '-1';
    expect(readNonNegativeIntEnv('TTL_CACHE_TEST_VALUE', 5)).toBe(5);

    process.env.TTL_CACHE_TEST_VALUE = ' 0 ';
    expect(readNonNegativeIntEnv('TTL_CACHE_TEST_VALUE', 5)).toBe(0);

    process.env.TTL_CACHE_TEST_VALUE = '1500.9';
    expect(readNonNegativeIntEnv('TTL_CACHE_TEST_VALUE', 5)).toBe(1500);
  });
});
