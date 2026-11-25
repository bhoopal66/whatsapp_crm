import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  requireRole: vi.fn(),
  campaign: null as { total_recipients: number } | null,
  hit: [] as { id: string }[],
  calls: [] as [string, ...unknown[]][],
}));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  requireRole: h.requireRole,
}));
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    from: () => {
      const q: Record<string, unknown> = {};
      for (const m of ['select', 'update', 'eq', 'in', 'is'])
        q[m] = (...args: unknown[]) => {
          h.calls.push([m, ...args]);
          return q;
        };
      q.maybeSingle = async () => ({ data: h.campaign, error: null });
      q.then = (ok: (v: unknown) => unknown) =>
        Promise.resolve({ data: h.hit, error: null }).then(ok);
      return q;
    },
  }),
}));

import { ForbiddenError } from '@/lib/auth/account';
import { POST } from './route';

const post = () =>
  POST(new Request('http://localhost', { method: 'POST' }), {
    params: Promise.resolve({ id: 'bc-1' }),
  });

beforeEach(() => {
  h.calls = [];
  h.campaign = { total_recipients: 7 };
  h.hit = [{ id: 'bc-1' }];
  h.requireRole.mockReset().mockResolvedValue({
    accountId: 'acct-1',
    userId: 'u',
    role: 'admin',
    department: null,
  });
});

describe('POST /api/whatsapp/broadcast/[id]/fail', () => {
  it('fails the own campaign nothing was sent of', async () => {
    expect((await post()).status).toBe(200);
    expect(h.requireRole).toHaveBeenCalledWith('admin');
    expect(h.calls).toContainEqual([
      'update',
      { status: 'failed', failed_count: 7 },
    ]);
    const after = h.calls.slice(h.calls.findIndex((c) => c[0] === 'update'));
    for (const filter of [
      ['eq', 'id', 'bc-1'],
      ['eq', 'account_id', 'acct-1'],
      ['in', 'status', ['scheduled', 'sending']],
      ['eq', 'sent_count', 0],
      ['is', 'delivery_locked_at', null],
    ])
      expect(after).toContainEqual(filter);
  });

  it('is not found in another workspace, and writes nothing', async () => {
    h.campaign = null;
    expect((await post()).status).toBe(404);
    expect(h.calls.some((c) => c[0] === 'update')).toBe(false);
  });

  it('leaves one that is being sent', async () => {
    h.hit = [];
    expect((await post()).status).toBe(409);
  });

  it('refuses anybody below admin', async () => {
    h.requireRole.mockRejectedValue(new ForbiddenError('no'));
    expect((await post()).status).toBe(403);
    expect(h.calls).toEqual([]);
  });
});
