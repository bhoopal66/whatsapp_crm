import { beforeEach, describe, expect, it, vi } from 'vitest';

// Join checks meeting_can_view through the caller's client; only then
// does the service role close the caller's other seats and insert the
// new one.

const mocks = vi.hoisted(() => ({
  getCurrentAccount: vi.fn(),
  createSession: vi.fn(),
  meetingIceServers: vi.fn(),
  configured: vi.fn(() => true),
  rpc: vi.fn(),
  cutSeats: vi.fn(),
  meeting: null as unknown,
  canManage: { data: false, error: null } as unknown,
  seats: { data: [], error: null } as unknown,
  seatEq: [] as [string, unknown][],
  removal: null as unknown,
  removalEq: [] as [string, unknown][],
  adminCalls: [] as string[],
  replaced: [] as { cf_session_id: string }[],
  insertResults: [] as { data: unknown; error: unknown }[],
}));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: mocks.getCurrentAccount,
}));
vi.mock('@/lib/meetings/sfu', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/meetings/sfu')>()),
  isMeetingsConfigured: mocks.configured,
  createSession: mocks.createSession,
}));
vi.mock('@/lib/meetings/cut', () => ({ cutSeats: mocks.cutSeats }));
vi.mock('@/lib/meetings/turn', () => ({
  meetingIceServers: mocks.meetingIceServers,
}));
vi.mock('@/lib/meetings/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/meetings/server')>()),
  supabaseAdmin: () => ({
    from: () => {
      const q: Record<string, unknown> = {};
      q.update = () => (mocks.adminCalls.push('close'), q);
      q.eq = () => q;
      q.is = () => ({
        select: async () => ({ data: mocks.replaced, error: null }),
      });
      q.insert = (row: unknown) => (
        mocks.adminCalls.push(`insert ${JSON.stringify(row)}`),
        q
      );
      q.select = () => q;
      q.single = async () =>
        mocks.insertResults.shift() ?? { data: { id: 'part-1' }, error: null };
      return q;
    },
  }),
}));

import { __resetRateLimitForTests } from '@/lib/rate-limit';

import { POST } from './route';

const M = '22222222-2222-4222-8222-222222222222';
const params = { params: Promise.resolve({ id: M }) };

function meetings(table = 'meetings') {
  const q: Record<string, unknown> = {};
  q.select = () => q;
  q.eq = (c: string, v: unknown) => {
    if (table === 'meeting_removed_users') mocks.removalEq.push([c, v]);
    if (table === 'meeting_participants') mocks.seatEq.push([c, v]);
    return q;
  };
  if (table === 'meeting_participants') {
    q.then = (resolve: (v: unknown) => void) => resolve(mocks.seats);
  }
  q.maybeSingle = async () => ({
    data: table === 'meeting_removed_users' ? mocks.removal : mocks.meeting,
    error: null,
  });
  return q;
}

const join = () => POST(new Request('http://x', { method: 'POST' }), params);

