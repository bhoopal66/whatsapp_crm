import { beforeEach, describe, expect, it, vi } from 'vitest';

// Moderation needs meeting_can_manage through the caller's client and an
// open seat of this meeting; only then does the service role write, and
// a removal cuts the seat's Cloudflare media.

const mocks = vi.hoisted(() => ({
  getCurrentAccount: vi.fn(),
  rpc: vi.fn(),
  cutSeats: vi.fn(),
  earlierOf: vi.fn(),
  earlier: Promise.resolve([]) as Promise<unknown[]>,
  adminUpdate: vi.fn(),
  adminUpsert: vi.fn(),
  adminDelete: vi.fn(),
  calls: [] as string[],
  removedRows: [{ user_id: 'user-2' }] as unknown[],
  adminEq: [] as [string, unknown][],
  adminFilters: [] as unknown[][],
  adminError: null as unknown,
  adminRows: [{ id: 'x' }] as unknown[],
  seatEq: [] as [string, unknown][],
  profileFilters: [] as unknown[][],
  managers: { data: [] as unknown[] | null, error: null as unknown },
  meeting: null as unknown,
  seat: null as unknown,
}));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: mocks.getCurrentAccount,
}));
vi.mock('@/lib/meetings/cut', () => ({
  cutSeats: (...a: unknown[]) => (
    mocks.calls.push('cut'),
    mocks.cutSeats(...a)
  ),
  recentSeatsOf: (_admin: unknown, who: unknown) => (
    mocks.earlierOf(who),
    mocks.earlier
  ),
}));
vi.mock('@/lib/meetings/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/meetings/server')>()),
  supabaseAdmin: () => ({
    from: (table: string) => {
      if (table === 'profiles') {
        const p = {
          select: () => p,
          eq: (c: string, v: unknown) => (
            mocks.profileFilters.push(['eq', c, v]),
            p
          ),
          in: (c: string, v: unknown) => (
            mocks.profileFilters.push(['in', c, v]),
            p
          ),
          is: (c: string, v: unknown) => (
            mocks.profileFilters.push(['is', c, v]),
            p
          ),
          limit: async () => mocks.managers,
        };
        return p;
      }
      if (table === 'meeting_removed_users') {
        const r = {
          upsert: async (v: unknown, o: unknown) => (
            mocks.calls.push('record'),
            mocks.adminUpsert(v, o),
            { error: null }
          ),
          delete: () => (mocks.adminDelete(), r),
          eq: (c: string, v: unknown) => (mocks.adminEq.push([c, v]), r),
          select: async () => ({ data: mocks.removedRows, error: null }),
        };
        return r;
      }
      const q = {
        update: (v: unknown) => (
          mocks.calls.push('close'),
          mocks.adminUpdate(v),
          q
        ),
        eq: (c: string, v: unknown) => (mocks.adminEq.push([c, v]), q),
        neq: (c: string, v: unknown) => (
          mocks.adminFilters.push(['neq', c, v]),
          q
        ),
        not: (c: string, o: string, v: unknown) => (
          mocks.adminFilters.push(['not', c, o, v]),
          q
        ),
        is: (c: string, v: unknown) => (
          mocks.adminFilters.push(['is', c, v]),
          q
        ),
        select: async () => ({
          data: mocks.adminError ? null : mocks.adminRows,
          error: mocks.adminError,
        }),
      };
      return q;
    },
  }),
}));

import { POST } from './route';

const M = '22222222-2222-4222-8222-222222222222';
const T = '33333333-3333-4333-8333-333333333333';
const params = { params: Promise.resolve({ id: M }) };

function from(table: string) {
  const q: Record<string, unknown> = {};
  q.select = () => q;
  q.eq = (c: string, v: unknown) => {
    if (table === 'meeting_participants') mocks.seatEq.push([c, v]);
    return q;
  };
  q.maybeSingle = async () => {
    if (table === 'meetings') return { data: mocks.meeting, error: null };
    // The seat lives in `mocks.seat`, which belongs to meeting M only.
    const forThisMeeting = mocks.seatEq.some(
      ([c, v]) => c === 'meeting_id' && v === M
    );
    return { data: forThisMeeting ? mocks.seat : null, error: null };
  };
  return q;
}

const moderate = (body: unknown) =>
  POST(
    new Request('http://x', { method: 'POST', body: JSON.stringify(body) }),
    params
  );

