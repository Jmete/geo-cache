import { storageKey } from './version';
import type { GeocodeResponse } from '../types/api';

export const KV_CACHE_TTL_SECONDS = 60 * 60 * 24 * 30;

export function stableJsonStringify(value: unknown): string {
  return JSON.stringify(value, (_key, val) => {
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const record = val as Record<string, unknown>;
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(record).sort()) {
        const entry = record[key];
        if (entry !== undefined) {
          sorted[key] = entry;
        }
      }
      return sorted;
    }
    return val;
  });
}

export function serializeGeocodeResponse(response: GeocodeResponse): string {
  return stableJsonStringify(response);
}

export function withCacheHit(
  response: GeocodeResponse,
  hit: boolean
): GeocodeResponse {
  return {
    ...response,
    cache: { hit },
  };
}

export async function readGeocodeFromKv(
  kv: KVNamespace,
  key: string
): Promise<GeocodeResponse | null> {
  if (new TextEncoder().encode(storageKey(key)).length > 512) return null;
  const cached = await kv.get(storageKey(key), 'text').catch(() => null);
  if (!cached) {
    return null;
  }

  try {
    return JSON.parse(cached) as GeocodeResponse;
  } catch {
    return null;
  }
}

// A region returned for a missing city must not permanently mask a future match.
export function isTemporaryResult(response: GeocodeResponse): boolean {
  return !response.point || !!response.flags.ambiguous || !!response.flags.adminMismatch ||
    (response.granularity === 'region' && !!response.flags.providerFallback);
}

export async function writeGeocodeToKv(
  kv: KVNamespace,
  key: string,
  response: GeocodeResponse
): Promise<void> {
  if (new TextEncoder().encode(storageKey(key)).length > 512) return;
  const serialized = serializeGeocodeResponse(withCacheHit(response, true));
  await kv.put(storageKey(key), serialized, {
    expirationTtl: isTemporaryResult(response) ? 86400 : KV_CACHE_TTL_SECONDS,
  }).catch(() => console.warn('geocode.kv_write_failed'));
}
