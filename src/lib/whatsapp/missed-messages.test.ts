import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import type { RecordResult, RecordedEvent } from './webhook-inbox';

const h = vi.hoisted(() => ({
  probe: vi.fn(),
  list: vi.fn(),
  chats: vi.fn(),
  holds: vi.fn(),
  inChat: vi.fn(),
  record: vi.fn(),
  runEvent: vi.fn(),
  awaitLater: vi.fn(),
  alert: vi.fn(),
  mayRecord: vi.fn(),
  contact: vi.fn(),
}));

vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: vi.fn() }));
vi.mock('@/lib/contacts/dedupe', () => ({ findExistingContact: h.contact }));
vi.mock('./channel-health', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./channel-health')>()),
  sendAlert: h.alert,
}));
vi.mock('./encryption', () => ({ decrypt: (v: string) => v }));
vi.mock('./inbound-delivery', () => ({
  runRecordedEvent: h.runEvent,
  awaitLater: h.awaitLater,
}));
vi.mock('./missed-read', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./missed-read')>()),
  chatsToRead: h.chats,
  holdsOneOf: h.holds,
  missedInChat: h.inChat,
}));
vi.mock('./personal-owner', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./personal-owner')>()),
  mayRecordFor: h.mayRecord,
}));
vi.mock('./provider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./provider')>()),
  probeChannel: h.probe,
}));
vi.mock('./webhook-inbox', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./webhook-inbox')>()),
  recordInboundEvents: h.record,
}));
vi.mock('./whapi-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./whapi-api')>()),
  listMessages: h.list,
}));

import {
  BUDGET_MS,
  FILING_MS,
  GIVE_UP_AFTER,
  PASS_GAPS_MS,
  RETRY_MS,
  missedAlert,
  runMissedMessages,
} from './missed-messages';
import type { MissedMessage } from './missed-read';
import { OpenWAError } from './openwa-api';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const NUMBER = '22222222-2222-4222-8222-222222222222';
const PHONE = '971500000099';
const DOWN = '2026-12-18T07:47:00.000Z';
const START = Date.parse('2026-12-22T11:45:00Z');
const LEASE = '2026-12-22T11:47:30.000Z';
const iso = (ms: number) => new Date(ms).toISOString();

const claimed = (over: Record<string, unknown> = {}) => ({
  id: 'outage-1',
  config_id: NUMBER,
  phone: PHONE,
  read_from: DOWN,
  passes: 0,
  lease_until: LEASE,
  resume: null,
  failures: 0,
  messages: 0,
  group_messages: 0,
  without_file: 0,
  told_at: null,
  ...over,
});

let clock = START;
let state: {
  outage: Record<string, unknown> | null;
  config: Record<string, unknown> | null;
  known: Record<string, unknown>;
  saved: Record<string, unknown>[];
  savedWhere: unknown[][];
  /** What was written to the number itself. */
  numberSaved: Record<string, unknown>[];
  /** The number went down again while we read: its row began anew. */
  begunAnew: boolean;
};

const db = {
  storage: {},
  rpc: async (fn: string, args?: unknown) => {
    if (fn === 'whatsapp_outage_claim') {
      return { data: state.outage ? [state.outage] : [], error: null };
    }
    expect([fn, args]).toEqual([
      'whatsapp_outage_known',
      { p_outage: 'outage-1' },
    ]);
    return { data: state.known, error: null };
  },
  from: (table: string) => {
    if (table === 'whatsapp_config') {
      const row = {
        select: () => row,
        eq: () => row,
        update: (patch: Record<string, unknown>) => {
          state.numberSaved.push(patch);
          return row;
        },
        maybeSingle: async () => ({ data: state.config, error: null }),
      };
      return row;
    }
    expect(table).toBe('whatsapp_outages');
    return {
      update: (patch: Record<string, unknown>) => {
        const where: unknown[] = [];
        const row = {
          eq: (column: string, value: unknown) => {
            where.push([column, value]);
            return row;
          },
          select: async () => {
            state.saved.push(patch);
            state.savedWhere.push(where);
            return {
              data: state.begunAnew ? [] : [{ id: 'outage-1' }],
              error: null,
            };
          },
        };
        return row;
      },
    };
  },
} as unknown as SupabaseClient;

