import { readFileSync, readdirSync } from 'node:fs';
import { Miniflare } from 'miniflare';
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from 'vitest';
import type { ExecutionContext } from 'hono';
import type { GeocodeCacheRow } from '../db/schema';
import type { Env } from '../env.d';
import type { GeocodeResponse } from '../types/api';
import app from '../index';
import { hashApiKey } from '../auth/api-keys';

const apiKey = 'test-api-key';
const apiSecret = 'test-hmac-secret';
let keyHash = '';

beforeAll(async () => {
  keyHash = await hashApiKey(apiKey, apiSecret);
});

function createMockKv(initial?: Map<string, string>) {
  const store = initial ?? new Map<string, string>();
  const captured = {
    puts: [] as Array<{ key: string; value: string }>,
  };

  const kv = {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value);
      captured.puts.push({ key, value });
    },
  } as unknown as KVNamespace;

  return { kv, store, captured };
}

function createMockD1(initial?: Map<string, GeocodeCacheRow>) {
  const rows = initial ?? new Map<string, GeocodeCacheRow>();
  const captured = {
    selectCount: 0,
    insertCount: 0,
    eventCount: 0,
  };
  let idCounter = rows.size;
  const timestamp = '2026-02-02 00:00:00';

  const db = {
    prepare: (sql: string) => {
      return {
        bind: (...bindings: unknown[]) => {
          if (sql.includes('UPDATE provider_budget')) {
            return { first: async () => ({ calls: 1 }) };
          }
        if (sql.includes('SELECT') && sql.includes('api_keys')) {
          return {
            first: async () => bindings[0] === keyHash ? { tier: 'basic', status: 'active' } : null,
          };
        }

        if (sql.includes('SELECT') && sql.includes('geocode_cache')) {
          return {
            first: async <T>() => {
              captured.selectCount += 1;
                const key = bindings[0] as string;
                return (rows.get(key) ?? null) as T | null;
              },
            };
          }

          if (sql.includes('INSERT INTO geocode_cache')) {
            return {
              run: async () => {
                captured.insertCount += 1;
                const [
                  input_raw,
                  input_norm_key,
                  country_iso2,
                  country_name,
                  admin1,
                  city,
                  display_name,
                  granularity,
                  point_lat,
                  point_lon,
                  bbox_west,
                  bbox_south,
                  bbox_east,
                  bbox_north,
                  confidence,
                  flags_json,
                  provider,
                  provider_id,
                ] = bindings;

                const key = input_norm_key as string;
                const existing = rows.get(key);
                const row: GeocodeCacheRow = {
                  id: existing?.id ?? (idCounter += 1),
                  input_raw: input_raw as string,
                  input_norm_key: key,
                  country_iso2: country_iso2 as string,
                  country_name: country_name as string,
                  admin1: (admin1 as string | null) ?? null,
                  city: (city as string | null) ?? null,
                  display_name: display_name as string,
                  granularity: granularity as GeocodeCacheRow['granularity'],
                  point_lat: (point_lat as number | null) ?? null,
                  point_lon: (point_lon as number | null) ?? null,
                  bbox_west: (bbox_west as number | null) ?? null,
                  bbox_south: (bbox_south as number | null) ?? null,
                  bbox_east: (bbox_east as number | null) ?? null,
                  bbox_north: (bbox_north as number | null) ?? null,
                  confidence: confidence as number,
                  flags_json: flags_json as string,
                  provider: provider as string,
                  provider_id: (provider_id as string | null) ?? null,
                  created_at: existing?.created_at ?? timestamp,
                  updated_at: timestamp,
                };

                rows.set(key, row);
                return { success: true };
              },
            };
          }

          if (sql.includes('INSERT INTO geocode_events')) {
            return {
              run: async () => {
                captured.eventCount += 1;
                return { success: true };
              },
            };
          }

          return {
            run: async () => ({ success: true }),
          };
        },
      };
    },
  } as unknown as D1Database;

  return { db, rows, captured };
}

function createEnv(kv: KVNamespace, db: D1Database): Env {
  return {
    ALLOWED_ORIGINS: 'https://allowed.example, https://other.example',
    API_KEY_HMAC_SECRET: apiSecret,
    GEONAMES_USERNAME: 'test-geonames',
    GEOCODE_RATE_LIMITER_DEMO: {
      limit: async () => ({ success: true }),
    },
    GEOCODE_RATE_LIMITER_BASIC: {
      limit: async () => ({ success: true }),
    },
    GEOCODE_RATE_LIMITER_PRO: {
      limit: async () => ({ success: true }),
    },
    GEOCODE_RATE_LIMITER_SCALE: {
      limit: async () => ({ success: true }),
    },
    DB: db,
    GEO_KV: kv,
    LOG_GEOCODE_HITS: 'false',
  };
}

const ctx: ExecutionContext = {
  waitUntil() {},
  passThroughOnException() {},
  props: {},
};

function createRequest(text: string): Request {
  return new Request('https://api.geocache.dev/v1/geocode', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
    },
    body: JSON.stringify({ text }),
  });
}

