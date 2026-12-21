import { beforeEach, describe, expect, it, vi } from 'vitest';

const status = vi.fn();
vi.mock('@/lib/automations/admin-client', () => ({
  supabaseAdmin: () => ({}),
}));
vi.mock('@/lib/db-schema/check', () => ({
  cachedSchemaStatus: () => status(),
}));

import { GET } from './route';

describe('GET /api/schemaz', () => {
  beforeEach(() => status.mockReset());

  it('answers 200 when no migration is missing', async () => {
    status.mockResolvedValue({ state: 'ok', missing: [] });
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it.each(['behind', 'no_check', 'error'])(
    'answers 503 with no detail when %s',
    async (state) => {
      status.mockResolvedValue({ state, missing: ['457_x.sql'] });
      const res = await GET();
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false });
    }
  );
});