const pauses: number[] = [];
const run = () =>
  runMissedMessages(db, {
    now: () => clock,
    sleep: async (ms) => {
      pauses.push(ms);
    },
  });

/** A message as Whapi lists it. */
const text = (key: string, over: Record<string, unknown> = {}) => ({
  id: `${key}-x`,
  type: 'text',
  from_me: false,
  chat_id: '971500000001@s.whatsapp.net',
  from: '971500000001',
  from_name: 'Asha',
  timestamp: Date.parse('2026-12-19T09:00:00Z') / 1000,
  text: { body: 'Any news?' },
  ...over,
});
const many = (count: number) =>
  Array.from({ length: count }, (_, i) =>
    text(`key${String(i).padStart(9, '0')}`)
  );
/** The list as Whapi answers it, by offset. */
const phoneHolds = (all: unknown[]) =>
  h.list.mockImplementation(
    async ({ offset, count }: { offset: number; count: number }) =>
      all.slice(offset, offset + count)
  );

const onOpenWA = () => {
  state.config = { ...state.config, provider: 'openwa' };
};
/** A chat as it was read, all of it unless said otherwise. */
const chat = (...messages: MissedMessage[]) => ({ messages, whole: true });
const missed = (key: string, over: Partial<MissedMessage> = {}) =>
  ({
    atMs: Date.parse('2026-12-19T09:00:00Z'),
    phone: '971500000001',
    event: {
      accountId: ACCOUNT,
      channel: NUMBER,
      provider: 'openwa',
      eventKey: `openwa:${NUMBER}:${key}`,
      kind: 'message',
      payload: {},
    },
    ...over,
  }) as MissedMessage;

const queued = () =>
  h.record.mock.calls.flatMap(([events]) =>
    (events as { eventKey: string }[]).map((e) => e.eventKey)
  );

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  clock = START;
  pauses.length = 0;
  state = {
    outage: claimed(),
    config: {
      id: NUMBER,
      account_id: ACCOUNT,
      provider: 'whapi',
      label: 'Freeform 1',
      phone_number_id: 'channel-1',
      waba_id: PHONE,
      access_token: 'token',
      status: 'connected',
    },
    known: { messages: [], group_messages: [], groups: [], erased_at: null },
    saved: [],
    savedWhere: [],
    numberSaved: [],
    begunAnew: false,
  };
  h.mayRecord.mockResolvedValue(true);
  h.probe.mockResolvedValue({ authorized: true, phone: PHONE });
  h.contact.mockResolvedValue(null);
  phoneHolds([]);
  h.chats.mockResolvedValue([]);
  h.inChat.mockResolvedValue(chat());
  h.record.mockImplementation(
    async (events: RecordedEvent['event'][]): Promise<RecordResult> => ({
      status: 'recorded',
      events: events.map((event) => ({
        event,
        id: event.eventKey,
        attempt: 1,
        state: 'new',
      })),
    })
  );
  h.runEvent.mockResolvedValue({ done: true, settled: 'done' });
});

