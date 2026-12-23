import { readFileSync } from 'node:fs';
// What a delivery pass does between the first send and the last:
// opt-outs and quiet hours that begin meanwhile, and sends whose outcome
// nobody knows.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeDb, type Row } from './broadcast.fake';

const sendTemplate = vi.fn();
// The secrets come through the service role (migration 285).
vi.mock('@/lib/whatsapp/channel-secrets', () => ({
  withChannelSecrets: async (rows: Array<{ id: string }>) =>
    rows.map((r) => ({ access_token: 'tok', app_secret: null, ...r })),
}));
vi.mock('./provider', async (orig) => ({
  ...(await orig<typeof import('./provider')>()),
  sendTemplate: (...args: unknown[]) => sendTemplate(...args),
}));
vi.mock('./encryption', () => ({ decrypt: (v: string) => v }));
// The service role's functions: the daily-limit ones answer 0 unless a
// test answers by name.
const adminRpc = vi.fn();
const adminRpcDefault = async () => ({ data: 0, error: null });
/** The chats the service role reads: none unless a test has some. */
let chats: Record<string, Row[]> = {};
/** A table of theirs that cannot be read. */
let unreadable: string | null = null;
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    rpc: (...args: unknown[]) => adminRpc(...args),
    from: (table: string) =>
      fakeDb(chats, {
        fail: (q) => (q.table === unreadable ? 'timeout' : null),
      }).from(table),
  }),
}));

import {
  deliverBroadcast,
  finalizeBroadcastStatus,
  OPTED_OUT_REASON,
  type BroadcastPlan,
} from './broadcast-core';
import { runBroadcastPass } from './broadcast-pass';
import { markBroadcastSending, planBroadcastResume } from './broadcast-resume';
import { MetaError } from './meta-api';
import { OpenWAError } from './openwa-api';
import { WhapiError } from './whapi-api';
import type { NumberLoad } from './spread';
import { CAMPAIGN_SHARE_USED_MESSAGE } from '@/lib/team-activity/auto-guard';
import { activeSkipReason } from '@/lib/broadcasts/active-skip';
import {
  SEND_UNCONFIRMED_REASON,
  SENT_NOT_RECORDED_REASON,
} from '@/lib/broadcasts/unconfirmed-send';

const QUIET = { start: '21:00', end: '08:00', tz: 'Asia/Dubai' };
const NOON = new Date('2026-11-23T08:00:00Z'); // 12:00 Dubai
const NIGHT = new Date('2026-11-23T17:00:00Z'); // 21:00 Dubai

function world(n: number, broadcast: Row = {}) {
  const pad = (i: number) => String(i).padStart(5, '0');
  const recipients: Row[] = Array.from({ length: n }, (_, i) => ({
    id: `r${pad(i)}`,
    broadcast_id: 'bc-1',
    contact_id: `c${pad(i)}`,
    status: 'pending',
    error_message: null,
    created_at: '2026-11-23T00:00:00Z',
    template_params: [],
    contact: { phone: `9715010${pad(i)}`, opted_out_at: null },
  }));
  const contacts: Row[] = recipients.map((r) => ({
    id: r.contact_id,
    account_id: 'acct-1',
    opted_out_at: null,
  }));
  const broadcasts: Row[] = [
    {
      id: 'bc-1',
      account_id: 'acct-1',
      status: 'sending',
      template_name: 'promo',
      template_language: 'en_US',
      quiet_hours: null,
      delivery_locked_at: null,
      ...broadcast,
    },
  ];
  const whatsapp_config: Row[] = [
    {
      id: 'cfg-1',
      account_id: 'acct-1',
      provider: 'meta',
      phone_number_id: 'pn-1',
      access_token: 'tok',
      is_primary: true,
      status: 'connected',
    },
  ];
  const message_templates: Row[] = [
    {
      id: 't-1',
      account_id: 'acct-1',
      user_id: 'u-1',
      name: 'promo',
      language: 'en_US',
      category: 'Marketing',
      body_text: 'Hi',
      status: 'APPROVED',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    },
  ];
  return {
    contacts,
    broadcast_recipients: recipients,
    broadcasts,
    whatsapp_config,
    message_templates,
  };
}

function planFor(
  w: ReturnType<typeof world>,
  extra: Partial<BroadcastPlan> = {}
): BroadcastPlan {
  return {
    broadcastId: 'bc-1',
    templateName: 'promo',
    templateLanguage: 'en_US',
    channelId: 'pn-1',
    channel: {
      id: 'cfg-1',
      accountId: 'acct-1',
      provider: 'meta',
    } as BroadcastPlan['channel'],
    templateRow: { name: 'promo' } as BroadcastPlan['templateRow'],
    planned: w.broadcast_recipients.map((r) => ({
      recipientRowId: r.id as string,
      contactId: r.contact_id as string,
      phone: (r.contact as Row).phone as string,
      params: [],
    })),
    rejected: 0,
    skippedOptedOut: 0,
    ...extra,
  };
}

const statuses = (w: ReturnType<typeof world>) =>
  w.broadcast_recipients.map((r) => r.status);
const resume = (
  db: ReturnType<typeof fakeDb>,
  scope: 'pending' | 'failed' = 'pending'
) => planBroadcastResume(db, 'acct-1', 'bc-1', scope);

