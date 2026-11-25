import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ range: vi.fn() }));
vi.mock('@/lib/auth/account', () => {
  const q: Record<string, unknown> = { range: h.range };
  for (const k of ['from', 'select', 'eq', 'order']) q[k] = () => q;
  return {
    requireRole: async () => ({ supabase: q, accountId: 'a', userId: 'u' }),
    toErrorResponse: () => new Response(null, { status: 500 }),
  };
});

import { RATE_LIMITS } from '@/lib/rate-limit';
import { GET } from './route';

describe('GET /api/typesafe/knowledge-banks', () => {
  it('stops reading at the character cap, and at the rate limit', async () => {
    h.range.mockImplementation(async () => ({
      data: Array.from({ length: 250 }, () => ({
        document_id: 'd',
        content: 'x'.repeat(30_000),
      })),
      error: null,
    }));
    expect((await GET()).status).toBe(200);
    expect(h.range).toHaveBeenCalledTimes(1);
    h.range.mockResolvedValue({ data: [], error: null });
    for (let i = 1; i < RATE_LIMITS.adminAction.limit; i++)
      expect((await GET()).status).toBe(200);
    expect((await GET()).status).toBe(429);
  });
});
