import type { ApiKeyStatus, ApiKeyTier } from '../db/schema';

const encoder = new TextEncoder();
const HMAC_ALGORITHM = { name: 'HMAC', hash: 'SHA-256' } as const;
const MAX_CACHED_KEYS = 256;
const KEY_TTL_MS = 60_000;

type ApiKeyCacheEntry = {
  tier: ApiKeyTier;
  status: ApiKeyStatus;
};

let cachedSecret: string | null = null;
let cachedCryptoKey: CryptoKey | null = null;

async function getHmacKey(secret: string): Promise<CryptoKey> {
  if (cachedSecret === secret && cachedCryptoKey) {
    return cachedCryptoKey;
  }

  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    HMAC_ALGORITHM,
    false,
    ['sign']
  );
  cachedSecret = secret;
  cachedCryptoKey = key;
  return key;
}

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

export async function hashApiKey(apiKey: string, secret: string): Promise<string> {
  const key = await getHmacKey(secret);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(apiKey));
  return toHex(signature);
}

// Active keys only. Keep the revocation window bounded without KV reads or writes.
const caches = new WeakMap<D1Database, Map<string, { tier: ApiKeyTier; expires: number }>>();

export async function activeTier(db: D1Database, hash: string): Promise<ApiKeyTier | null> {
  let cache = caches.get(db);
  if (!cache) {
    cache = new Map();
    caches.set(db, cache);
  }
  const now = Date.now();
  const hit = cache.get(hash);
  if (hit && hit.expires > now) return hit.tier;

  const row = await db
    .prepare('SELECT tier, status FROM api_keys WHERE key_hash = ? LIMIT 1')
    .bind(hash)
    .first<ApiKeyCacheEntry>();
  if (row?.status !== 'active') return null;

  if (cache.size >= MAX_CACHED_KEYS) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  cache.set(hash, { tier: row.tier, expires: now + KEY_TTL_MS });
  return row.tier;
}