describe('what is read', () => {
  it('nothing when no number is due, or it was removed', async () => {
    state.outage = null;
    expect(await run()).toBeNull();
    state.outage = claimed();
    state.config = null;
    expect(await run()).toBeNull();
    expect(h.probe).not.toHaveBeenCalled();
    expect(state.saved).toEqual([]);
  });

  it('the time it was down, up to a minute ago, page after page', async () => {
    phoneHolds(many(430));
    const result = await run();
    expect(h.list.mock.calls.map(([a]) => a.offset)).toEqual([
      0, 200, 400, 430,
    ]);
    expect(h.list.mock.calls[0][0]).toMatchObject({
      token: 'token',
      timeFrom: Date.parse(DOWN) / 1000,
      timeTo: START / 1000 - 60,
    });
    expect(result).toEqual({
      configId: NUMBER,
      messages: 430,
      groupMessages: 0,
      outcome: null,
      error: null,
    });
    // Ten at a time, so that a big backlog is worked in small steps.
    expect(h.record.mock.calls.every(([e]) => e.length <= 10)).toBe(true);
    expect(h.awaitLater).toHaveBeenCalledTimes(43);
  });

  it('nothing the CRM has already, and no group it does not keep', async () => {
    const GROUP = '120363000000000001@g.us';
    state.known = {
      messages: ['aaaaaaaaaaaa-live'],
      group_messages: [],
      groups: [GROUP],
      erased_at: null,
    };
    phoneHolds([
      text('aaaaaaaaaaaa'),
      text('bbbbbbbbbbbb'),
      text('cccccccccccc', { chat_id: GROUP }),
      text('dddddddddddd', { chat_id: '120363000000000009@g.us' }),
    ]);
    const result = await run();
    expect(queued()).toEqual([
      `whapi:${NUMBER}:bbbbbbbbbbbb-x`,
      `whapi:group:${NUMBER}:cccccccccccc-x`,
    ]);
    expect(result).toMatchObject({ messages: 1, groupMessages: 1 });
  });

  it('does not work or count what came by itself meanwhile, or what failed', async () => {
    phoneHolds(many(4));
    h.record.mockImplementation(async (events: RecordedEvent['event'][]) => ({
      status: 'recorded',
      events: events.map((event, i) => ({
        event,
        id: String(i),
        attempt: 1,
        state: (['new', 'busy', 'done', 'retaken'] as const)[i],
      })),
    }));
    h.runEvent
      .mockResolvedValueOnce({ done: false, settled: 'retry' })
      .mockResolvedValueOnce({ done: true, settled: 'done' });
    expect(await run()).toMatchObject({ messages: 1 });
    expect(h.runEvent.mock.calls.map(([r]) => r.id)).toEqual(['0', '3']);
  });

  it('does not count what turns out to be in the CRM already', async () => {
    const GROUP = '120363000000000001@g.us';
    state.known.groups = [GROUP];
    phoneHolds([
      text('aaaaaaaaaaaa'),
      text('bbbbbbbbbbbb'),
      text('cccccccccccc', { chat_id: GROUP }),
    ]);
    const done = { done: true, settled: 'done' };
    h.runEvent
      .mockResolvedValueOnce({ ...done, known: true })
      .mockResolvedValueOnce({ ...done, known: false })
      .mockResolvedValueOnce({ ...done, known: true });
    expect(await run()).toMatchObject({ messages: 1, groupMessages: 0 });
    expect(h.runEvent).toHaveBeenCalledTimes(3);
    expect(state.saved[0]).toMatchObject({ messages: 1, group_messages: 0 });
  });

  it('nothing at all on another phone than before', async () => {
    h.probe.mockResolvedValue({ authorized: true, phone: '+971 50 000 0098' });
    expect(await run()).toMatchObject({ outcome: 'other_phone' });
    expect(h.list).not.toHaveBeenCalled();
    expect(state.saved[0]).toMatchObject({
      outcome: 'other_phone',
      finished_at: iso(START),
      told_at: iso(START),
    });
    expect(h.alert.mock.calls[0][2].title).toContain('were not fetched');
    // The five-minute check keeps a Whapi number's phone up to date.
    expect(state.numberSaved).toEqual([]);
  });

  it('an OpenWA number takes the phone it has now, or its own next outage would be refused too', async () => {
    onOpenWA();
    h.probe.mockResolvedValue({ authorized: true, phone: '971500000098' });
    expect(await run()).toMatchObject({ outcome: 'other_phone' });
    expect(h.chats).not.toHaveBeenCalled();
    expect(state.numberSaved).toEqual([{ waba_id: '971500000098' }]);

    h.probe.mockResolvedValue({ authorized: true, phone: PHONE });
    await run();
    expect(state.numberSaved).toHaveLength(1);
  });

  it('a page that took all the time to come is filed all the same', async () => {
    h.probe.mockImplementation(async () => {
      clock += BUDGET_MS;
      return { authorized: true, phone: PHONE };
    });
    const all = many(200);
    h.list.mockImplementation(async ({ offset }: { offset: number }) => {
      clock += BUDGET_MS;
      return all.slice(offset, offset + 200);
    });
    h.runEvent.mockImplementation(async () => {
      clock += 1000;
      return { done: true, settled: 'done' };
    });
    expect(await run()).toMatchObject({ messages: FILING_MS / 1000 });
    expect(h.list).toHaveBeenCalledTimes(1);
    expect(state.saved[0]).toMatchObject({
      passes: 0,
      resume: { offset: FILING_MS / 1000 },
    });
  });

  describe('where it was never noted whose phone it was', () => {
    beforeEach(() => {
      onOpenWA();
      state.outage = claimed({ phone: null });
      state.known.before = ['false_a@c.us_KEY'];
      h.chats.mockResolvedValue(['a@c.us']);
      h.inChat.mockResolvedValue(chat(missed('A1')));
    });

    it('reads it once it holds a message from before, and keeps the phone', async () => {
      h.holds.mockResolvedValue(true);
      expect(await run()).toMatchObject({ messages: 1, error: null });
      expect(h.holds.mock.calls[0][1]).toEqual(['false_a@c.us_KEY']);
      expect(state.saved[0]).toMatchObject({ phone: PHONE });
    });

    it('nothing while it does not', async () => {
      h.holds.mockResolvedValue(false);
      expect(await run()).toMatchObject({
        messages: 0,
        error: 'not known to be the phone it was',
      });
      expect(h.chats).not.toHaveBeenCalled();
      expect(state.saved[0]).not.toHaveProperty('phone');
    });

    it('nothing where there was no message before', async () => {
      state.known.before = [];
      expect(await run()).toMatchObject({ outcome: 'done', messages: 0 });
      expect(h.chats).not.toHaveBeenCalled();
      expect(h.alert).not.toHaveBeenCalled();
    });
  });

  it('nothing for a personal number whose holder left', async () => {
    h.mayRecord.mockResolvedValue(false);
    expect(await run()).toMatchObject({ outcome: 'done' });
    expect(h.probe).not.toHaveBeenCalled();
    expect(h.alert).not.toHaveBeenCalled();
  });

  it('after an erasure: before it, only people who had a contact before it', async () => {
    state.known.erased_at = '2026-12-19T10:00:00Z';
    const written = (time: string) => ({ timestamp: Date.parse(time) / 1000 });
    h.contact.mockImplementation(async (_db, _account, phone: string) => {
      if (phone === '971500000002') return { created_at: '2026-12-01T00:00Z' };
      // Wrote again after they were erased, so a new contact was made.
      if (phone === '971500000003') return { created_at: '2026-12-20T00:00Z' };
      return null;
    });
    phoneHolds([
      text('eeeeeeeeeeee', { from: '971500000003' }),
      text('aaaaaaaaaaaa'),
      text('bbbbbbbbbbbb', { from: '971500000002' }),
      text('cccccccccccc', { from: '971500000002' }),
      text('dddddddddddd', written('2026-12-19T10:00:01Z')),
    ]);
    await run();
    expect(queued()).toEqual(
      ['bbbbbbbbbbbb', 'cccccccccccc', 'dddddddddddd'].map(
        (key) => `whapi:${NUMBER}:${key}-x`
      )
    );
    // Each person looked up once.
    expect(h.contact).toHaveBeenCalledTimes(3);
  });
});

