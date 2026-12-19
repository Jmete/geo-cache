import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.useRealTimers();
});

it('measures isolate uptime from the first request even when the module clock starts at zero', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: 0 });
  const { default: worker } = await import('../index');
  const fetchPath = (path: string) =>
    worker.fetch(new Request(`https://api.geocache.dev${path}`), { ALLOWED_ORIGINS: '' });

  const start = Date.parse('2026-01-01T00:00:00Z');
  vi.setSystemTime(start);
  expect((await fetchPath('/missing')).status).toBe(404);

  for (const elapsed of [1500, 3200, -100]) {
    vi.setSystemTime(start + elapsed);
    const response = await fetchPath('/health');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: 'ok',
      uptimeMs: Math.max(0, elapsed),
      timestamp: new Date(start + elapsed).toISOString(),
    });
  }
});
