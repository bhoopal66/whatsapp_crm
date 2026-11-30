import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const from = vi.fn();
vi.mock('@/lib/automations/admin-client', () => ({
  supabaseAdmin: () => ({ from }),
}));

import { GET } from './route';
import {
  markShuttingDown,
  resetShutdownForTests,
} from '@/lib/metrics/shutdown';

function dbAnswers(error: unknown) {
  const chain = {
    select: () => chain,
    limit: () => chain,
    abortSignal: () => Promise.resolve({ error }),
  };
  from.mockReturnValue(chain);
}

describe('GET /api/readyz', () => {
  beforeEach(() => {
    from.mockReset();
  });
  afterEach(() => {
    resetShutdownForTests();
  });

  it('answers 200 when the database answers', async () => {
    dbAnswers(null);
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('answers 503 while shutting down, without asking the database', async () => {
    dbAnswers(null);
    markShuttingDown();
    const res = await GET();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(from).not.toHaveBeenCalled();
  });
});