describe('an OpenWA number', () => {
  beforeEach(onOpenWA);

  it('chat by chat, with a pause for the live messages', async () => {
    h.chats.mockResolvedValue(['a@c.us', 'b@c.us']);
    h.inChat
      .mockResolvedValueOnce(chat(missed('A1'), missed('A2')))
      .mockResolvedValueOnce(chat(missed('B1')));
    expect(await run()).toMatchObject({ messages: 3, error: null });
    expect(h.inChat.mock.calls.map(([, chat]) => chat)).toEqual([
      'a@c.us',
      'b@c.us',
    ]);
    expect(pauses).toEqual([1000, 1000]);
  });

  it('out of time: goes on with the chat it stopped at', async () => {
    h.chats.mockResolvedValue(['a@c.us', 'b@c.us', 'c@c.us', 'd@c.us']);
    h.inChat.mockImplementation(async (_job, chatId: string) => {
      clock += BUDGET_MS / 2;
      return chat(missed(`${chatId}-1`));
    });
    expect(await run()).toMatchObject({ messages: 2, outcome: null });
    expect(state.saved[0]).toMatchObject({
      passes: 0,
      resume: { to: START - 60_000, chats: ['c@c.us', 'd@c.us'] },
      next_pass_at: iso(clock),
      messages: 2,
    });

    // The next tick, with the counts and the place the first one left.
    clock = START + 120_000;
    state.outage = claimed({
      resume: state.saved[0].resume,
      messages: 2,
    });
    h.inChat.mockReset().mockResolvedValue(chat(missed('late')));
    await run();
    expect(h.chats).toHaveBeenCalledTimes(1);
    expect(h.inChat.mock.calls.map(([job, chat]) => [job.toMs, chat])).toEqual([
      [START - 60_000, 'c@c.us'],
      [START - 60_000, 'd@c.us'],
    ]);
    expect(state.saved[1]).toMatchObject({
      passes: 1,
      resume: null,
      messages: 4,
      next_pass_at: iso(clock + PASS_GAPS_MS[0]),
    });
  });

  it('a chat that takes longer to read than a run has is filed all the same', async () => {
    h.chats.mockResolvedValue(['a@c.us', 'b@c.us']);
    h.inChat.mockImplementation(async () => {
      clock += 2 * BUDGET_MS;
      return chat(...Array.from({ length: 45 }, (_, i) => missed(`A${i}`)));
    });
    h.runEvent.mockImplementation(async () => {
      clock += 1000;
      return { done: true, settled: 'done' };
    });
    // Not all of it: the rest at the next tick, where the chat is still first.
    expect(await run()).toMatchObject({ messages: FILING_MS / 1000 });
    expect(state.saved[0].resume).toMatchObject({
      chats: ['a@c.us', 'b@c.us'],
    });

    state.outage = claimed({ resume: state.saved[0].resume });
    h.inChat.mockImplementation(async () => {
      clock += 2 * BUDGET_MS;
      return chat(missed('A44'));
    });
    await run();
    expect(state.saved[1].resume).toMatchObject({ chats: ['b@c.us'] });
    expect(state.saved[1].resume).not.toHaveProperty('skipped');
  });

  it('nor does it lose its turn when the CRM turns out to have it all', async () => {
    h.chats.mockResolvedValue(['a@c.us', 'b@c.us']);
    h.inChat.mockImplementation(async () => {
      clock += 2 * BUDGET_MS;
      return chat(...Array.from({ length: 45 }, (_, i) => missed(`A${i}`)));
    });
    h.runEvent.mockImplementation(async () => {
      clock += 1000;
      return { done: true, known: true, settled: 'done' };
    });
    expect(await run()).toMatchObject({ messages: 0 });
    expect(state.saved[0].resume).toMatchObject({
      chats: ['a@c.us', 'b@c.us'],
    });
  });

  it('a chat of which nothing goes through in that time makes way for the others', async () => {
    h.chats.mockResolvedValue(['a@c.us', 'b@c.us']);
    h.inChat.mockResolvedValue(
      chat(...Array.from({ length: 45 }, (_, i) => missed(`A${i}`)))
    );
    h.runEvent.mockImplementation(async () => {
      clock += BUDGET_MS;
      return { done: false, settled: 'retry' };
    });
    await run();
    expect(state.saved[0]).toMatchObject({
      passes: 0,
      resume: { chats: ['b@c.us'], skipped: 1 },
    });
  });

  it('reads one chat even when the gateway took all the time to answer', async () => {
    h.chats.mockImplementation(async () => {
      clock += 2 * BUDGET_MS;
      return ['a@c.us', 'b@c.us'];
    });
    h.inChat.mockResolvedValue(chat(missed('A1')));
    expect(await run()).toMatchObject({ messages: 1 });
    expect(state.saved[0].resume).toMatchObject({ chats: ['b@c.us'] });
  });

  it('a file may wait for the second reading only; what comes without one is counted', async () => {
    h.chats.mockImplementation(async () => ['a@c.us']);
    await run();
    expect(h.inChat.mock.calls[0][0].filesMayWait).toBe(true);

    state.outage = claimed({ passes: 1, messages: 2, without_file: 1 });
    h.inChat.mockResolvedValue(
      chat(
        missed('A1'),
        missed('A2', { withoutFile: true }),
        missed('A3', { withoutFile: true })
      )
    );
    // The last of them is not filed: it is not counted either.
    h.runEvent
      .mockResolvedValueOnce({ done: true, settled: 'done' })
      .mockResolvedValueOnce({ done: true, settled: 'done' })
      .mockResolvedValueOnce({ done: false, settled: 'retry' });
    await run();
    expect(h.inChat.mock.calls[1][0].filesMayWait).toBe(false);
    expect(state.saved[1]).toMatchObject({ messages: 4, without_file: 2 });
    expect(h.alert.mock.calls[0][2].body).toContain(
      '2 came without their files'
    );
  });

  it('one chat that cannot be read holds up no other', async () => {
    h.chats.mockResolvedValue(['a@c.us', 'b@c.us']);
    h.inChat
      .mockRejectedValueOnce(Object.assign(new Error('no'), { status: 500 }))
      .mockResolvedValueOnce(chat(missed('B1')));
    expect(await run()).toMatchObject({ messages: 1, error: null });
    expect(state.saved[0]).toMatchObject({
      passes: 1,
      failures: 0,
      last_error: 'chats not fully read: 1',
    });
  });

  it('a chat that could be read in part only is told, once', async () => {
    h.chats.mockResolvedValue(['a@c.us', 'b@c.us']);
    const part = {
      messages: Array.from({ length: 11 }, (_, i) => missed(`A${i}`)),
      whole: false,
    };
    // Read a second time, because the time was up before all of it was filed.
    h.inChat.mockResolvedValueOnce(part);
    h.runEvent.mockImplementationOnce(async () => {
      clock += BUDGET_MS;
      return { done: true, settled: 'done' };
    });
    await run();
    expect(state.saved[0]).toMatchObject({ passes: 0, last_error: null });
    clock = START + 120_000;
    state.outage = claimed({ resume: state.saved[0].resume, passes: 1 });
    h.inChat.mockResolvedValueOnce(part).mockResolvedValueOnce(chat());
    await run();
    expect(state.saved[1]).toMatchObject({
      passes: 2,
      last_error: 'chats not fully read: 1',
    });
    expect(h.alert.mock.calls[0][2].body).toContain('Not everything');
  });

  it('three in a row are the gateway: the reading fails and is tried again', async () => {
    h.chats.mockResolvedValue(['a@c.us', 'b@c.us', 'c@c.us', 'd@c.us']);
    h.inChat.mockRejectedValue(Object.assign(new Error('no'), { status: 502 }));
    expect(await run()).toMatchObject({ error: '502', outcome: null });
    expect(h.inChat).toHaveBeenCalledTimes(3);
    expect(state.saved[0]).toMatchObject({
      passes: 0,
      failures: 1,
      last_error: '502',
      next_pass_at: iso(START + RETRY_MS),
    });
  });

  it.each([
    [2900, 2_900_000],
    [null, RETRY_MS],
  ])(
    'the gateway takes no more requests (%s s): stops there and goes on when it may',
    async (retryAfterSeconds, wait) => {
      state.outage = claimed({ failures: 2 });
      h.chats.mockResolvedValue(['a@c.us', 'b@c.us', 'c@c.us']);
      h.inChat.mockResolvedValueOnce(chat(missed('A1'))).mockRejectedValue(
        new OpenWAError('ThrottlerException: Too Many Requests', 429, {
          retryAfterSeconds,
        })
      );
      expect(await run()).toMatchObject({ messages: 1, error: null });
      expect(h.inChat).toHaveBeenCalledTimes(2);
      expect(state.saved[0]).toMatchObject({
        passes: 0,
        failures: 2,
        last_error: null,
        // The refused one is still first.
        resume: { chats: ['b@c.us', 'c@c.us'] },
        next_pass_at: iso(START + wait),
      });
      expect(console.warn).not.toHaveBeenCalled();
    }
  );

  it.each(['probe', 'chats'] as const)(
    'refused before any chat (%s): begins there again',
    async (step) => {
      state.outage = claimed({ failures: 2 });
      h[step].mockRejectedValue(
        new OpenWAError('ThrottlerException: Too Many Requests', 429, {
          retryAfterSeconds: 60,
        })
      );
      expect(await run()).toMatchObject({ messages: 0, error: null });
      expect(state.saved[0]).toMatchObject({
        passes: 0,
        failures: 2,
        next_pass_at: iso(START + 60_000),
        lease_until: null,
      });
      expect(h.inChat).not.toHaveBeenCalled();
    }
  );
});

