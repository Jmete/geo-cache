import { expect, it, vi } from 'vitest';
import { activeTier } from './api-keys';

it('revalidates a cached key after 60s and never caches revoked keys', async () => {
  const first = vi.fn().mockResolvedValueOnce({ tier: 'basic', status: 'active' })
    .mockResolvedValue({ tier: 'basic', status: 'revoked' });
  const db = { prepare: () => ({ bind: () => ({ first }) }) } as unknown as D1Database;
  const now = vi.spyOn(Date, 'now').mockReturnValue(0);
  try {
    expect(await activeTier(db, 'hash')).toBe('basic');
    now.mockReturnValue(59999);
    expect(await activeTier(db, 'hash')).toBe('basic');
    expect(first).toHaveBeenCalledOnce();
    now.mockReturnValue(60000);
    expect(await activeTier(db, 'hash')).toBeNull();
    expect(await activeTier(db, 'hash')).toBeNull();
    expect(first).toHaveBeenCalledTimes(3);
  } finally {
    now.mockRestore();
  }
});
