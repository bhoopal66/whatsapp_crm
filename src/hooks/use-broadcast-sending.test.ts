import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { WorkspaceChangedError } from '@/lib/auth/workspace-changed';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';

import { fakeDb, type Row } from '@/lib/whatsapp/broadcast.fake';

// The hook module pulls in the browser Supabase client and the auth
// context; neither is needed for the pure helper under test.
const h = vi.hoisted(() => ({ client: {} as Record<string, unknown> }));
vi.mock('@/lib/supabase/client', () => ({ createClient: () => h.client }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: 'acct' }) }));

import { unsavedInMemory } from '@/lib/app-update/unsaved';
import {
  deliverOnServer,
  estimateAudience,
  resolveSendTime,
  useBroadcastSending,
  type AudienceConfig,
} from './use-broadcast-sending';

const DUBAI = { start: '21:00', end: '08:00', tz: 'Asia/Dubai' };

describe('resolveSendTime', () => {
  const now = new Date('2026-09-16T08:00:00Z'); // 12:00 Dubai

  it('sends now when nothing is scheduled and no quiet hours apply', () => {
    expect(resolveSendTime(now, null, null)).toBeNull();
  });

  it('keeps a future schedule as-is outside quiet hours', () => {
    const at = new Date('2026-09-17T09:00:00Z');
    expect(resolveSendTime(now, at, DUBAI)).toBe(at);
  });

  it('treats a schedule in the past as "send now"', () => {
    const past = new Date('2026-09-16T07:00:00Z');
    expect(resolveSendTime(now, past, null)).toBeNull();
  });

  it('turns a send-now inside quiet hours into a schedule for the window end', () => {
    const late = new Date('2026-09-16T19:30:00Z'); // 23:30 Dubai
    expect(resolveSendTime(late, null, DUBAI)?.toISOString()).toBe(
      '2026-09-17T04:00:00.000Z'
    );
  });

  it('pushes a schedule that lands inside quiet hours to the window end', () => {
    const at = new Date('2026-09-18T20:00:00Z'); // 00:00 Dubai on the 19th
    expect(resolveSendTime(now, at, DUBAI)?.toISOString()).toBe(
      '2026-09-19T04:00:00.000Z'
    );
  });
});