describe('when it is read again', () => {
  it.each([
    [0, iso(START + PASS_GAPS_MS[0]), undefined],
    [1, iso(START + PASS_GAPS_MS[1]), undefined],
    [2, iso(START + PASS_GAPS_MS[2]), undefined],
    [3, iso(START), 'done'],
  ])('after reading %i', async (passes, next, outcome) => {
    state.outage = claimed({ passes });
    await run();
    expect(state.saved[0]).toMatchObject({
      passes: passes + 1,
      next_pass_at: next,
      lease_until: null,
    });
    expect(state.saved[0].outcome).toBe(outcome);
  });

  it('not linked after all, or the queue is down: later, longer each time', async () => {
    h.probe.mockResolvedValue({ authorized: false, phone: null });
    await run();
    expect(state.saved[0]).toMatchObject({
      failures: 1,
      last_error: 'the number is not linked',
    });

    state.outage = claimed({ failures: 14 });
    h.probe.mockResolvedValue({ authorized: true, phone: PHONE });
    phoneHolds(many(1));
    h.record.mockResolvedValue({ status: 'failed', reason: '57014' });
    await run();
    expect(state.saved[1]).toMatchObject({
      failures: 15,
      last_error: 'the inbound queue took nothing',
      next_pass_at: iso(START + 12 * RETRY_MS),
    });
    expect(h.alert).not.toHaveBeenCalled();
  });

  it('gives up in the end, and says so', async () => {
    state.outage = claimed({ failures: GIVE_UP_AFTER - 1 });
    h.probe.mockResolvedValue({ authorized: false, phone: null });
    expect(await run()).toMatchObject({ outcome: 'gave_up' });
    expect(h.alert.mock.calls[0][2].title).toContain('could not be fetched');
  });

  it('gives up after the bell: rings once more, and says so', async () => {
    state.outage = claimed({
      failures: GIVE_UP_AFTER - 1,
      passes: 2,
      messages: 3,
      told_at: iso(START),
    });
    h.probe.mockResolvedValue({ authorized: false, phone: null });
    await run();
    expect(h.alert.mock.calls[0][2].body).toContain('Not everything');
  });

  it('down again meanwhile: what we know of the old time is dropped', async () => {
    state.outage = claimed({ passes: 1, messages: 5 });
    state.begunAnew = true;
    await run();
    expect(state.savedWhere[0]).toEqual([
      ['id', 'outage-1'],
      ['lease_until', LEASE],
    ]);
    expect(h.alert).not.toHaveBeenCalled();
  });

  it('writes no words of a database or gateway error', async () => {
    h.list.mockRejectedValue(
      Object.assign(new Error('chat 971500000001 is gone'), { status: 500 })
    );
    await run();
    expect(state.saved[0].last_error).toBe('500');
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain(
      '971500000001'
    );
  });
});

