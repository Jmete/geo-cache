export class ProviderLimitError extends Error {
  constructor(readonly retryAfter: number) {
    super('GeoNames budget exhausted');
  }
}

// The Nth newest reservation must expire before another attempt fits. This
// also works when the configured cap drops below the current rolling count.
const nextEligible = `
  max(
    CASE WHEN day = date('now') AND calls >= ?1
      THEN unixepoch('now', 'start of day', '+1 day') ELSE 0 END,
    coalesce((
      SELECT expires_at FROM geonames_hour
      WHERE id = (SELECT max(id) FROM geonames_hour) - ?2 + 1
    ), 0)
  )
`;

export async function reserveGeoNamesCall(
  db: D1Database,
  dailyLimit = '8000',
  hourlyLimit = '800'
): Promise<void> {
  const limits = [dailyLimit, hourlyLimit].map(value => /^\d+$/.test(value) ? Number(value) : 0);
  if (limits.some(limit => !Number.isSafeInteger(limit) || limit <= 0)) {
    // Disabled or misconfigured. Preserve the existing midnight retry policy.
    throw new ProviderLimitError(86400 - Math.floor(Date.now() / 1000) % 86400);
  }

  // D1 serializes the conditional update and its hourly trigger as one write.
  // Never refund failures or authorize a fetch based on a separate read.
  const slot = await db.prepare(`
    UPDATE provider_budget SET
      calls = CASE WHEN day = date('now') THEN calls + 1 ELSE 1 END,
      day = date('now')
    WHERE provider = 'geonames' AND ${nextEligible} <= unixepoch('now', 'subsec')
    RETURNING calls
  `).bind(...limits).first();
  if (slot) return;

  const retry = await db.prepare(`
    SELECT ${nextEligible} - unixepoch('now', 'subsec') AS seconds
    FROM provider_budget WHERE provider = 'geonames'
  `).bind(...limits).first<{ seconds: number }>();
  if (!retry) throw new Error('Missing GeoNames budget');
  throw new ProviderLimitError(Math.max(1, Math.ceil(retry.seconds)));
}
