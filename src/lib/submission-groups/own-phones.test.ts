import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ hooks: vi.fn(), run: vi.fn(), made: vi.fn() }));
vi.mock('./inbound-hooks', () => ({
  submissionInboundHooks: (...args: unknown[]) => {
    h.made(...args);
    return {
      hooks: { customerDocument: h.hooks, customerText: h.hooks },
      run: h.run,
    };
  },
}));

import {
  AFTER_MS,
  FILE_WAIT_MS,
  recordFromOwnPhone,
  SETTLE_MS,
  sweepOwnPhones,
} from './own-phones';
import { fakeSupabase, type FakeDb } from './test-db';

const NOW = Date.parse('2026-12-22T10:00:00Z');
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const at = (ms: number) => new Date(NOW + ms).toISOString();

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const WA = '120363000000000001@g.us';
const HOST = '971500000009';
const KAY = '971500000001';
const OMAR = '971500000002';
const CUSTOMER = '971500000007';
const FILE = `https://db.example/storage/v1/object/public/chat-media/account-${ACCOUNT}/inbound/f.pdf`;

/** WhatsApp's key of message `n`, and the ids the two gateways make of it. */
const key = (n: number) => `3EB0${String(n).padStart(16, '0')}`;
const openwa = (n: number, sender = CUSTOMER) =>
  `false_${WA}_${key(n)}_${sender}@c.us`;
const whapi = (n: number) =>
  `${btoa(
    String.fromCharCode(
      ...key(n)
        .match(/../g)!
        .map((b) => parseInt(b, 16))
    )
  )
    .replace(/=+$/, '')
    .replace(/\+/g, '.')
    .replace(/\//g, '_')}-wHqB9tMe`;

type Row = Record<string, unknown>;
let tables: Record<string, Row[]>;
let recorded: Row[];

const number = (id: string, phone: string, over: Row = {}): Row => ({
  id,
  account_id: ACCOUNT,
  automation_only: false,
  status: 'connected',
  status_changed_at: null,
  waba_id: phone,
  ...over,
});
const submission = (over: Row = {}): Row => ({
  id: 'g',
  account_id: ACCOUNT,
  channel_id: 'host',
  wa_group_id: WA,
  wa_mode: 'group',
  wa_closed_at: null,
  status: 'ACTIVE',
  contact_id: 'c',
  created_at: at(-30 * DAY),
  ...over,
});
let rowId: number;
/** Message `n` as the phone whose copy of the group is `group` heard it. */
const heard = (group: string, n: number, over: Row = {}): Row => ({
  id: `row-${String(rowId++).padStart(3, '0')}`,
  account_id: ACCOUNT,
  group_id: group,
  wa_message_id: openwa(n),
  direction: 'in',
  sender_wa_id: CUSTOMER,
  type: 'text',
  body: `text ${n}`,
  media: null,
  status: null,
  created_at: at(-30 * MIN + n * 1000),
  received_at: at(-30 * MIN + n * 1000),
  ...over,
});

const db = (over: Partial<FakeDb> = {}) =>
  fakeSupabase({
    tables,
    rpc: {
      // 115's ON CONFLICT DO NOTHING on (group_id, wa_message_id).
      sg_record_inbound: (a) => {
        const page = tables.submission_group_messages;
        if (
          page.some(
            (m) =>
              m.group_id === a.p_group && m.wa_message_id === a.p_wa_message_id
          )
        )
          return false;
        recorded.push(a);
        page.push({
          id: 900 + page.length,
          group_id: a.p_group,
          wa_message_id: a.p_wa_message_id,
          direction: 'in',
          created_at: at(0),
        });
        return true;
      },
    },
    ...over,
  }) as unknown as SupabaseClient;
const sweep = () => sweepOwnPhones(db(), undefined, NOW);
const keysRecorded = () =>
  recorded.map((r) => String(r.p_wa_message_id).slice(-20));

beforeEach(() => {
  vi.resetAllMocks();
  rowId = 0;
  recorded = [];
  tables = {
    whatsapp_config: [
      number('host', HOST, {
        status: 'disconnected',
        status_changed_at: at(-60 * MIN),
      }),
      number('kay', KAY),
      number('omar', OMAR),
    ],
    submission_groups: [submission()],
    contacts: [{ id: 'c', phone: CUSTOMER }],
    whatsapp_groups: [
      { id: 'of-kay', channel_id: 'kay' },
      { id: 'of-omar', channel_id: 'omar' },
    ].map((g) => ({ ...g, account_id: ACCOUNT, wa_group_id: WA })),
    whatsapp_group_messages: [],
    submission_group_messages: [],
  };
});