describe('POST /api/meetings/[id]/moderate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.earlier = Promise.resolve([]);
    mocks.adminEq = [];
    mocks.adminFilters = [];
    mocks.adminError = null;
    mocks.seatEq = [];
    mocks.adminRows = [{ id: T, cf_session_id: 'sess-2' }];
    mocks.profileFilters = [];
    mocks.managers = { data: [], error: null };
    mocks.calls = [];
    mocks.removedRows = [{ user_id: 'user-2' }];
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.getCurrentAccount.mockResolvedValue({
      role: 'agent',
      userId: 'host-1',
      accountId: 'acct-1',
      supabase: { from, rpc: mocks.rpc },
    });
    mocks.rpc.mockResolvedValue({ data: true, error: null });
    mocks.meeting = {
      id: M,
      account_id: 'acct-1',
      host_user_id: 'host-1',
      status: 'scheduled',
    };
    mocks.seat = {
      id: T,
      user_id: 'user-2',
      cf_session_id: 'sess-2',
      left_at: null,
    };
  });

  it('asks the host to mute and lowers a hand, cutting nothing', async () => {
    expect((await moderate({ target: T, action: 'mute' })).status).toBe(200);
    expect(mocks.rpc).toHaveBeenCalledWith('meeting_can_manage', {
      p_meeting: M,
    });
    expect(mocks.adminUpdate).toHaveBeenLastCalledWith({
      mute_requested_at: expect.any(String),
    });
    expect((await moderate({ target: T, action: 'lower_hand' })).status).toBe(
      200
    );
    expect(mocks.adminUpdate).toHaveBeenLastCalledWith({
      hand_raised_at: null,
    });
    expect(mocks.cutSeats).not.toHaveBeenCalled();
  });

  it('removes a seat: closes it, records who, and cuts its media', async () => {
    const res = await moderate({ target: T, action: 'remove' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const update = mocks.adminUpdate.mock.calls[0][0];
    expect(update).toMatchObject({ removed_by: 'host-1' });
    expect(update.left_at).toBe(update.removed_at);
    expect(mocks.cutSeats).toHaveBeenCalledWith([
      { id: T, cf_session_id: 'sess-2' },
    ]);
  });

  it('closes and cuts every open seat the removed person has here', async () => {
    const other = { id: 'seat-other-tab', cf_session_id: 'sess-3' };
    mocks.adminRows = [{ id: T, cf_session_id: 'sess-2' }, other];
    expect((await moderate({ target: T, action: 'remove' })).status).toBe(200);
    // The close is by person in this meeting, not by the named seat.
    expect(mocks.adminEq).toContainEqual(['meeting_id', M]);
    expect(mocks.adminEq).toContainEqual(['user_id', 'user-2']);
    expect(mocks.adminEq).not.toContainEqual(['id', T]);
    expect(mocks.cutSeats).toHaveBeenCalledWith([
      { id: T, cf_session_id: 'sess-2' },
      other,
    ]);
  });

  it('cuts the sessions of seats the person replaced by rejoining', async () => {
    mocks.earlier = Promise.resolve([{ cf_session_id: 'sess-0' }]);
    expect((await moderate({ target: T, action: 'remove' })).status).toBe(200);
    expect(mocks.earlierOf).toHaveBeenCalledWith({
      accountId: 'acct-1',
      userId: 'user-2',
      meetingId: M,
    });
    expect(mocks.cutSeats).toHaveBeenCalledWith([
      { id: T, cf_session_id: 'sess-2' },
      { cf_session_id: 'sess-0' },
    ]);
  });

  it('still cuts the open seat when the earlier ones cannot be read', async () => {
    mocks.earlier = Promise.reject({ code: '57014' });
    expect((await moderate({ target: T, action: 'remove' })).status).toBe(200);
    expect(mocks.cutSeats).toHaveBeenCalledWith([
      { id: T, cf_session_id: 'sess-2' },
    ]);
  });

  it('refuses to remove the organiser, writing and cutting nothing', async () => {
    // The caller is an admin; the seat is the host's.
    mocks.meeting = { ...(mocks.meeting as object), host_user_id: 'user-2' };
    const res = await moderate({ target: T, action: 'remove' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: "You can't remove the organiser or an admin",
    });
    expect(mocks.adminUpsert).not.toHaveBeenCalled();
    expect(mocks.adminUpdate).not.toHaveBeenCalled();
    expect(mocks.cutSeats).not.toHaveBeenCalled();
  });

  it('refuses to remove a live owner or admin of the account', async () => {
    mocks.managers = { data: [{ id: 'profile-2' }], error: null };
    const res = await moderate({ target: T, action: 'remove' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: "You can't remove the organiser or an admin",
    });
    expect(mocks.profileFilters).toEqual([
      ['eq', 'account_id', 'acct-1'],
      ['eq', 'user_id', 'user-2'],
      ['in', 'account_role', ['owner', 'admin']],
      ['is', 'deactivated_at', null],
    ]);
    expect(mocks.adminUpsert).not.toHaveBeenCalled();
    expect(mocks.adminUpdate).not.toHaveBeenCalled();
    expect(mocks.cutSeats).not.toHaveBeenCalled();
  });

  it('answers 503 and removes nothing when the admin check fails', async () => {
    mocks.managers = { data: null, error: { code: '57014' } };
    expect((await moderate({ target: T, action: 'remove' })).status).toBe(503);
    expect(mocks.adminUpsert).not.toHaveBeenCalled();
    expect(mocks.adminUpdate).not.toHaveBeenCalled();
  });

  it('does not ask who is an admin to mute or lower a hand', async () => {
    mocks.managers = { data: [{ id: 'profile-2' }], error: null };
    expect((await moderate({ target: T, action: 'mute' })).status).toBe(200);
    expect((await moderate({ target: T, action: 'lower_hand' })).status).toBe(
      200
    );
    expect(mocks.profileFilters).toEqual([]);
  });

  it('records the removal before closing the seat and cutting', async () => {
    expect((await moderate({ target: T, action: 'remove' })).status).toBe(200);
    expect(mocks.adminUpsert).toHaveBeenCalledWith(
      {
        meeting_id: M,
        account_id: 'acct-1',
        user_id: 'user-2',
        removed_by: 'host-1',
        removed_at: expect.any(String),
      },
      { onConflict: 'meeting_id,user_id' }
    );
    expect(mocks.calls).toEqual(['record', 'close', 'cut']);
    await moderate({ target: T, action: 'mute' });
    expect(mocks.adminUpsert).toHaveBeenCalledTimes(1);
  });

  it('lets a removed person back in by user id', async () => {
    const U = '44444444-4444-4444-8444-444444444444';
    const res = await moderate({ target: U, action: 'readmit' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mocks.adminDelete).toHaveBeenCalledTimes(1);
    expect(mocks.adminEq).toEqual([
      ['meeting_id', M],
      ['user_id', U],
    ]);
    expect(mocks.seatEq).toEqual([]);
    expect(mocks.adminUpdate).not.toHaveBeenCalled();
    expect(mocks.cutSeats).not.toHaveBeenCalled();
  });

  it('refuses to let the caller back in themselves', async () => {
    const U = '44444444-4444-4444-8444-444444444444';
    mocks.getCurrentAccount.mockResolvedValue({
      role: 'admin',
      userId: U,
      accountId: 'acct-1',
      supabase: { from, rpc: mocks.rpc },
    });
    const res = await moderate({ target: U, action: 'readmit' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: "You can't let yourself back in",
    });
    expect(mocks.adminDelete).not.toHaveBeenCalled();
  });

  it('answers 404 when the person was not removed', async () => {
    mocks.removedRows = [];
    const res = await moderate({ target: T, action: 'readmit' });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: 'That person was not removed from this meeting',
    });
  });

  it('refuses a readmit from someone who cannot manage the meeting', async () => {
    mocks.rpc.mockResolvedValue({ data: false, error: null });
    expect((await moderate({ target: T, action: 'readmit' })).status).toBe(403);
    expect(mocks.adminDelete).not.toHaveBeenCalled();
  });

  it('scopes the seat lookup and the write to this meeting', async () => {
    await moderate({ target: T, action: 'mute' });
    expect(mocks.seatEq).toContainEqual(['meeting_id', M]);
    expect(mocks.adminEq).toContainEqual(['meeting_id', M]);
    expect(mocks.adminEq).toContainEqual(['id', T]);
  });

  it('answers 404 for a seat that belongs to another meeting', async () => {
    mocks.getCurrentAccount.mockResolvedValue({
      role: 'agent',
      userId: 'host-1',
      accountId: 'acct-1',
      supabase: {
        from: (table: string) => {
          const q = from(table) as Record<string, unknown>;
          // Filter on a different meeting id than the route's: finds nothing.
          q.eq = (c: string, v: unknown) => {
            if (table === 'meeting_participants') {
              mocks.seatEq.push([c, c === 'meeting_id' ? 'other' : v]);
            }
            return q;
          };
          return q;
        },
        rpc: mocks.rpc,
      },
    });
    expect((await moderate({ target: T, action: 'remove' })).status).toBe(404);
    expect(mocks.adminUpdate).not.toHaveBeenCalled();
    expect(mocks.cutSeats).not.toHaveBeenCalled();
  });

  it('answers 404 and cuts nothing when the write changed no row', async () => {
    mocks.adminRows = [];
    for (const action of ['mute', 'lower_hand']) {
      const res = await moderate({ target: T, action });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({
        error: 'That person is not in this meeting',
      });
    }
    expect(mocks.cutSeats).not.toHaveBeenCalled();
  });

  it('answers ok to a removal whose seat closed meanwhile: they are barred', async () => {
    mocks.adminRows = [];
    const res = await moderate({ target: T, action: 'remove' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mocks.adminUpsert).toHaveBeenCalledTimes(1);
    expect(mocks.cutSeats).not.toHaveBeenCalled();
  });

  it('refuses someone who cannot manage the meeting, writing nothing', async () => {
    mocks.rpc.mockResolvedValue({ data: false, error: null });
    expect((await moderate({ target: T, action: 'remove' })).status).toBe(403);
    expect(mocks.adminUpdate).not.toHaveBeenCalled();
    expect(mocks.cutSeats).not.toHaveBeenCalled();
  });

  it('answers 503 when meeting_can_manage itself fails', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { code: '57014' } });
    expect((await moderate({ target: T, action: 'mute' })).status).toBe(503);
    expect(mocks.adminUpdate).not.toHaveBeenCalled();
  });

  it('refuses a closed seat, an ended meeting and removing yourself', async () => {
    mocks.seat = { id: T, user_id: 'user-2', left_at: '2026-10-15T08:00:00Z' };
    expect((await moderate({ target: T, action: 'mute' })).status).toBe(404);
    mocks.seat = { id: T, user_id: 'host-1', left_at: null };
    expect((await moderate({ target: T, action: 'remove' })).status).toBe(400);
    mocks.meeting = { id: M, account_id: 'acct-1', status: 'ended' };
    expect((await moderate({ target: T, action: 'mute' })).status).toBe(409);
    expect(mocks.adminUpdate).not.toHaveBeenCalled();
  });

  it('refuses a bad body and a bank guest', async () => {
    expect((await moderate({ target: T, action: 'ban' })).status).toBe(400);
    mocks.getCurrentAccount.mockResolvedValue({
      role: 'bank_guest',
      supabase: { from, rpc: mocks.rpc },
    });
    const res = await moderate({ target: T, action: 'mute' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: 'Video meetings are for staff only',
    });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  describe('bulk actions', () => {
    it('mute_all stamps every open seat but the caller’s own', async () => {
      mocks.adminRows = [{ id: 'a' }, { id: 'b' }];
      const res = await moderate({ action: 'mute_all' });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, count: 2 });
      expect(mocks.adminUpdate).toHaveBeenCalledWith({
        mute_requested_at: expect.any(String),
      });
      expect(mocks.adminFilters).toEqual([
        ['neq', 'user_id', 'host-1'],
        ['is', 'left_at', null],
      ]);
      expect(mocks.adminEq).toEqual([['meeting_id', M]]);
    });

    it('lower_all_hands clears only the hands that are up', async () => {
      mocks.adminRows = [{ id: 'a' }];
      expect(
        await (await moderate({ action: 'lower_all_hands' })).json()
      ).toEqual({ ok: true, count: 1 });
      expect(mocks.adminUpdate).toHaveBeenCalledWith({ hand_raised_at: null });
      expect(mocks.adminFilters).toEqual([
        ['not', 'hand_raised_at', 'is', null],
        ['is', 'left_at', null],
      ]);
      expect(mocks.adminEq).toEqual([['meeting_id', M]]);
    });

    it('answers a count of 0 when nobody matched', async () => {
      mocks.adminRows = [];
      expect(await (await moderate({ action: 'mute_all' })).json()).toEqual({
        ok: true,
        count: 0,
      });
    });

    it('refuses a stray target, reading nothing', async () => {
      for (const target of [T, null]) {
        const res = await moderate({ action: 'mute_all', target });
        expect(res.status).toBe(400);
      }
      expect(mocks.rpc).not.toHaveBeenCalled();
      expect(mocks.adminUpdate).not.toHaveBeenCalled();
    });

    it('answers 403 to a non-manager', async () => {
      mocks.rpc.mockResolvedValue({ data: false, error: null });
      expect((await moderate({ action: 'mute_all' })).status).toBe(403);
      expect(mocks.adminUpdate).not.toHaveBeenCalled();
    });

    it('answers 404 for a meeting the caller cannot see', async () => {
      mocks.meeting = null;
      expect((await moderate({ action: 'lower_all_hands' })).status).toBe(404);
      expect(mocks.adminUpdate).not.toHaveBeenCalled();
    });

    it('answers 409 on a closed meeting', async () => {
      mocks.meeting = { id: M, account_id: 'acct-1', status: 'ended' };
      expect((await moderate({ action: 'mute_all' })).status).toBe(409);
      expect(mocks.adminUpdate).not.toHaveBeenCalled();
    });

    it('answers 503, not 403, when the manage check fails', async () => {
      mocks.rpc.mockResolvedValue({ data: null, error: { code: '57014' } });
      const res = await moderate({ action: 'mute_all' });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: 'temporarily_unavailable' });
      expect(mocks.adminUpdate).not.toHaveBeenCalled();
    });

    it('answers 500 when the write fails', async () => {
      mocks.adminError = { code: 'XX000' };
      expect((await moderate({ action: 'mute_all' })).status).toBe(500);
    });
  });
});
