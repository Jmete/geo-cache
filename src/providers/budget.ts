export class DailyLimitError extends Error {}

// D1 serializes this conditional write across isolates. A failed fetch still costs a slot.
export async function reserveGeoNamesCall(db: D1Database, configured = '500'): Promise<void> {
  const limit = Number(configured);
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new DailyLimitError();
  const slot = await db.prepare(`
    INSERT INTO provider_budget (provider, day, calls)
    VALUES ('geonames', date('now'), 1)
    ON CONFLICT(provider) DO UPDATE SET
      calls = CASE WHEN day = excluded.day THEN calls + 1 ELSE 1 END,
      day = excluded.day
    WHERE day <> excluded.day OR calls < ?
    RETURNING calls
  `).bind(limit).first<{ calls: number }>();
  if (!slot) throw new DailyLimitError();
}
