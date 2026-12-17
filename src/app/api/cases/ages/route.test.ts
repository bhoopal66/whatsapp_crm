import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  getCurrentAccount: vi.fn(),
  list: vi.fn(),
}));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: m.getCurrentAccount,
}));
vi.mock('@/lib/submission-groups/server', () => ({
  supabaseAdmin: () => ({}),
}));
vi.mock('@/lib/cases/inbox', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cases/inbox')>()),
  CaseInbox: class {
    list = m.list;
  },
}));

import { GET, MAX_PAGES } from './route';

const DAY = 86_400_000;
const rowAged = (days: number) => ({
  lastActivityAt: new Date(Date.now() - days * DAY - 3_600_000),
  openedAt: new Date(Date.now() - 400 * DAY),
});

beforeEach(() => {
  vi.clearAllMocks();
  m.getCurrentAccount.mockResolvedValue({
    userId: 'u-1',
    accountId: 'acc-1',
    salesRestricted: false,
  });
});

describe('GET /api/cases/ages', () => {
  it('counts the pages together and passes the cursor on', async () => {
    m.list
      .mockResolvedValueOnce({
        rows: [rowAged(1), rowAged(5), rowAged(40)],
        nextCursor: '{"now":"x"}',
      })
      .mockResolvedValueOnce({
        rows: [rowAged(2), rowAged(20)],
        nextCursor: null,
      });
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({
      counts: [2, 1, 0, 1, 1],
      truncated: false,
    });
    expect(m.list).toHaveBeenCalledTimes(2);
    expect(m.list.mock.calls[0]).toMatchObject([
      'u-1',
      'acc-1',
      {},
      { limit: 200, now: expect.any(Date) },
    ]);
    expect(m.list.mock.calls[1][3]).toEqual({
      limit: 200,
      after: '{"now":"x"}',
    });
  });

  it('stops at 25 pages and says the counts are floors', async () => {
    m.list.mockResolvedValue({ rows: [rowAged(1)], nextCursor: 'more' });
    const body = await (await GET()).json();
    expect(m.list).toHaveBeenCalledTimes(MAX_PAGES);
    expect(MAX_PAGES).toBe(25);
    expect(body).toEqual({ counts: [25, 0, 0, 0, 0], truncated: true });
  });

  it('is not truncated when the last allowed page is also the last', async () => {
    m.list.mockImplementation(async () => ({
      rows: [rowAged(1)],
      nextCursor: m.list.mock.calls.length >= 25 ? null : 'more',
    }));
    expect((await (await GET()).json()).truncated).toBe(false);
  });

  it('refuses a restricted sales department', async () => {
    m.getCurrentAccount.mockResolvedValue({
      userId: 'u-1',
      accountId: 'acc-1',
      salesRestricted: true,
    });
    expect((await GET()).status).toBe(403);
    expect(m.list).not.toHaveBeenCalled();
  });
});