describe('the bell', () => {
  it('rings once: after the second reading, or at the end', async () => {
    phoneHolds(many(2));
    await run();
    expect(h.alert).not.toHaveBeenCalled();

    state.outage = claimed({ passes: 1, messages: 2, group_messages: 1 });
    phoneHolds([]);
    await run();
    expect(state.saved[1]).toMatchObject({ told_at: iso(START) });
    const [, channel, alert] = h.alert.mock.calls[0];
    expect(channel.id).toBe(NUMBER);
    expect(alert.title).toContain('3 missed messages came in');
    expect(alert.body).toContain('2 in customers’ chats, 1 in groups');

    state.outage = claimed({ passes: 3, messages: 2, told_at: iso(START) });
    await run();
    expect(h.alert).toHaveBeenCalledTimes(1);
  });

  it('nothing was missed: nobody is told', async () => {
    state.outage = claimed({ passes: 3 });
    expect(await run()).toMatchObject({ outcome: 'done' });
    expect(h.alert).not.toHaveBeenCalled();
  });

  it('says when something could not be read', () => {
    const found = {
      messages: 1,
      groupMessages: 0,
      withoutFile: 0,
      incomplete: true,
      otherPhone: false,
    };
    const alert = missedAlert('…1234', found)!;
    expect(alert.title).toBe('WhatsApp number …1234: 1 missed message came in');
    expect(alert.body).toContain('check the phone’s WhatsApp too');
    expect(missedAlert('…1234', { ...found, messages: 0 })!.title).toContain(
      'could not be fetched'
    );
    expect(
      missedAlert('…1234', { ...found, messages: 0, incomplete: false })
    ).toBeNull();
    expect(alert.body).not.toContain('came without');
    expect(missedAlert('…1234', { ...found, withoutFile: 1 })!.body).toContain(
      ' 1 came without its file: look on the phone'
    );
  });
});