describe('deliverOnServer', () => {
  const answer = (status: number, body: Row) =>
    new Response(JSON.stringify(body), { status });
  const fetchMock = vi.fn<() => Promise<Response>>();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    // A pass that always says there is more: the loop must end itself.
    let remaining = 5000;
    fetchMock.mockImplementation(async () =>
      answer(202, { remaining: (remaining -= 1000) })
    );
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const tables = (row: Row) => ({
    broadcasts: [{ id: 'bc-1', delivery_locked_at: null }] as Row[],
    broadcast_recipients: [
      { id: 'r1', broadcast_id: 'bc-1', error_message: null, ...row },
    ] as Row[],
  });
  const run = async (t: Record<string, Row[]>) => {
    const done = deliverOnServer(fakeDb(t) as never, 'bc-1', 5000);
    done.catch(() => {});
    await vi.runAllTimersAsync();
    return done;
  };

  it('runs every pass of a campaign that keeps sending', async () => {
    await run(tables({ status: 'pending' }));
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('stops after a pass that stopped early', async () => {
    await run(
      tables({ status: 'pending', error_message: 'This number reached…' })
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('goes on past recipients that failed for their own reason', async () => {
    await run(tables({ status: 'failed', error_message: 'No such number' }));
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('stops when a pass left as many as before', async () => {
    fetchMock.mockImplementation(async () => answer(202, { remaining: 1000 }));
    await run(tables({ status: 'pending' }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('pauses when quiet hours begin between passes, and throws on the first', async () => {
    const t = tables({ status: 'pending' });
    const quiet = async () =>
      answer(400, { code: 'quiet_hours', error: 'quiet' });
    fetchMock
      .mockImplementationOnce(async () => answer(202, { remaining: 10 }))
      .mockImplementation(quiet);
    await run(t);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await expect(run(t)).rejects.toThrow('quiet');
  });

  it('ends with the reason when another workspace is active', async () => {
    // The server's own answer, whatever its status is.
    const err = new WorkspaceChangedError();
    fetchMock.mockImplementation(async () => answer(err.status, err.toBody()));
    await expect(
      run({
        ...tables({ status: 'pending' }),
        broadcasts: [{ id: 'bc-1', delivery_locked_at: null }],
      })
    ).rejects.toThrow('another workspace');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('leaves the status to the route when nothing is left to send', async () => {
    const t = tables({ status: 'sent' });
    t.broadcasts[0].status = 'sent';
    fetchMock.mockImplementation(async () =>
      answer(400, { code: 'nothing_to_resume' })
    );
    await run(t);
    expect(t.broadcasts[0].status).toBe('sent');
  });
});

describe('a campaign this tab is sending', () => {
  it('holds the tab from reloading by itself until it ends', async () => {
    let answer: (a: unknown) => void = () => {};
    const getSession = () => new Promise((resolve) => (answer = resolve));
    h.client = { auth: { getSession } };
    const seen =
      vi.fn<(hook: ReturnType<typeof useBroadcastSending>) => void>();
    function Screen() {
      seen(useBroadcastSending());
      return null;
    }
    renderToStaticMarkup(createElement(Screen));
    expect(unsavedInMemory()).toBe(false);

    const sending = seen.mock.calls[0][0].createAndSendBroadcast({} as never);
    expect(unsavedInMemory()).toBe(true);
    answer({ data: { session: null } });
    await expect(sending).rejects.toThrow('not signed in');
    expect(unsavedInMemory()).toBe(false);
  });
});

describe('frequency cap when a campaign is built', () => {
  const ago = (days: number) =>
    new Date(Date.now() - days * 86_400_000).toISOString();
  /** One recipient row per customer c0, c1, ... of another campaign. */
  const ROWS: { status: string; sent_at?: string; broadcasts: Row | null }[] = [
    { status: 'pending', broadcasts: { status: 'scheduled' } },
    { status: 'pending', broadcasts: { status: 'sending' } },
    // Appointed lately, built long ago: the appointment counts.
    {
      status: 'pending',
      broadcasts: {
        status: 'sending',
        created_at: ago(30),
        scheduled_at: ago(1),
      },
    },
    { status: 'read', sent_at: ago(2), broadcasts: { status: 'sent' } },
    // Not skipped: abandoned, stopped, already refused, outside the window.
    {
      status: 'pending',
      broadcasts: { status: 'sending', created_at: ago(8) },
    },
    { status: 'pending', broadcasts: { status: 'stopped' } },
    { status: 'failed', broadcasts: { status: 'sending' } },
    { status: 'read', sent_at: ago(4), broadcasts: { status: 'sent' } },
  ];
  const KEPT = ['c4', 'c5', 'c6', 'c7'];
  const tables = (): Record<string, Row[]> => ({
    contacts: ROWS.map((_, i) => ({ id: `c${i}`, opted_out_at: null })),
    broadcast_recipients: [
      ...ROWS.map((r, i) => ({
        id: `r${i}`,
        contact_id: `c${i}`,
        ...r,
        broadcasts: { created_at: ago(1), scheduled_at: null, ...r.broadcasts },
      })),
      // A deleted contact's row.
      {
        id: 'r9',
        contact_id: null,
        status: 'pending',
        broadcasts: { status: 'scheduled' },
      },
    ],
    conversations: [],
    broadcasts: [],
  });
  const audience = (skipRecentDays?: number): AudienceConfig => ({
    type: 'all',
    skipRecentDays,
  });
  const estimate = (days?: number, opts = {}) =>
    estimateAudience(fakeDb(tables(), opts) as never, 'acct', audience(days));
  const build = async (
    t: Record<string, Row[]>,
    days?: number,
    opts: Parameters<typeof fakeDb>[1] = {}
  ) => {
    h.client = {
      ...fakeDb(t, opts),
      auth: {
        getSession: async () => ({ data: { session: { user: { id: 'u' } } } }),
      },
    };
    const render = vi.fn<(api: ReturnType<typeof useBroadcastSending>) => null>(
      () => null
    );
    const Probe = () => render(useBroadcastSending());
    renderToStaticMarkup(createElement(Probe));
    await render.mock.calls[0][0].createAndSendBroadcast({
      name: 'n',
      template: { name: 't', language: 'en_US' } as never,
      audience: audience(days),
      variables: {},
      scheduledAt: new Date(Date.now() + 3_600_000),
    });
    return t.broadcast_recipients
      .filter((r) => r.broadcast_id)
      .map((r) => r.contact_id);
  };

  it('leaves out whom other campaigns messaged or are about to', async () => {
    const t = tables();
    expect(await build(t, 3)).toEqual(KEPT);
    expect(t.broadcasts[0]).toMatchObject({
      skip_recent_days: 3,
      audience_filter: { skipRecentDays: 3 },
      total_recipients: 4,
    });
  });

  it('the estimate counts the same', async () => {
    expect((await estimate(3))?.recipients).toBe(KEPT.length);
    expect((await estimate())?.recipients).toBe(ROWS.length);
  });

  it('a read that fails builds nothing', async () => {
    let reads = 0;
    const fail = ({ table }: { table: string }) =>
      table === 'broadcast_recipients' && ++reads === 2 ? 'timeout' : null;
    await expect(estimate(3, { fail })).rejects.toThrow('timeout');
    reads = 0;
    const t = tables();
    await expect(build(t, 3, { fail })).rejects.toThrow('timeout');
    expect(t.broadcasts).toEqual([]);
  });

  it('a campaign without a cap does not name the column', async () => {
    const t = tables();
    expect(await build(t)).toHaveLength(ROWS.length);
    expect(t.broadcasts[0]).not.toHaveProperty('skip_recent_days');
  });

  it.each(['PGRST204', '42703'])(
    'before migration 301 (%s) a capped campaign is still built',
    async (code) => {
      const t = tables();
      const refuseInsert = (_: string, rows: Row[]) =>
        'skip_recent_days' in rows[0] ? { code, message: 'no column' } : null;
      expect(await build(t, 3, { refuseInsert })).toEqual(KEPT);
      expect(t.broadcasts).toHaveLength(1);
    }
  );
});

describe('active chats and open applications when a campaign is built', () => {
  const ago = (days: number) =>
    new Date(Date.now() - days * 86_400_000).toISOString();
  // c0, c5: sent. c1: busy. c2: busy and opted out. c3: busy and capped
  // (sent another campaign two days ago). c4: opted out.
  const BUSY = ['c1', 'c2', 'c3'];
  const tables = (): Record<string, Row[]> => ({
    contacts: ['c0', 'c1', 'c2', 'c3', 'c4', 'c5'].map((id) => ({
      id,
      opted_out_at: id === 'c2' || id === 'c4' ? ago(10) : null,
    })),
    broadcast_recipients: [
      {
        id: 'r3',
        contact_id: 'c3',
        status: 'read',
        sent_at: ago(2),
        broadcasts: { status: 'sent', created_at: ago(2), scheduled_at: null },
      },
    ],
    conversations: [],
    broadcasts: [],
  });
  const busyRpc = (data: unknown = BUSY, error: string | null = null) =>
    vi.fn((name: string, args: Row) =>
      name === 'broadcast_busy_contacts' && 'p_days' in args
        ? {
            data: error ? null : data,
            error: error ? { message: error } : null,
          }
        : { data: null, error: { message: `unexpected rpc ${name}` } }
    );
  const build = async (
    t: Record<string, Row[]>,
    audience: AudienceConfig,
    opts: Parameters<typeof fakeDb>[1] = {}
  ) => {
    h.client = {
      ...fakeDb(t, opts),
      auth: {
        getSession: async () => ({ data: { session: { user: { id: 'u' } } } }),
      },
    };
    const render = vi.fn<(api: ReturnType<typeof useBroadcastSending>) => null>(
      () => null
    );
    const Probe = () => render(useBroadcastSending());
    renderToStaticMarkup(createElement(Probe));
    await render.mock.calls[0][0].createAndSendBroadcast({
      name: 'n',
      template: { name: 't', language: 'en_US' } as never,
      audience,
      variables: {},
      scheduledAt: new Date(Date.now() + 3_600_000),
    });
    return t.broadcast_recipients
      .filter((r) => r.broadcast_id)
      .map((r) => r.contact_id);
  };

  it('is on by default: asks for 90 days and leaves out the busy contacts', async () => {
    const rpc = busyRpc();
    expect(await build(tables(), { type: 'all' }, { rpc })).toEqual([
      'c0',
      'c5',
    ]);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('broadcast_busy_contacts', {
      p_days: 90,
    });
  });

  it('asks for the period the admin chose', async () => {
    const rpc = busyRpc();
    await build(tables(), { type: 'all', skipActiveDays: 30 }, { rpc });
    expect(rpc).toHaveBeenCalledWith('broadcast_busy_contacts', {
      p_days: 30,
    });
  });

  it('switched off, asks nothing and names no column', async () => {
    const t = tables();
    const rpc = busyRpc();
    expect(await build(t, { type: 'all', skipActiveDays: 0 }, { rpc })).toEqual(
      ['c0', 'c1', 'c3', 'c5']
    );
    expect(rpc).not.toHaveBeenCalled();
    expect(t.broadcasts[0]).not.toHaveProperty('skip_active_days');
    expect(t.broadcasts[0].audience_filter).toMatchObject({
      skipActiveDays: 0,
    });
  });

  it('the estimate counts what the send sends; busy only where nothing else holds a contact back', async () => {
    const audience: AudienceConfig = { type: 'all', skipRecentDays: 3 };
    const estimate = await estimateAudience(
      fakeDb(tables(), { rpc: busyRpc() }) as never,
      'acct',
      audience
    );
    // c2 is counted as opted out and c3 is the cap's: only c1 is busy.
    expect(estimate).toEqual({
      recipients: 2,
      optedOut: 2,
      busy: 1,
      approximate: false,
    });
    const sent = await build(tables(), audience, { rpc: busyRpc() });
    expect(sent).toEqual(['c0', 'c5']);
    expect(sent).toHaveLength(estimate!.recipients);
  });

  it.each([
    ['an error', () => busyRpc(null, 'permission denied')],
    ['an answer that is not a list', () => busyRpc({ not: 'a list' })],
  ])('a check that fails (%s) builds nothing', async (_, rpc) => {
    const t = tables();
    const before = t.broadcast_recipients.length;
    await expect(build(t, { type: 'all' }, { rpc: rpc() })).rejects.toThrow(
      'Could not check active chats and open applications'
    );
    expect(t.broadcasts).toEqual([]);
    expect(t.broadcast_recipients).toHaveLength(before);
    await expect(
      estimateAudience(fakeDb(tables(), { rpc: rpc() }) as never, 'acct', {
        type: 'all',
      })
    ).rejects.toThrow('Could not check active chats and open applications');
  });

  it('the row carries the period, as a column and in the filter', async () => {
    const t = tables();
    await build(t, { type: 'all' }, { rpc: busyRpc() });
    expect(t.broadcasts[0]).toMatchObject({
      skip_active_days: 90,
      audience_filter: { skipActiveDays: 90 },
      total_recipients: 2,
    });
  });

  it.each(['PGRST204', '42703'])(
    'before migration 301 (%s) the retried row still carries the period',
    async (code) => {
      const t = tables();
      const refuseInsert = (_: string, rows: Row[]) =>
        'skip_recent_days' in rows[0] ? { code, message: 'no column' } : null;
      await build(
        t,
        { type: 'all', skipRecentDays: 3 },
        { rpc: busyRpc(), refuseInsert }
      );
      expect(t.broadcasts).toHaveLength(1);
      expect(t.broadcasts[0]).not.toHaveProperty('skip_recent_days');
      expect(t.broadcasts[0]).toMatchObject({ skip_active_days: 90 });
    }
  );

  it('a CSV audience leaves out a busy existing contact and sends a new number', async () => {
    const t = tables();
    t.contacts.push({
      id: 'c9',
      phone: '+971 50 111 1111',
      phone_normalized: '971501111111',
      opted_out_at: null,
    });
    const audience: AudienceConfig = {
      type: 'csv',
      csvContacts: [
        { phone: '+971501111111', name: 'Busy' },
        { phone: '+971502222222', name: 'New' },
      ],
    };
    const estimate = await estimateAudience(
      fakeDb(t, { rpc: busyRpc(['c9']) }) as never,
      'acct',
      audience
    );
    expect(estimate).toMatchObject({ recipients: 1, optedOut: 0, busy: 1 });
    const sent = await build(t, audience, { rpc: busyRpc(['c9']) });
    expect(sent).toHaveLength(1);
    expect(sent).not.toContain('c9');
    expect(t.contacts.find((c) => c.id === sent[0])).toMatchObject({
      phone: '+971502222222',
    });
  });
});
