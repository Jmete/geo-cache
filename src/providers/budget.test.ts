import { readFileSync } from 'node:fs';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ProviderLimitError, reserveGeoNamesCall } from './budget';

const daily = readFileSync('migrations/0004_provider_budget.sql', 'utf8');
const hourly = readFileSync('migrations/0005_geonames_hour.sql', 'utf8');
const mf = new Miniflare({ cf: false, modules: true, script: 'export default {}', d1Databases: ['DB'] });
let db: D1Database;

// Keep D1 in charge of date arithmetic and use the same clock in the trigger.
function fixedClock(sql: string) {
  return sql.replaceAll("'now'", '(SELECT utc FROM clock)');
}

const timedDb = { prepare: (sql: string) => db.prepare(fixedClock(sql)) } as D1Database;

async function at(utc: string) {
  await db.prepare('UPDATE clock SET utc = ?').bind(utc).run();
}

async function usage() {
  return db.prepare(`
    SELECT day, calls, (SELECT count(*) FROM geonames_hour
      WHERE expires_at > unixepoch(clock.utc, 'subsec')) AS hourly
    FROM provider_budget, clock WHERE provider = 'geonames'
  `).first();
}

beforeAll(async () => {
  db = await mf.getD1Database('DB');
  await db.prepare("CREATE TABLE clock AS SELECT '2026-01-01' AS utc").run();
});
afterAll(() => mf.dispose());

beforeEach(async () => {
  await db.prepare('DROP TABLE IF EXISTS provider_budget; DROP TABLE IF EXISTS geonames_hour').run();
  await db.prepare(daily).run();
  await at('2026-01-01 12:59:59.500');
});

describe('shared GeoNames reservations in D1', () => {
  it('keeps legacy daily usage and counts old Worker writes during rollout', async () => {
    await db.prepare("INSERT INTO provider_budget VALUES ('geonames', '2026-01-01', 498)").run();
    await db.prepare(fixedClock(hourly)).run();
    await db.prepare(fixedClock(hourly)).run();
    expect(await usage()).toMatchObject({ calls: 498, hourly: 498 });
    await db.prepare("UPDATE provider_budget SET calls = calls + 1 WHERE provider = 'geonames'").run();
    await reserveGeoNamesCall(timedDb);
    expect(await usage()).toMatchObject({ calls: 500, hourly: 500 });
    await at('2026-01-01 13:59:59.500');
    await reserveGeoNamesCall(timedDb);
    expect(await usage()).toMatchObject({ calls: 501, hourly: 1 });
  });

  it('retains possible pre-midnight attempts during migration without charging today', async () => {
    await at('2026-01-02 00:45:00');
    await db.prepare("INSERT INTO provider_budget VALUES ('geonames', '2026-01-01', 2)").run();
    await db.prepare(fixedClock(hourly)).run();
    await expect(reserveGeoNamesCall(timedDb, '1', '2')).rejects.toMatchObject({ retryAfter: 900 });
    await at('2026-01-02 01:00:00');
    await reserveGeoNamesCall(timedDb, '1', '2');
    expect(await usage()).toEqual({ day: '2026-01-02', calls: 1, hourly: 1 });
  });

  it('admits only the last default hourly slot under contention across an hour boundary', async () => {
    await db.prepare("INSERT INTO provider_budget VALUES ('geonames', '2026-01-01', 799)").run();
    await db.prepare(fixedClock(hourly)).run();
    await at('2026-01-01 13:00:00');
    const attempts = await Promise.allSettled(Array.from({ length: 12 }, () => reserveGeoNamesCall(timedDb)));
    expect(attempts.filter(a => a.status === 'fulfilled')).toHaveLength(1);
    for (const result of attempts) {
      if (result.status === 'rejected') expect(result.reason).toMatchObject({ retryAfter: 3600 });
    }
    expect(await usage()).toMatchObject({ calls: 800, hourly: 800 });
    await at('2026-01-01 13:59:59.499');
    await expect(reserveGeoNamesCall(timedDb)).rejects.toMatchObject({ retryAfter: 1 });
    await at('2026-01-01 13:59:59.500');
    await reserveGeoNamesCall(timedDb);
    expect(await usage()).toMatchObject({ calls: 801, hourly: 2 });
  });

  it('admits only the 8000th daily attempt and resumes at midnight', async () => {
    await db.prepare(fixedClock(hourly)).run();
    await db.prepare('UPDATE provider_budget SET calls = 7999').run();
    const attempts = await Promise.allSettled([reserveGeoNamesCall(timedDb), reserveGeoNamesCall(timedDb)]);
    expect(attempts.map(a => a.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await usage()).toMatchObject({ calls: 8000, hourly: 2 });
    await expect(reserveGeoNamesCall(timedDb, '8000', '2')).rejects.toMatchObject({ retryAfter: 39601 });
    await at('2026-01-02 00:00:00');
    await reserveGeoNamesCall(timedDb);
    expect(await usage()).toEqual({ day: '2026-01-02', calls: 1, hourly: 1 });
  });

  it('waits beyond midnight when the rolling hour ends later, even after a limit reduction', async () => {
    await db.prepare(fixedClock(hourly)).run();
    await at('2026-01-01 23:20:00');
    await reserveGeoNamesCall(timedDb);
    await at('2026-01-01 23:45:00');
    await reserveGeoNamesCall(timedDb);
    const reserve = () => reserveGeoNamesCall(timedDb, '2', '1');
    await expect(reserve()).rejects.toMatchObject({ retryAfter: 3600 });
    await at('2026-01-02 00:00:00');
    await expect(reserve()).rejects.toMatchObject({ retryAfter: 2700 });
    await at('2026-01-02 00:45:00');
    await reserve();
    expect(await usage()).toMatchObject({ calls: 1, hourly: 1 });
    await expect(reserve()).rejects.toMatchObject({ retryAfter: 3600 });
  });

  it('fails closed on disabled or invalid limits and missing schema', async () => {
    for (const invalid of ['0', '', '-1', '1.5', '1e3', '0xff', 'invalid', '9007199254740992']) {
      await expect(reserveGeoNamesCall(db, invalid)).rejects.toBeInstanceOf(ProviderLimitError);
      await expect(reserveGeoNamesCall(db, '8000', invalid)).rejects.toBeInstanceOf(ProviderLimitError);
    }
    await expect(reserveGeoNamesCall(db)).rejects.toThrow(/geonames_hour/);
  });
});
