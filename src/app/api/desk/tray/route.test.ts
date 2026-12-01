import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ getCurrentAccount: vi.fn(), rpc: vi.fn() }));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: m.getCurrentAccount,
}));
vi.mock('@/lib/submission-groups/server', () => ({
  supabaseAdmin: () => ({ rpc: m.rpc }),
}));

import { verifyMediaGrant } from '@/lib/media/media-grant';

import { GET } from './route';

const get = (query: string) =>
  GET(new Request(`http://x/api/desk/tray${query}`));

beforeEach(() => {
  vi.clearAllMocks();
  m.getCurrentAccount.mockResolvedValue({
    userId: 'u-1',
    accountId: 'acc-1',
    salesRestricted: false,
  });
  m.rpc.mockResolvedValue({ data: [{ items: [], total: 0 }], error: null });
});

describe('GET /api/desk/tray search (migration 348)', () => {
  it('passes the search, trimmed, as the caller in the active account', async () => {
    const res = await get(`?state=open&q=${encodeURIComponent('  +971 50 ')}`);
    expect(res.status).toBe(200);
    expect(m.rpc).toHaveBeenCalledWith(
      'desk_tray_page',
      expect.objectContaining({
        p_actor: 'u-1',
        p_account: 'acc-1',
        p_state: 'open',
        p_q: '+971 50',
      })
    );
  });

  it('cuts a long search to 100 characters', async () => {
    await get(`?q=${encodeURIComponent('م'.repeat(150))}`);
    expect(m.rpc.mock.calls[0][1].p_q).toBe('م'.repeat(100));
  });

  it('asks the unsearched tray when q is missing or blank', async () => {
    await get('');
    await get('?q=%20%20');
    expect(m.rpc).toHaveBeenCalledTimes(2);
    for (const [, args] of m.rpc.mock.calls)
      expect(args).not.toHaveProperty('p_q');
  });
});

describe('GET /api/desk/tray files (migration 380)', () => {
  it('gives each open file a pass for the caller', async () => {
    const path =
      'account-11111111-1111-4111-8111-111111111111/inbound/passport.jpg';
    m.rpc.mockResolvedValue({
      data: [
        {
          items: [
            {
              tray_id: 't-1',
              reason: 'no_case',
              state: 'open',
              received_at: '2026-12-01T00:00:00Z',
              media_url: `https://db.example/storage/v1/object/public/chat-media/${path}`,
            },
          ],
          total: 1,
        },
      ],
      error: null,
    });
    const res = await get('');
    const body = (await res.json()) as { items: { mediaUrl: string }[] };
    const [base, query] = body.items[0].mediaUrl.split('?');
    expect(base).toBe(`/api/media/chat-media/${path}`);
    const g = new URLSearchParams(query).get('g');
    expect(verifyMediaGrant(g, 'u-1', path)).toBe(true);
    expect(verifyMediaGrant(g, 'u-2', path)).toBe(false);
  });
});