beforeEach(() => {
  vi.useFakeTimers({ now: NOON, shouldAdvanceTime: true });
  sendTemplate.mockReset();
  adminRpc.mockReset();
  adminRpc.mockImplementation(adminRpcDefault);
  chats = {};
  unreadable = null;
  sendTemplate.mockImplementation(async () => ({ messageId: 'wamid.1' }));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('opt-out during a pass', () => {
  it('skips a customer who opted out after the plan was built', async () => {
    const w = world(3);
    sendTemplate.mockImplementationOnce(async () => {
      w.contacts[1].opted_out_at = '2026-11-23T08:00:01Z';
      return { messageId: 'wamid.1' };
    });
    await deliverBroadcast(fakeDb(w), planFor(w));

    expect(sendTemplate).toHaveBeenCalledTimes(2);
    expect(statuses(w)).toEqual(['sent', 'failed', 'sent']);
    expect(w.broadcast_recipients[1].error_message).toBe(OPTED_OUT_REASON);
  });

  it('stops with the rest pending when the opt-out cannot be read', async () => {
    const w = world(3);
    let reads = 0;
    const db = fakeDb(w, {
      fail: ({ table }) =>
        table === 'contacts' && ++reads === 2 ? 'timeout' : null,
    });
    await deliverBroadcast(db, planFor(w));

    expect(sendTemplate).toHaveBeenCalledTimes(1);
    expect(statuses(w)).toEqual(['sent', 'pending', 'pending']);
    expect(w.broadcasts[0].status).toBe('sending');
  });
});

describe('do-not-contact', () => {
  const DNC = 'Customer is marked do-not-contact';

  it('skips a customer marked after the plan was built', async () => {
    const w = world(2);
    w.contacts[1].do_not_contact_at = '2026-11-23T08:00:01Z';
    await deliverBroadcast(fakeDb(w), planFor(w));

    expect(sendTemplate).toHaveBeenCalledTimes(1);
    expect(w.broadcast_recipients[1]).toMatchObject({
      status: 'failed',
      error_message: DNC,
    });
  });

  it('leaves them out of a resume', async () => {
    const w = world(3);
    (w.broadcast_recipients[0].contact as Row).opted_out_at = '2026';
    (w.broadcast_recipients[1].contact as Row).do_not_contact_at = '2026';
    const { plan, remaining, optedOut } = await resume(fakeDb(w));

    expect(plan.planned.map((r) => r.recipientRowId)).toEqual(['r00002']);
    expect([optedOut, plan.skippedOptedOut, remaining]).toEqual([2, 2, 0]);
    expect(w.broadcast_recipients.map((r) => r.error_message)).toEqual([
      OPTED_OUT_REASON,
      DNC,
      null,
    ]);
  });
});

describe('frequency cap at delivery', () => {
  /** A row of another campaign for the second customer. */
  const other = (w: ReturnType<typeof world>, row: Row) =>
    w.broadcast_recipients.push({
      id: 'other',
      broadcast_id: 'bc-2',
      contact_id: 'c00001',
      ...row,
    });
  const capped = async (row: Row, skipRecentDays: number | null = 7) => {
    const w = world(2, { skip_recent_days: skipRecentDays });
    const { plan } = await resume(fakeDb(w));
    other(w, row);
    await deliverBroadcast(fakeDb(w), plan);
    return w.broadcast_recipients.slice(0, 2);
  };

  it('skips a customer another campaign messaged after this one was built', async () => {
    const rows = await capped({
      status: 'delivered',
      sent_at: '2026-11-17T08:00:00.000Z',
    });
    expect(sendTemplate).toHaveBeenCalledTimes(1);
    expect(rows.map((r) => r.status)).toEqual(['sent', 'failed']);
    expect(rows[1].error_message).toBe(
      'Skipped: messaged by another campaign in the last 7 days'
    );
  });

  it.each([
    ['before the window', 'sent', '2026-11-16T07:59:59.000Z', 7],
    ['failed', 'failed', '2026-11-22T08:00:00.000Z', 7],
    ['pending', 'pending', null, 7],
    ['a campaign without a cap', 'sent', '2026-11-22T08:00:00.000Z', null],
  ])('sends: %s', async (_name, status, sent_at, days) => {
    const rows = await capped({ status, sent_at }, days);
    expect(rows.map((r) => r.status)).toEqual(['sent', 'sent']);
  });

  it('does not count what this campaign sent itself', async () => {
    const rows = await capped({
      broadcast_id: 'bc-1',
      status: 'sent',
      sent_at: '2026-11-22T08:00:00.000Z',
    });
    expect(rows.map((r) => r.status)).toEqual(['sent', 'sent']);
  });

  it('stops with the rest pending when it cannot be read', async () => {
    const w = world(2);
    let reads = 0;
    const db = fakeDb(w, {
      fail: ({ table, patch }) =>
        table === 'broadcast_recipients' && !patch && ++reads === 1
          ? 'timeout'
          : null,
    });
    await deliverBroadcast(db, planFor(w, { skipRecentDays: 7 }));

    expect(sendTemplate).not.toHaveBeenCalled();
    expect(statuses(w)).toEqual(['pending', 'pending']);
    expect(w.broadcasts[0].status).toBe('sending');
  });
});

describe('active chat or open application at delivery (migration 408)', () => {
  /** `broadcast_contact_busy` answers `answer` for the second customer. */
  const busyFor = (answer: { data: unknown; error: unknown }) =>
    adminRpc.mockImplementation(async (name: string, args: Row) =>
      name === 'broadcast_contact_busy'
        ? args.p_contact === 'c00001'
          ? answer
          : { data: null, error: null }
        : { data: 0, error: null }
    );
  const busyCalls = () =>
    adminRpc.mock.calls.filter(([name]) => name === 'broadcast_contact_busy');

  it.each([
    ['active_chat', 'Skipped: the customer has an active chat'],
    ['open_case', 'Skipped: the customer has an open application'],
  ])('skips a customer who is busy: %s', async (answer, reason) => {
    busyFor({ data: answer, error: null });
    const w = world(3);
    await deliverBroadcast(fakeDb(w), planFor(w, { skipActiveDays: 90 }));

    expect(sendTemplate).toHaveBeenCalledTimes(2);
    expect(statuses(w)).toEqual(['sent', 'failed', 'sent']);
    expect(w.broadcast_recipients[1].error_message).toBe(reason);
    expect(reason).toBe(activeSkipReason(answer));
  });

  it("asks about each recipient with the plan's account and period", async () => {
    busyFor({ data: null, error: null });
    const w = world(2);
    await deliverBroadcast(fakeDb(w), planFor(w, { skipActiveDays: 60 }));

    expect(busyCalls().map(([, args]) => args)).toEqual([
      { p_account: 'acct-1', p_contact: 'c00000', p_days: 60 },
      { p_account: 'acct-1', p_contact: 'c00001', p_days: 60 },
    ]);
    expect(statuses(w)).toEqual(['sent', 'sent']);
  });

  it.each([
    ['an error', { data: null, error: { message: 'timeout' } }],
    ['a number', { data: 0, error: null }],
    ['an empty word', { data: '', error: null }],
  ])(
    'stops with that recipient and the rest pending on %s',
    async (_name, answer) => {
      busyFor(answer);
      const w = world(3);
      await deliverBroadcast(fakeDb(w), planFor(w, { skipActiveDays: 90 }));

      expect(sendTemplate).toHaveBeenCalledTimes(1);
      expect(statuses(w)).toEqual(['sent', 'pending', 'pending']);
      expect(w.broadcasts[0].status).toBe('sending');
    }
  );

  it('is not asked for a campaign built without the rule', async () => {
    busyFor({ data: 'active_chat', error: null });
    const w = world(2);
    await deliverBroadcast(fakeDb(w), planFor(w));

    expect(busyCalls()).toEqual([]);
    expect(statuses(w)).toEqual(['sent', 'sent']);
  });

  it('carries the period from the campaign row through a resume', async () => {
    busyFor({ data: 'active_chat', error: null });
    const w = world(2, { skip_active_days: 30 });
    const { plan } = await resume(fakeDb(w));
    await deliverBroadcast(fakeDb(w), plan);

    expect(busyCalls()[0][1]).toMatchObject({ p_days: 30 });
    expect(statuses(w)).toEqual(['sent', 'failed']);
  });
});

describe('quiet hours', () => {
  it('stops a pass they begin in, resumable', async () => {
    const w = world(3);
    sendTemplate.mockImplementationOnce(async () => {
      vi.setSystemTime(NIGHT);
      return { messageId: 'wamid.1' };
    });
    await deliverBroadcast(fakeDb(w), planFor(w, { quietHours: QUIET }));

    expect(sendTemplate).toHaveBeenCalledTimes(1);
    expect(statuses(w)).toEqual(['sent', 'pending', 'pending']);
    expect(w.broadcasts[0].status).toBe('sending');
    expect(w.broadcast_recipients[1].error_message).toContain('quiet hours');
  });

  it('refuses a Resume inside them, and carries them into the plan', async () => {
    const w = world(2, { quiet_hours: QUIET });
    const { plan } = await resume(fakeDb(w));
    expect(plan.quietHours).toEqual(QUIET);

    vi.setSystemTime(NIGHT);
    await expect(resume(fakeDb(w))).rejects.toMatchObject({
      code: 'quiet_hours',
      status: 400,
    });
  });
});

describe('sends whose outcome nobody knows', () => {
  it('fails an unanswered send, tries no other variant, and never retries it', async () => {
    const w = world(3);
    // The one error a second variant of the number is worth trying on.
    sendTemplate
      .mockRejectedValueOnce(new MetaError('not in allowed list', 504, 131030))
      .mockRejectedValueOnce(new MetaError('no such number', 400, 131026));
    const db = fakeDb(w);
    await deliverBroadcast(db, planFor(w));

    expect(sendTemplate).toHaveBeenCalledTimes(3);
    expect(statuses(w)).toEqual(['failed', 'failed', 'sent']);
    expect(w.broadcast_recipients[0].error_message).toBe(
      SEND_UNCONFIRMED_REASON
    );
    // Retry failed takes the refusal, not the unconfirmed send.
    const { plan } = await resume(db, 'failed');
    expect(plan.planned.map((r) => r.recipientRowId)).toEqual(['r00001']);
  });

  it('marks the row before the gateway is asked, and clears it after', async () => {
    const w = world(1);
    let duringSend: unknown;
    sendTemplate.mockImplementationOnce(async () => {
      duringSend = { ...w.broadcast_recipients[0] };
      return { messageId: 'wamid.1' };
    });
    await deliverBroadcast(fakeDb(w), planFor(w));

    expect(duringSend).toMatchObject({
      status: 'pending',
      error_message: SEND_UNCONFIRMED_REASON,
    });
    expect(w.broadcast_recipients[0]).toMatchObject({
      status: 'sent',
      error_message: null,
    });
  });

  it('never resends a row a restart caught mid-send', async () => {
    const w = world(2);
    w.broadcast_recipients[0].error_message = SEND_UNCONFIRMED_REASON;
    const { plan } = await resume(fakeDb(w));

    expect(plan.planned.map((r) => r.recipientRowId)).toEqual(['r00001']);
    expect(statuses(w)).toEqual(['failed', 'pending']);
  });

  it('refuses to plan when those rows cannot be settled', async () => {
    const w = world(2);
    const db = fakeDb(w, {
      fail: ({ table, patch }) =>
        table === 'broadcast_recipients' && patch ? 'timeout' : null,
    });
    await expect(resume(db)).rejects.toMatchObject({ code: 'internal' });
  });

  it('does not send when the mark cannot be written', async () => {
    const w = world(2);
    const db = fakeDb(w, {
      fail: ({ table, patch }) =>
        table === 'broadcast_recipients' && patch ? 'timeout' : null,
    });
    await deliverBroadcast(db, planFor(w));

    expect(sendTemplate).not.toHaveBeenCalled();
    expect(statuses(w)).toEqual(['pending', 'pending']);
  });

  it('skips a row another pass sent, or is sending', async () => {
    const w = world(3);
    const plan = planFor(w);
    w.broadcast_recipients[0].status = 'sent';
    w.broadcast_recipients[1].error_message = SEND_UNCONFIRMED_REASON;
    await deliverBroadcast(fakeDb(w), plan);

    expect(sendTemplate).toHaveBeenCalledTimes(1);
    expect(statuses(w)).toEqual(['sent', 'pending', 'sent']);
  });

  it('stamps sent on the third try', async () => {
    const w = world(1);
    let tries = 0;
    const db = fakeDb(w, {
      fail: ({ table, patch }) =>
        table === 'broadcast_recipients' &&
        patch?.status === 'sent' &&
        ++tries < 3
          ? 'timeout'
          : null,
    });
    await deliverBroadcast(db, planFor(w));

    expect(tries).toBe(3);
    expect(w.broadcast_recipients[0]).toMatchObject({
      status: 'sent',
      whatsapp_message_id: 'wamid.1',
    });
  });

  it('stops, and never resends, when a send cannot be recorded', async () => {
    const w = world(2);
    const db = fakeDb(w, {
      fail: ({ table, patch }) =>
        table === 'broadcast_recipients' && patch?.status === 'sent'
          ? 'timeout'
          : null,
    });
    await deliverBroadcast(db, planFor(w));

    expect(sendTemplate).toHaveBeenCalledTimes(1);
    expect(w.broadcast_recipients[0]).toMatchObject({
      status: 'failed',
      error_message: SENT_NOT_RECORDED_REASON,
    });
    // Kept, so that its receipt can correct the row (migration 291).
    expect(w.broadcast_recipients[0].whatsapp_message_id).toBe('wamid.1');
    expect(w.broadcast_recipients[1].status).toBe('pending');
    await expect(resume(db, 'failed')).rejects.toMatchObject({
      code: 'nothing_to_resume',
    });
  });
});

describe('finalizing on unreadable counts', () => {
  it.each([1, 2, 3])(
    'leaves the status alone when count %i fails',
    async (n) => {
      const w = world(2);
      for (const r of w.broadcast_recipients) r.status = 'sent';
      let reads = 0;
      const db = fakeDb(w, {
        fail: ({ table }) =>
          table === 'broadcast_recipients' && ++reads === n ? 'timeout' : null,
      });
      await finalizeBroadcastStatus(db, 'bc-1');
      expect(w.broadcasts[0].status).toBe('sending');

      await finalizeBroadcastStatus(db, 'bc-1');
      expect(w.broadcasts[0].status).toBe('sent');
    }
  );

  it('leaves the status alone when a count is missing', async () => {
    const w = world(2);
    const real = fakeDb(w);
    const db = {
      from: (table: string) =>
        table === 'broadcasts'
          ? real.from(table)
          : {
              select() {
                return this;
              },
              eq() {
                return this;
              },
              then: (ok: (r: unknown) => unknown) =>
                ok({ count: null, error: null }),
            },
    } as unknown as ReturnType<typeof fakeDb>;
    await finalizeBroadcastStatus(db, 'bc-1');
    expect(w.broadcasts[0].status).toBe('sending');
  });
});

describe('more than 1,000 recipients', () => {
  it('reports what one load cannot see as remaining', async () => {
    const w = world(2300);
    const { plan, remaining } = await resume(fakeDb(w));
    expect(plan.planned).toHaveLength(1000);
    expect(remaining).toBe(1300);
  });

  it('reads on past a first page that all opted out', async () => {
    const w = world(2300);
    for (const r of w.broadcast_recipients.slice(0, 1000)) {
      (r.contact as Row).opted_out_at = '2026-11-22T00:00:00Z';
    }
    (w.broadcast_recipients[1000].contact as Row).phone = null;
    const { plan, remaining, optedOut, unsendable } = await resume(fakeDb(w));

    expect(plan.planned).toHaveLength(1000);
    expect(plan.planned[0].recipientRowId).toBe('r01001');
    expect(new Set(plan.planned.map((r) => r.recipientRowId)).size).toBe(1000);
    expect([optedOut, unsendable, remaining]).toEqual([1000, 1, 299]);
    expect(statuses(w).filter((s) => s === 'failed')).toHaveLength(1001);
  });

  it('refuses to plan on an unreadable count', async () => {
    const w = world(2);
    let asked = 0;
    const db = fakeDb(w, {
      // 1 is the sweep of unconfirmed sends.
      fail: ({ table }) =>
        table === 'broadcast_recipients' && ++asked === 2 ? 'timeout' : null,
    });
    await expect(resume(db)).rejects.toMatchObject({ code: 'internal' });
  });
});

describe('keeping the delivery lock', () => {
  const TOKEN = '2026-11-23T07:59:59.000Z';
  const OTHER = '2026-11-23T08:00:00.500Z';

  /** Runs a pass holding TOKEN; the sends made when the lock was written. */
  async function pass(
    w: ReturnType<typeof world>,
    fail?: (patch: Row | null) => string | null
  ) {
    const lockWrites: [sends: number, value: unknown][] = [];
    const db = fakeDb(w, {
      fail: ({ patch }) => fail?.(patch) ?? null,
      onUpdate: (table, patch) => {
        if (table === 'broadcasts' && 'delivery_locked_at' in patch) {
          lockWrites.push([
            sendTemplate.mock.calls.length,
            patch.delivery_locked_at,
          ]);
        }
      },
    });
    await runBroadcastPass(db, planFor(w), TOKEN);
    return lockWrites;
  }
  const held = (n: number) => world(n, { delivery_locked_at: TOKEN });

  it('refreshes it every 20 sends, and releases what it last wrote', async () => {
    const w = held(45);
    const writes = await pass(w);

    expect(writes.map(([sends]) => sends)).toEqual([20, 40, 45]);
    expect(writes.map(([, value]) => value)).toEqual([
      expect.any(String),
      expect.any(String),
      null,
    ]);
    expect(w.broadcasts[0]).toMatchObject({
      status: 'sent',
      delivery_locked_at: null,
    });
  });

  it('refreshes it after 5 minutes, however few were sent', async () => {
    const w = held(3);
    sendTemplate.mockImplementationOnce(async () => {
      vi.setSystemTime(new Date(Date.now() + 5 * 60 * 1000));
      return { messageId: 'wamid.1' };
    });
    const writes = await pass(w);
    expect(writes.map(([sends]) => sends)).toEqual([1, 3]);
  });

  it('stops at a lock another pass took, and leaves it the campaign', async () => {
    const w = held(22);
    sendTemplate.mockImplementation(async () => {
      if (sendTemplate.mock.calls.length === 20) {
        w.broadcasts[0].delivery_locked_at = OTHER;
        // The other pass has sent the rest: finalizing would settle it.
        for (const r of w.broadcast_recipients.slice(20)) r.status = 'sent';
      }
      return { messageId: 'wamid.1' };
    });
    expect(await pass(w)).toEqual([]);

    expect(sendTemplate).toHaveBeenCalledTimes(20);
    expect(w.broadcasts[0]).toMatchObject({
      status: 'sending',
      delivery_locked_at: OTHER,
    });
  });

  it('stops when a refresh cannot be confirmed', async () => {
    const w = held(22);
    await pass(w, (patch) => (patch?.delivery_locked_at ? 'timeout' : null));

    expect(sendTemplate).toHaveBeenCalledTimes(20);
    expect(statuses(w).slice(20)).toEqual(['pending', 'pending']);
    expect(w.broadcasts[0].status).toBe('sending');
  });

  it('never releases a lock another pass holds', async () => {
    const w = held(1);
    sendTemplate.mockImplementationOnce(async () => {
      w.broadcasts[0].delivery_locked_at = OTHER;
      return { messageId: 'wamid.1' };
    });
    await pass(w);
    expect(w.broadcasts[0].delivery_locked_at).toBe(OTHER);
  });
});

describe('planning while the database does not answer', () => {
  it.each(['broadcasts', 'whatsapp_config'])(
    'says internal when %s cannot be read',
    async (broken) => {
      const db = fakeDb(world(1), {
        fail: ({ table }) => (table === broken ? 'timeout' : null),
      });
      await expect(resume(db)).rejects.toMatchObject({ code: 'internal' });
    }
  );
});

describe('Stop (migration 301)', () => {
  beforeEach(() => {
    sendTemplate.mockReset();
  });

  it('holds for a pass already running: the rest stay pending', async () => {
    const w = world(3);
    sendTemplate.mockImplementation(async () => {
      w.broadcasts[0].status = 'stopped';
      return { messageId: 'wamid.1' };
    });
    await deliverBroadcast(fakeDb(w), planFor(w));
    expect(sendTemplate).toHaveBeenCalledTimes(1);
    expect(w.broadcast_recipients.map((r) => r.status)).toEqual([
      'sent',
      'pending',
      'pending',
    ]);
    expect(w.broadcast_recipients[1].error_message).toBeNull();
    expect(w.broadcasts[0].status).toBe('stopped');
  });

  it.each([
    ['finished meanwhile', 'sent', null],
    ['not readable', 'sending', 'timeout'],
  ])(
    'ends the pass when nothing could be marked and it is %s',
    async (_, status, failRead) => {
      const w = world(4);
      let marking = false;
      const db = fakeDb(w, {
        fail: ({ table }) => {
          if (table !== 'broadcasts' || !marking) return null;
          return failRead;
        },
      });
      const marked: string[] = [];
      const from = db.from.bind(db);
      // Every mark matches nothing: the trigger of 301, or another pass.
      db.from = ((table: string) => {
        const q = from(table) as unknown as Record<
          string,
          (...a: unknown[]) => unknown
        >;
        if (table !== 'broadcast_recipients') return q;
        const update = q.update.bind(q);
        q.update = (patch: unknown) => {
          const text = (patch as Row).error_message;
          if (typeof text === 'string' && text.startsWith('May have been')) {
            marking = true;
            marked.push(text);
            w.broadcasts[0].status = status;
            return (update({ ...(patch as Row) }) as typeof q).eq('id', 'none');
          }
          return update(patch);
        };
        return q;
      }) as unknown as typeof db.from;
      await deliverBroadcast(db, planFor(w));
      expect(sendTemplate).not.toHaveBeenCalled();
      expect(marked).toHaveLength(1);
    }
  );

  it('is undone by its own Resume only', async () => {
    const w = world(2, { status: 'stopped' });
    const db = fakeDb(w);
    const refused = { code: 'campaign_stopped', status: 400 };
    await expect(
      planBroadcastResume(db, 'acct-1', 'bc-1', 'pending')
    ).rejects.toMatchObject(refused);
    // Stopped after the plan was made.
    await expect(markBroadcastSending(db, 'bc-1')).rejects.toMatchObject(
      refused
    );
    expect(w.broadcasts[0].status).toBe('stopped');

    const opts = { resumeStopped: true };
    const { plan } = await planBroadcastResume(
      db,
      'acct-1',
      'bc-1',
      'pending',
      opts
    );
    expect(plan.planned).toHaveLength(2);
    await markBroadcastSending(db, 'bc-1', opts);
    expect(w.broadcasts[0].status).toBe('sending');
  });

  it('the SQL guard names the write-ahead mark', () => {
    const sql = readFileSync(
      'supabase/migrations/301_campaign_stop.sql',
      'utf8'
    );
    expect(sql).toContain(`NEW.error_message = '${SEND_UNCONFIRMED_REASON}'`);
  });
});

describe('a gateway that is down', () => {
  const caused = <E extends Error>(err: E, cause: unknown): E =>
    Object.assign(err, { cause });
  const refused = Object.assign(new Error('connect ECONNREFUSED'), {
    code: 'ECONNREFUSED',
    syscall: 'connect',
  });
  const timedOut = Object.assign(new Error('timed out'), {
    name: 'TimeoutError',
  });

  it.each<[string, Error]>([
    [
      'OpenWA 409 not connected',
      new OpenWAError(
        'Session is not connected. The WhatsApp client is not ready.',
        409
      ),
    ],
    [
      'OpenWA 400 not started',
      new OpenWAError(
        "Session 'x' is not active. Start the session first.",
        400
      ),
    ],
    [
      'OpenWA page reload',
      new OpenWAError('WhatsApp Web is reloading', 409, {
        code: 'ENGINE_PAGE_RELOADING',
      }),
    ],
    [
      'OpenWA refused connection',
      caused(new OpenWAError('fetch failed', 503), refused),
    ],
    [
      'Whapi refused connection',
      caused(new WhapiError('fetch failed', 503), refused),
    ],
    ['Meta refused connection', caused(new TypeError('fetch failed'), refused)],
    ['Meta number not registered', new MetaError('x', 400, 133010)],
    ['Meta account locked', new MetaError('x', 403, 131031)],
  ])('%s: pauses, everyone stays pending', async (_name, err) => {
    const w = world(3);
    sendTemplate.mockRejectedValue(err);
    await deliverBroadcast(fakeDb(w), planFor(w));
    expect(sendTemplate).toHaveBeenCalledTimes(1);
    expect(statuses(w)).toEqual(['pending', 'pending', 'pending']);
    expect(w.broadcasts[0].status).toBe('sending');
    // The reason shows, and is not the "may have been sent" mark.
    expect(w.broadcast_recipients[0].error_message).toBeTruthy();
    expect(w.broadcast_recipients[0].error_message).not.toBe(
      SEND_UNCONFIRMED_REASON
    );
    // Back up: the same people get it, once.
    sendTemplate.mockReset();
    sendTemplate.mockImplementation(async () => ({ messageId: 'wamid.2' }));
    const { plan } = await resume(fakeDb(w));
    expect(plan.planned).toHaveLength(3);
  });

  it.each<[string, Error]>([
    ['Whapi 503', new WhapiError('Service unavailable', 503)],
    ['OpenWA 503', new OpenWAError('Transport died', 503)],
  ])('%s: pauses, the one it was at is never resent', async (_name, err) => {
    const w = world(3);
    sendTemplate.mockRejectedValue(err);
    await deliverBroadcast(fakeDb(w), planFor(w));
    expect(sendTemplate).toHaveBeenCalledTimes(1);
    expect(statuses(w)).toEqual(['failed', 'pending', 'pending']);
    expect(w.broadcast_recipients[0].error_message).toBe(
      SEND_UNCONFIRMED_REASON
    );
    expect(w.broadcast_recipients[1].error_message).toBeTruthy();
    const { plan } = await resume(fakeDb(w));
    expect(plan.planned.map((p) => p.recipientRowId)).toEqual([
      'r00001',
      'r00002',
    ]);
  });

  it.each<[string, Error, boolean]>([
    ['a bad number', new OpenWAError('Invalid chatId', 400), false],
    ['Whapi bad number', new WhapiError('bad to', 400), false],
    ['Meta bad number', new MetaError('x', 400, 131026), false],
    [
      'a timeout after sending',
      caused(new OpenWAError('timeout', 503), timedOut),
      true,
    ],
    [
      'an OpenWA send cut short',
      new OpenWAError(
        'WhatsApp Web reloaded its page while the message was being sent, and it may or may not have been sent. Check the chat before sending it again.',
        409
      ),
      true,
    ],
  ])('%s: fails one recipient and goes on', async (_name, err, unconfirmed) => {
    const w = world(2);
    sendTemplate.mockRejectedValueOnce(err);
    await deliverBroadcast(fakeDb(w), planFor(w));
    expect(statuses(w)).toEqual(['failed', 'sent']);
    expect(
      w.broadcast_recipients[0].error_message === SEND_UNCONFIRMED_REASON
    ).toBe(unconfirmed);
  });
});

describe('a campaign that all the phones share (466)', () => {
  const phone = (id: string, provider = 'openwa') =>
    ({
      id,
      accountId: 'acct-1',
      provider,
      status: 'connected',
    }) as BroadcastPlan['channel'];
  const PHONES = [phone('f1'), phone('f2'), phone('f3')];
  const sharedPlan = (
    w: ReturnType<typeof world>,
    loads: Record<string, Partial<NumberLoad>> = {},
    phones = PHONES
  ) =>
    planFor(w, {
      channel: phones[0],
      shared: {
        phones,
        loads: new Map(
          phones.map(({ id }) => [
            id,
            {
              today: 0,
              limit: 50,
              campaignLimit: 25,
              recent: 0,
              lastAt: null,
              groups: 0,
              lastGroupAt: null,
              linkedAt: null,
              ...loads[id],
            },
          ])
        ),
      },
    });
  const senders = () => sendTemplate.mock.calls.map(([a]) => a.channel.id);
  /** The numbers whose daily limit was asked about. */
  const asked = () =>
    adminRpc.mock.calls
      .filter(([name]) => name === 'team_activity_auto_check')
      .map(([, args]) => args.p_channel_id);
  /** `failing` answers each send of phone `id` with `err`. */
  const failing = (ids: string[], err: Error) =>
    sendTemplate.mockImplementation(async ({ channel }) => {
      if (ids.includes(channel.id)) throw err;
      return { messageId: 'wamid.1' };
    });
  /** Numbers `ids` are at their daily limit. The chats `goOn` are no start. */
  const atLimit = (ids: string[], goOn: string[] = []) =>
    adminRpc.mockImplementation(async (name, args) => ({
      data:
        name === 'team_activity_auto_check'
          ? {
              blocked:
                ids.includes(args.p_channel_id) &&
                !goOn.includes(args.p_conversation),
              detail: { limit: 50 },
            }
          : 0,
      error: null,
    }));
  const LOGGED_OUT = new OpenWAError(
    'Session is not connected. The WhatsApp client is not ready.',
    409
  );

  it('goes out from them in turn', async () => {
    const w = world(6);
    await deliverBroadcast(fakeDb(w), sharedPlan(w));
    expect(senders()).toEqual(['f1', 'f2', 'f3', 'f1', 'f2', 'f3']);
    expect(asked()).toEqual(senders());
    expect(new Set(statuses(w))).toEqual(new Set(['sent']));
  });

  it('one is logged out half way: the others send its part too', async () => {
    const w = world(5);
    failing(['f2'], LOGGED_OUT);
    await deliverBroadcast(fakeDb(w), sharedPlan(w));

    // Asked once, and the customer it was at comes again at the end.
    expect(senders()).toEqual(['f1', 'f2', 'f3', 'f1', 'f3', 'f1']);
    const to = sendTemplate.mock.calls.map(([a]) => a.to);
    expect(to[5]).toBe(to[1]);
    expect(statuses(w)).toEqual(['sent', 'sent', 'sent', 'sent', 'sent']);
    expect(w.broadcast_recipients[1].error_message).toBeNull();
    expect(w.broadcasts[0].status).toBe('sent');
  });

  it('a gateway is unavailable: one customer pays for all its numbers', async () => {
    const w = world(5);
    failing(['f2', 'f3'], new OpenWAError('Transport died', 503));
    await deliverBroadcast(
      fakeDb(w),
      sharedPlan(w, {}, [phone('f1', 'whapi'), phone('f2'), phone('f3')])
    );

    // Nobody gets it twice, and f3 is not asked to fail as well.
    expect(senders()).toEqual(['f1', 'f2', 'f1', 'f1', 'f1']);
    expect(statuses(w)).toEqual(['sent', 'failed', 'sent', 'sent', 'sent']);
    expect(w.broadcast_recipients[1].error_message).toBe(
      SEND_UNCONFIRMED_REASON
    );
  });

  it('none is left: everybody it did not reach stays pending', async () => {
    const w = world(5);
    failing(['f1', 'f2', 'f3'], LOGGED_OUT);
    await deliverBroadcast(fakeDb(w), sharedPlan(w));

    expect(senders()).toEqual(['f1', 'f2', 'f3']);
    expect(new Set(statuses(w))).toEqual(new Set(['pending']));
    expect(w.broadcast_recipients[0].error_message).toBe(
      w.broadcast_recipients[2].error_message
    );
    expect(w.broadcasts[0].status).toBe('sending');
  });

  it('leaves out one that is at its daily limit', async () => {
    const w = world(4);
    atLimit(['f2']);
    await deliverBroadcast(fakeDb(w), sharedPlan(w));
    expect(senders()).toEqual(['f1', 'f3', 'f1', 'f3']);
    expect(asked().filter((id) => id === 'f2')).toHaveLength(1);
  });

  it("stops at half of each number's new chats, the rest is for staff", async () => {
    const w = world(4);
    const used = { today: 25, recent: 25 };
    await deliverBroadcast(
      fakeDb(w),
      sharedPlan(w, { f1: { today: 24, recent: 24 }, f2: used, f3: used })
    );
    expect(senders()).toEqual(['f1']);
    expect(statuses(w)).toEqual(['sent', 'pending', 'pending', 'pending']);
    expect(w.broadcast_recipients[1].error_message).toBe(
      CAMPAIGN_SHARE_USED_MESSAGE
    );
  });

  /** Each customer's chat: the numbers it carries, and its last message. */
  const inChats = (
    of: Record<
      string,
      { chat?: Row; last?: { sender_type: string; channel_id?: string } }
    >
  ) => {
    chats = {
      conversations: Object.entries(of).map(([contact_id, { chat }]) => ({
        id: `cv-${contact_id}`,
        account_id: 'acct-1',
        contact_id,
        personal_owner_id: null,
        ...chat,
      })),
      messages: Object.entries(of).flatMap(([contact_id, { last }]) =>
        last
          ? [
              {
                conversation_id: `cv-${contact_id}`,
                status: 'delivered',
                created_at: '2026-06-01T08:00:00Z',
                ...last,
              },
            ]
          : []
      ),
    };
  };
  const wrote = { sender_type: 'customer' };

  it('but goes on to customers who wrote last: those are no new chats', async () => {
    const w = world(3);
    const last = wrote;
    inChats({ c00000: { last }, c00001: { last } });
    const used = { today: 25, recent: 25 };
    await deliverBroadcast(
      fakeDb(w),
      sharedPlan(w, { f1: used, f2: used, f3: used })
    );
    expect(senders()).toEqual(['f1', 'f2']);
    expect(statuses(w)).toEqual(['sent', 'sent', 'pending']);
  });

  it('a customer who has a chat gets it from the number of that chat', async () => {
    const w = world(5);
    inChats({
      c00000: { chat: { channel_id: 'f3' }, last: wrote },
      c00001: { chat: { channel_id: 'f1', send_channel_id: 'f3' } },
      // No number of its own: the one it was written to from.
      c00002: { last: { sender_type: 'bot', channel_id: 'f3' } },
      // On one that takes no part.
      c00003: { chat: { channel_id: 'hr' } },
    });
    await deliverBroadcast(fakeDb(w), sharedPlan(w));
    expect(senders()).toEqual(['f3', 'f3', 'f3', 'f1', 'f2']);
  });

  it('waits while the number of a chat cannot be read', async () => {
    const w = world(2);
    // The chat names none, and the messages that would tell cannot be read.
    inChats({ c00001: { last: { sender_type: 'bot', channel_id: 'f3' } } });
    unreadable = 'messages';
    await deliverBroadcast(fakeDb(w), sharedPlan(w));
    expect(senders()).toEqual(['f1']);
    expect(statuses(w)).toEqual(['sent', 'pending']);
    expect(w.broadcasts[0].status).toBe('sending');
  });

  it('and while it cannot be read whether there is a chat', async () => {
    const w = world(2);
    inChats({ c00000: { chat: { channel_id: 'f3' } } });
    unreadable = 'conversations';
    await deliverBroadcast(fakeDb(w), sharedPlan(w));
    expect(senders()).toEqual([]);
    expect(statuses(w)).toEqual(['pending', 'pending']);
    expect(w.broadcasts[0].status).toBe('sending');
  });

  it('a number at its daily limit still writes into the chats that go on', async () => {
    const w = world(4);
    const chat = { channel_id: 'f2' };
    inChats({
      c00000: { chat },
      c00001: { chat, last: wrote },
      c00003: { chat, last: wrote },
    });
    atLimit(['f2'], ['cv-c00001', 'cv-c00003']);
    await deliverBroadcast(fakeDb(w), sharedPlan(w));
    // The first would start anew, which another one does.
    expect(senders()).toEqual(['f1', 'f2', 'f3', 'f2']);
    expect(new Set(statuses(w))).toEqual(new Set(['sent']));
  });

  it('the database has the last word on which chat is a new one', async () => {
    const w = world(2);
    inChats({ c00000: { chat: { channel_id: 'f2' }, last: wrote } });
    atLimit(['f1', 'f2', 'f3']);
    await deliverBroadcast(fakeDb(w), sharedPlan(w));
    expect(senders()).toEqual([]);
    expect(asked()).toEqual(['f2', 'f1', 'f3']);
    expect(statuses(w)).toEqual(['pending', 'pending']);
  });

  it.each([
    ['at its daily limit', {}, ['f1', 'f2', 'f3']],
    ['done with its part', { today: 25, recent: 25 }, []],
  ])(
    'every number %s: only the new chats wait',
    async (_name, used, limited) => {
      const w = world(4);
      inChats({ c00002: { chat: { channel_id: 'f2' }, last: wrote } });
      atLimit(limited, ['cv-c00002']);
      await deliverBroadcast(
        fakeDb(w),
        sharedPlan(w, { f1: used, f2: used, f3: used })
      );
      expect(senders()).toEqual(['f2']);
      expect(statuses(w)).toEqual(['pending', 'pending', 'sent', 'pending']);
      // Why, once; and each number is asked no more than once about it.
      const why = w.broadcast_recipients.map((r) => r.error_message);
      expect(why.filter(Boolean)).toHaveLength(1);
      expect(why[0]).toBeTruthy();
      expect(asked()).toHaveLength(limited.length + 1);
      expect(w.broadcasts[0].status).toBe('sending');
    }
  );

  it('or from another once that one failed', async () => {
    const w = world(2);
    inChats({
      c00000: { chat: { channel_id: 'f3' } },
      c00001: { chat: { channel_id: 'f3' } },
    });
    failing(['f3'], LOGGED_OUT);
    await deliverBroadcast(fakeDb(w), sharedPlan(w));
    expect(senders()).toEqual(['f3', 'f1', 'f2']);
    expect(statuses(w)).toEqual(['sent', 'sent']);
  });
});