describe('F038: /v1/geocode cache integration', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('stops before fetch on exhausted budget, still allowing offline hits', async () => {
    const { kv, store } = createMockKv();
    const { db, captured } = createMockD1();
    const env = { ...createEnv(kv, db), GEONAMES_DAILY_LIMIT: '0' };
    for (const text of ['Zulfi, Saudi Arabia', 'Unknown Country']) {
      const res = await app.fetch(createRequest(text), env, ctx);
      expect(res.status).toBe(429);
      expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0);
    }
    expect((await app.fetch(createRequest('Jeddah, KSA'), env, ctx)).status).toBe(200);
    expect(fetch).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
    expect(captured.eventCount).toBe(0);
  });

  it('shares failed attempts and alias retries across Basic and Scale', async () => {
    const mf = new Miniflare({ cf: false, modules: true, script: 'export default {}', d1Databases: ['DB'] });
    try {
      const db = await mf.getD1Database('DB');
      for (const file of readdirSync('migrations').filter(f => f.endsWith('.sql')).sort()) {
        await db.prepare(readFileSync(`migrations/${file}`, 'utf8')).run();
      }
      await db.prepare(`
        INSERT INTO api_keys (key_hash, tier, status) VALUES (?, 'basic', 'active'), (?, 'scale', 'active')
      `).bind(keyHash, await hashApiKey('test-scale', apiSecret)).run();
      const { kv, store } = createMockKv();
      const env = { ...createEnv(kv, db), GEONAMES_HOURLY_LIMIT: '2' };
      vi.mocked(fetch)
        .mockResolvedValueOnce(Response.json({ geonames: [] }))
        .mockRejectedValueOnce(new Error('network failure'));

      const first = await app.fetch(createRequest('Testville City, USA'), env, ctx);
      expect(first.status).toBe(502);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(vi.mocked(fetch).mock.calls[0]?.[1]).toMatchObject({ redirect: 'manual' });
      for (const text of ['Other City, USA', 'Unknown Country']) {
        const request = createRequest(text);
        request.headers.set('x-api-key', 'test-scale');
        request.headers.set('Origin', 'https://allowed.example');
        const res = await app.fetch(request, env, ctx);
        expect(res.status).toBe(429);
        const seconds = Number(res.headers.get('Retry-After'));
        expect(seconds).toBeGreaterThan(3500);
        expect(seconds).toBeLessThanOrEqual(3600);
        expect(res.headers.get('Access-Control-Expose-Headers')).toContain('Retry-After');
        expect(await res.json()).toMatchObject({
          error: { code: 'RATE_LIMITED', details: { retryAfter: seconds } },
        });
      }
      expect((await app.fetch(createRequest('Jeddah, KSA'), env, ctx)).status).toBe(200);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(store.size).toBe(0);
      expect(await db.prepare('SELECT calls FROM provider_budget').first('calls')).toBe(2);

      // With one more slot the primary search runs, but its alias must wait.
      env.GEONAMES_HOURLY_LIMIT = '3';
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ geonames: [] }));
      const paused = await app.fetch(createRequest('Testville City, USA'), env, ctx);
      expect(paused.status).toBe(429);
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(store.size).toBe(0);
      expect(await db.prepare('SELECT calls FROM provider_budget').first('calls')).toBe(3);
    } finally {
      await mf.dispose();
    }
  });

  it('returns provider result, then KV hit, then D1 hit when KV is cleared', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          totalResultsCount: 1,
          geonames: [
            {
              geonameId: 108410,
              countryCode: 'SA',
              countryName: 'Saudi Arabia',
              name: 'Zulfi',
              lat: '24.7136',
              lng: '46.6753',
              fcl: 'P',
              fcode: 'PPLC',
              adminName1: 'Riyadh Region',
            },
          ],
        }),
    } as Response);

    const initialKv = new Map<string, string>();
    const { kv, store: kvStore } = createMockKv(initialKv);
    const { db, captured: d1Captured } = createMockD1();
    const env = createEnv(kv, db);

    const firstResponse = await app.fetch(
      createRequest('Zulfi, Saudi Arabia'),
      env,
      ctx
    );
    const firstPayload = (await firstResponse.json()) as GeocodeResponse;

    expect(firstResponse.status).toBe(200);
    expect(firstPayload.cache.hit).toBe(false);

    const expectedCachedPayload: GeocodeResponse = {
      ...firstPayload,
      cache: { hit: true },
    };

    // Both cache layers remain available with provider work disabled.
    env.GEONAMES_HOURLY_LIMIT = '0';
    const secondResponse = await app.fetch(
      createRequest('Zulfi, Saudi Arabia'),
      env,
      ctx
    );
    const secondPayload = (await secondResponse.json()) as GeocodeResponse;

    expect(secondResponse.status).toBe(200);
    expect(secondPayload).toEqual(expectedCachedPayload);
    expect(d1Captured.selectCount).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    kvStore.clear();

    const thirdResponse = await app.fetch(
      createRequest('Zulfi, Saudi Arabia'),
      env,
      ctx
    );
    const thirdPayload = (await thirdResponse.json()) as GeocodeResponse;

    expect(thirdResponse.status).toBe(200);
    expect(thirdPayload).toEqual(expectedCachedPayload);
    expect(d1Captured.selectCount).toBe(2);
    expect(kvStore.has('geo:v2:' + firstPayload.normalizedKey)).toBe(true);
  });
});