describe('sweepOwnPhones', () => {
  it('records what the phones heard, each message once, oldest first', async () => {
    tables.whatsapp_group_messages = [
      heard('of-kay', 2),
      heard('of-omar', 2),
      // Another phone's gateway writes the id differently, and hides who wrote.
      heard('of-kay', 1, {
        wa_message_id: openwa(1, '99887766@lid'),
        sender_wa_id: '99887766@lid',
      }),
      heard('of-omar', 1),
    ];
    expect(await sweep()).toBe(2);
    expect(recorded).toEqual([
      {
        p_group: 'g',
        p_wa_message_id: `false_${WA}_${key(1)}`,
        p_sender_wa_id: CUSTOMER,
        p_sender_kind: 'customer',
        p_type: 'text',
        p_body: 'text 1',
        p_media: null,
        p_wa_timestamp: at(-30 * MIN + 1000),
      },
      expect.objectContaining({ p_body: 'text 2' }),
    ]);
    expect(h.hooks.mock.calls.map(([m]) => m.body)).toEqual([
      'text 1',
      'text 2',
    ]);
    expect(h.run).toHaveBeenCalledTimes(1);
    // Nothing is new the next time, and nothing is asked per message.
    expect(await sweep()).toBe(0);
    expect(recorded).toHaveLength(2);
    expect(h.made).toHaveBeenCalledTimes(1);
  });

  it('leaves alone what the page has, whichever number brought it', async () => {
    tables.whatsapp_group_messages = [1, 2, 3].map((n) => heard('of-kay', n));
    tables.submission_group_messages = [
      // From the hosting number before it went down, and a send from a
      // colleague's own number.
      { id: 1, group_id: 'g', direction: 'in', wa_message_id: whapi(1) },
      {
        id: 2,
        group_id: 'g',
        direction: 'out',
        wa_message_id: `true_${WA}_${key(2)}_${OMAR}@c.us`,
      },
    ].map((m) => ({ ...m, created_at: at(-31 * MIN) }));
    expect(await sweep()).toBe(1);
    expect(keysRecorded()).toEqual([key(3)]);
  });

  it('knows a colleague by the number of the phone that wrote', async () => {
    tables.whatsapp_group_messages = [
      heard('of-omar', 1, { sender_wa_id: '99887766@lid' }),
      heard('of-kay', 1, {
        wa_message_id: `true_${WA}_${key(1)}_${KAY}@c.us`,
        direction: 'out',
        sender_wa_id: null,
        status: 'sent',
      }),
    ];
    await sweep();
    expect(recorded).toEqual([
      expect.objectContaining({ p_sender_wa_id: KAY, p_sender_kind: 'other' }),
    ]);
  });

  it('leaves what was heard a moment ago: another phone may know who wrote', async () => {
    tables.whatsapp_group_messages = [
      heard('of-kay', 1, {
        sender_wa_id: '99887766@lid',
        received_at: at(-500),
      }),
    ];
    expect(await sweep()).toBe(0);
    tables.whatsapp_group_messages.push(
      heard('of-omar', 1, { received_at: at(0) })
    );
    const next = NOW - 500 + SETTLE_MS;
    expect(await sweepOwnPhones(db(), undefined, next)).toBe(1);
    expect(recorded).toEqual([
      expect.objectContaining({ p_sender_kind: 'customer' }),
    ]);
  });

  it('not what was typed on the hosting phone, erased, or never sent', async () => {
    tables.whatsapp_group_messages = [
      heard('of-kay', 1, { sender_wa_id: HOST }),
      heard('of-kay', 2, { body: null, sender_wa_id: 'erased' }),
      heard('of-kay', 3, { direction: 'out', status: 'failed' }),
      heard('of-kay', 4, { wa_message_id: 'no-key' }),
    ];
    expect(await sweep()).toBe(0);
    expect(recorded).toEqual([]);
  });

  it('waits ten minutes for our copy of a file, and takes the phone that has it', async () => {
    const media = { id: 'media-1', link: null, mime_type: 'application/pdf' };
    const file = { type: 'document', body: null, media };
    const late = { received_at: at(-FILE_WAIT_MS) };
    tables.whatsapp_group_messages = [
      heard('of-kay', 1, { ...file, received_at: at(-MIN) }),
      heard('of-kay', 2, { ...file, received_at: at(-MIN) }),
      heard('of-omar', 2, {
        ...file,
        media: { ...media, link: FILE },
        received_at: at(0),
      }),
      heard('of-kay', 3, { ...file, ...late }),
    ];
    expect(await sweep()).toBe(2);
    expect(recorded.map((r) => (r.p_media as Row).link)).toEqual([FILE, null]);
    expect(keysRecorded()).toEqual([key(2), key(3)]);
  });

  it('looks back to an hour before the number went down, a week when that is not known', async () => {
    const [host] = tables.whatsapp_config;
    tables.whatsapp_group_messages = [
      heard('of-kay', 1, { created_at: at(-8 * DAY) }),
      heard('of-kay', 2, { created_at: at(-6 * DAY) }),
      heard('of-kay', 3, { created_at: at(-121 * MIN) }),
      heard('of-kay', 4, { created_at: at(-119 * MIN) }),
    ];
    await sweep();
    expect(keysRecorded()).toEqual([key(4)]);
    host.status_changed_at = null;
    await sweep();
    expect(keysRecorded()).toEqual([key(4), key(2), key(3)]);
  });

  it('nothing once the hosting number has worked for a day, or was never down', async () => {
    const [host] = tables.whatsapp_config;
    host.status = 'connected';
    tables.whatsapp_group_messages = [heard('of-kay', 1)];
    for (const since of [at(-AFTER_MS), null]) {
      host.status_changed_at = since;
      expect(await sweep()).toBe(0);
    }
    expect(h.made).not.toHaveBeenCalled();
  });

  it('after it is back, still what was written before, and not what it hears itself', async () => {
    Object.assign(tables.whatsapp_config[0], {
      status: 'connected',
      status_changed_at: at(-10 * MIN),
    });
    tables.whatsapp_group_messages = [
      heard('of-kay', 1),
      heard('of-kay', 2, { created_at: at(-9 * MIN) }),
    ];
    expect(await sweep()).toBe(1);
    expect(keysRecorded()).toEqual([key(1)]);
  });

  it('an ended submission too, until its WhatsApp group is closed', async () => {
    tables.whatsapp_group_messages = [heard('of-kay', 1)];
    tables.submission_groups = [submission({ status: 'ENDED' })];
    expect(await sweep()).toBe(1);
    tables.whatsapp_group_messages = [heard('of-kay', 2)];
    tables.submission_groups = [
      submission({ status: 'ENDED', wa_closed_at: at(-DAY) }),
    ];
    expect(await sweep()).toBe(0);
  });

  it('brings nothing back of a customer who was deleted', async () => {
    tables.submission_groups = [submission({ contact_id: null })];
    tables.whatsapp_group_messages = [heard('of-kay', 1)];
    expect(await sweep()).toBe(0);
  });

  it("never reads another account's phone, or one that is only for automatic messages", async () => {
    tables.whatsapp_groups[0].account_id = 'other';
    tables.whatsapp_config[2].automation_only = true;
    tables.whatsapp_group_messages = [heard('of-kay', 1), heard('of-omar', 2)];
    expect(await sweep()).toBe(0);
  });

  it('starts no further submission once its time is spent', async () => {
    const other = '120363000000000002@g.us';
    tables.submission_groups.push(submission({ id: 'h', wa_group_id: other }));
    tables.whatsapp_groups.push({
      id: 'h-of-kay',
      account_id: ACCOUNT,
      channel_id: 'kay',
      wa_group_id: other,
    });
    tables.whatsapp_group_messages = [
      heard('of-kay', 1),
      heard('h-of-kay', 2, {
        wa_message_id: `false_${other}_${key(2)}_${CUSTOMER}@c.us`,
      }),
    ];
    let asked = 0;
    // Asked before it reads, then before each submission's messages.
    expect(await sweepOwnPhones(db(), () => asked++ > 1, NOW)).toBe(1);
    expect(await sweep()).toBe(1);
  });

  it('stops inside a long one as well, and the next pass goes on from there', async () => {
    tables.whatsapp_group_messages = Array.from({ length: 12 }, (_, i) =>
      heard('of-kay', i + 1)
    );
    let asked = 0;
    expect(await sweepOwnPhones(db(), () => asked++ > 1, NOW)).toBe(10);
    expect(await sweep()).toBe(2);
    expect(keysRecorded()).toEqual(
      Array.from({ length: 12 }, (_, i) => key(i + 1))
    );
  });

  it('reads no messages when no time is left', async () => {
    tables.whatsapp_group_messages = [heard('of-kay', 1)];
    const log: [string, string][] = [];
    expect(await sweepOwnPhones(db({ log }), () => true, NOW)).toBe(0);
    expect(log.map(([table]) => table)).not.toContain(
      'whatsapp_group_messages'
    );
  });

  it('asks the customer nothing: no automatic message reaches the group now', async () => {
    tables.whatsapp_group_messages = [heard('of-kay', 1)];
    await sweep();
    expect(h.made.mock.calls[0][1]).toMatchObject({ intake: false });
  });
});