describe('POST /api/meetings/[id]/join', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.adminCalls = [];
    mocks.replaced = [];
    __resetRateLimitForTests();
    mocks.removal = null;
    mocks.removalEq = [];
    mocks.insertResults = [];
    mocks.canManage = { data: false, error: null };
    mocks.seats = { data: [], error: null };
    mocks.seatEq = [];
    mocks.configured.mockReturnValue(true);
    mocks.getCurrentAccount.mockResolvedValue({
      role: 'agent',
      userId: 'user-1',
      accountId: 'acct-1',
      supabase: { from: meetings, rpc: mocks.rpc },
    });
    mocks.rpc.mockResolvedValue({ data: true, error: null });
    mocks.meeting = { id: M, account_id: 'acct-1', status: 'scheduled' };
    mocks.createSession.mockResolvedValue({ sessionId: 'sess-1' });
    mocks.meetingIceServers.mockResolvedValue([
      { urls: 'stun:stun.cloudflare.com:3478' },
    ]);
  });

  it('hands out the TURN servers lib/meetings/turn minted', async () => {
    const turn = [
      {
        urls: ['turns:turn.cloudflare.com:443?transport=tcp'],
        username: 'u',
        credential: 'c',
      },
    ];
    mocks.meetingIceServers.mockResolvedValue(turn);
    expect((await (await join()).json()).iceServers).toEqual(turn);
  });

  it('opens a session, closes older seats, inserts the new one', async () => {
    const res = await join();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      participantId: 'part-1',
      sessionId: 'sess-1',
      iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }],
    });
    expect(mocks.rpc).toHaveBeenCalledWith('meeting_can_view', {
      p_meeting: M,
    });
    expect(mocks.adminCalls).toEqual([
      'close',
      `insert ${JSON.stringify({ meeting_id: M, account_id: 'acct-1', user_id: 'user-1', cf_session_id: 'sess-1' })}`,
    ]);
  });

  it('cuts the session of the seat it replaces', async () => {
    mocks.replaced = [{ cf_session_id: 'sess-0' }];
    expect((await join()).status).toBe(200);
    expect(mocks.cutSeats).toHaveBeenCalledWith([{ cf_session_id: 'sess-0' }]);
  });

  it('cuts nothing on a first join', async () => {
    await join();
    expect(mocks.cutSeats).not.toHaveBeenCalled();
  });

  it('is limited per person, before any Cloudflare call', async () => {
    for (let i = 0; i < 40; i += 1) await join();
    mocks.createSession.mockClear();
    expect((await join()).status).toBe(429);
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it('retries once when a racing tab took the open seat (23505)', async () => {
    mocks.insertResults = [{ data: null, error: { code: '23505' } }];
    const res = await join();
    expect(res.status).toBe(200);
    expect(mocks.adminCalls.filter((c) => c === 'close')).toHaveLength(2);
    expect(mocks.adminCalls.filter((c) => c.startsWith('insert'))).toHaveLength(
      2
    );
  });

  it('answers 404 when meeting_can_view says no, writing nothing', async () => {
    mocks.rpc.mockResolvedValue({ data: false, error: null });
    expect((await join()).status).toBe(404);
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.adminCalls).toEqual([]);
  });

  it('answers 503, not 404, when meeting_can_view itself fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.rpc.mockResolvedValue({ data: null, error: { code: '57014' } });
    const res = await join();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'temporarily_unavailable' });
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.adminCalls).toEqual([]);
  });

  it('refuses someone the host removed, before any Cloudflare session', async () => {
    mocks.removal = { user_id: 'user-1' };
    const res = await join();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'removed_from_meeting' });
    expect(mocks.removalEq).toEqual([
      ['meeting_id', M],
      ['user_id', 'user-1'],
    ]);
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.adminCalls).toEqual([]);
  });

  it('refuses a join that races a removal and cuts its new session', async () => {
    // Not removed at the check; 110's trigger refuses the seat insert.
    mocks.insertResults = [
      {
        data: null,
        error: {
          code: 'P0001',
          message: 'removed_from_meeting',
        },
      },
    ];
    const res = await join();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'removed_from_meeting' });
    expect(mocks.cutSeats).toHaveBeenCalledWith([{ cf_session_id: 'sess-1' }]);
    expect(mocks.adminCalls.filter((c) => c.startsWith('insert'))).toHaveLength(
      1
    );
  });

  it('cuts nothing when the seat opens or fails for another reason', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await join()).status).toBe(200);
    mocks.insertResults = [
      { data: null, error: { code: 'P0001', message: 'something_else' } },
    ];
    expect((await join()).status).toBe(400);
    expect(mocks.cutSeats).not.toHaveBeenCalled();
  });

  it('answers 409 for an ended or cancelled meeting', async () => {
    mocks.meeting = { id: M, account_id: 'acct-1', status: 'ended' };
    expect((await join()).status).toBe(409);
    expect(mocks.adminCalls).toEqual([]);
  });

  it('answers 503 meetings_not_configured without the env vars', async () => {
    mocks.configured.mockReturnValue(false);
    const res = await join();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'meetings_not_configured' });
  });

  it('refuses a bank guest', async () => {
    mocks.getCurrentAccount.mockResolvedValue({
      role: 'bank_guest',
      supabase: { from: meetings, rpc: mocks.rpc },
    });
    expect((await join()).status).toBe(403);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  describe('a locked meeting', () => {
    const ago = (minutes: number) =>
      new Date(Date.now() - minutes * 60_000).toISOString();
    const LOCKED = {
      id: M,
      account_id: 'acct-1',
      status: 'scheduled',
      locked_at: '2026-11-05T10:00:00.000Z',
    };

    beforeEach(() => {
      mocks.meeting = LOCKED;
      mocks.rpc.mockImplementation(async (fn: string) =>
        fn === 'meeting_can_manage'
          ? mocks.canManage
          : { data: true, error: null }
      );
    });

    it('refuses a newcomer with 423 before any Cloudflare call', async () => {
      const res = await join();
      expect(res.status).toBe(423);
      expect(await res.json()).toEqual({ error: 'meeting_locked' });
      expect(mocks.createSession).not.toHaveBeenCalled();
      expect(mocks.meetingIceServers).not.toHaveBeenCalled();
      expect(mocks.adminCalls).toEqual([]);
      expect(mocks.seatEq).toEqual([
        ['meeting_id', M],
        ['user_id', 'user-1'],
      ]);
    });

    it('lets someone who can manage it in', async () => {
      mocks.canManage = { data: true, error: null };
      expect((await join()).status).toBe(200);
      expect(mocks.createSession).toHaveBeenCalled();
    });

    it('lets someone with an open seat back in', async () => {
      mocks.seats = {
        data: [{ left_at: null, last_seen_at: ago(1) }],
        error: null,
      };
      expect((await join()).status).toBe(200);
    });

    it('lets a seat closed within 5 minutes back in', async () => {
      mocks.seats = {
        data: [{ left_at: ago(4), last_seen_at: ago(4) }],
        error: null,
      };
      expect((await join()).status).toBe(200);
    });

    it('refuses a seat closed 6 minutes ago', async () => {
      mocks.seats = {
        data: [{ left_at: ago(6), last_seen_at: ago(6) }],
        error: null,
      };
      expect((await join()).status).toBe(423);
      expect(mocks.createSession).not.toHaveBeenCalled();
    });

    it('still answers a removal as a removal', async () => {
      mocks.removal = { user_id: 'user-1' };
      expect(await (await join()).json()).toEqual({
        error: 'removed_from_meeting',
      });
    });

    it('answers 503, not 423, when the manage check fails', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      mocks.canManage = { data: null, error: { code: '57014' } };
      const res = await join();
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: 'temporarily_unavailable' });
      expect(mocks.createSession).not.toHaveBeenCalled();
    });

    it('answers 503, not 423, when the seat read fails', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      mocks.seats = { data: null, error: { code: '57014' } };
      expect((await join()).status).toBe(503);
      expect(mocks.createSession).not.toHaveBeenCalled();
    });

    it.each([
      ['unlocked', { locked_at: null }],
      ['on a database without 176', {}],
    ])('joins as ever when %s', async (_name, extra) => {
      mocks.meeting = {
        id: M,
        account_id: 'acct-1',
        status: 'scheduled',
        ...extra,
      };
      expect((await join()).status).toBe(200);
      expect(mocks.rpc).not.toHaveBeenCalledWith(
        'meeting_can_manage',
        expect.anything()
      );
      expect(mocks.seatEq).toEqual([]);
    });
  });
});