describe('recordFromOwnPhone', () => {
  const from = { accountId: ACCOUNT, waGroupId: WA };
  /** A wait that lasts until `go()`. */
  const steps = () => {
    let end = () => {};
    return {
      wait: vi.fn(() => new Promise<void>((resolve) => void (end = resolve))),
      go: () => end(),
    };
  };

  it('records it after the other phones had a moment to report it too, once for them all', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    tables.whatsapp_group_messages = [
      heard('of-kay', 1, { sender_wa_id: '99887766@lid' }),
    ];
    const { wait, go } = steps();
    const pass = recordFromOwnPhone(db(), from, wait);
    await vi.waitFor(() => expect(wait).toHaveBeenCalledWith(SETTLE_MS));
    // Omar's phone reports it while Kay's pass waits.
    tables.whatsapp_group_messages.push(heard('of-omar', 1));
    await recordFromOwnPhone(db(), from, wait);
    expect(wait).toHaveBeenCalledTimes(1);
    go();
    await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(2));
    expect(recorded).toEqual([
      expect.objectContaining({ p_sender_wa_id: CUSTOMER }),
    ]);
    go();
    await pass;
    expect(recorded).toHaveLength(1);
  });

  it('goes once more for a message that came too late for the first pass', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    tables.whatsapp_group_messages = [heard('of-kay', 1)];
    const { wait, go } = steps();
    const pass = recordFromOwnPhone(db(), from, wait);
    await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(1));
    tables.whatsapp_group_messages.push(
      heard('of-kay', 2, {
        sender_wa_id: '99887766@lid',
        received_at: at(-500),
      })
    );
    await recordFromOwnPhone(db(), from, wait);
    go();
    await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(2));
    expect(keysRecorded()).toEqual([key(1)]);
    tables.whatsapp_group_messages.push(
      heard('of-omar', 2, { received_at: at(0) })
    );
    clock.mockReturnValue(NOW + SETTLE_MS);
    go();
    await pass;
    expect(recorded.map((r) => r.p_sender_kind)).toEqual([
      'customer',
      'customer',
    ]);
    expect(wait).toHaveBeenCalledTimes(2);
  });

  it('nothing of a customer deleted while it waited, or of a group closed meanwhile', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    tables.whatsapp_group_messages = [heard('of-kay', 1)];
    for (const change of [{ contact_id: null }, { wa_closed_at: at(0) }]) {
      const [group] = (tables.submission_groups = [submission()]);
      await recordFromOwnPhone(db(), from, async () => {
        Object.assign(group, change);
      });
    }
    expect(recorded).toEqual([]);
  });

  it('leaves what comes after the number is back to the number itself', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    tables.whatsapp_group_messages = [
      heard('of-kay', 1),
      heard('of-kay', 2, { created_at: at(-MIN) }),
    ];
    const wait = vi.fn(async () => {
      Object.assign(tables.whatsapp_config[0], {
        status: 'connected',
        status_changed_at: at(-2 * MIN),
      });
    });
    await recordFromOwnPhone(db(), from, wait);
    expect(keysRecorded()).toEqual([key(1)]);
  });

  it('nothing while the hosting number works, or in a group of no submission', async () => {
    const wait = vi.fn(async () => {});
    tables.whatsapp_group_messages = [heard('of-kay', 1)];
    await recordFromOwnPhone(db(), { ...from, waGroupId: 'x@g.us' }, wait);
    await recordFromOwnPhone(db(), { ...from, accountId: 'other' }, wait);
    tables.whatsapp_config[0].status = 'connected';
    await recordFromOwnPhone(db(), from, wait);
    expect(wait).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
  });

  it('never throws', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = {
      from: () => {
        throw new Error('down');
      },
    } as unknown as SupabaseClient;
    await expect(recordFromOwnPhone(broken, from)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1);
  });
});
