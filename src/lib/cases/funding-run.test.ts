import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  loadChannels: vi.fn(),
  sendText: vi.fn(),
  sendTemplate: vi.fn(),
  sendSystem: vi.fn(),
  template: null as Record<string, unknown> | null,
  definite: false,
}));
vi.mock('@/lib/team-activity/auto-guard', () => ({
  checkAutoStartAllowed: async () => ({ blocked: false }),
}));
vi.mock('@/lib/whatsapp/channels', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/channels')>()),
  loadChannels: h.loadChannels,
}));
vi.mock('@/lib/whatsapp/meta-health/check-send', () => ({
  checkSend: async () => ({ allow: true, reason: 'ALLOWED' }),
  refundSendReservation: async () => true,
}));
vi.mock('@/lib/whatsapp/provider', () => ({
  sendText: h.sendText,
  sendTemplate: h.sendTemplate,
  isDefiniteSendRefusal: () => h.definite,
}));
vi.mock('@/lib/whatsapp/template-body', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/template-body')>()),
  resolveTemplateRow: async () => ({ row: h.template }),
}));
vi.mock('@/lib/submission-groups/server', () => ({
  submissionGroupService: () => ({ sendSystem: h.sendSystem }),
}));

import {
  SubmissionGroupSendUnconfirmedError,
  SubmissionGroupSentNotRecordedError,
  SubmissionGroupSystemNotSentError,
} from '@/lib/submission-groups/service';

import { runFundingMessages } from './funding-run';

const NOW = new Date('2026-12-17T06:00:00Z');
const base = {
  attempt: 2,
  claimed_at: '2026-12-17T06:00:00+00:00',
  account_id: 'acc',
  case_id: 'k1',
  contact_id: 'p1',
  contact_name: 'Asha Rao',
  company: 'Alpha LLC',
  bank: 'Wio Bank',
  product: 'Business account',
  text: null,
  template_name: 'not_funded',
  template_language: 'en',
};
const group = (id = 'f1') => ({ ...base, id, route: 'group', group_id: 'g1' });
const chat = (id = 'f1') => ({
  ...base,
  id,
  route: 'chat',
  conversation_id: 'v1',
});
const CHANNEL = {
  id: 'n1',
  provider: 'openwa',
  status: 'connected',
  isPersonal: false,
};

let claims: Record<string, unknown>[];
let rpcs: Array<{ fn: string; args: Record<string, unknown> }>;
/** The gateway and the hand-off, in the order they were called. */
let order: string[];
let handoff: { data: unknown; error: unknown };
let finishError: unknown;
let rows: Record<string, unknown>;
let inserted: Record<string, unknown>[];
let clock: Date;
const sleep = vi.fn<(ms: number) => Promise<void>>(async () => {});

const admin = {
  rpc: async (fn: string, args: Record<string, unknown>) => {
    rpcs.push({ fn, args });
    if (fn === 'case_funding_claim')
      return { data: claims.shift() ?? null, error: null };
    if (fn === 'case_funding_handoff') {
      order.push('handoff');
      return handoff;
    }
    return { data: null, error: finishError };
  },
  from: (table: string) => {
    const read = async () => ({ data: rows[table] ?? null, error: null });
    const q = {
      select: () => q,
      eq: () => q,
      order: () => q,
      limit: () => q,
      update: () => q,
      insert: (v: Record<string, unknown>) => {
        inserted.push(v);
        return q;
      },
      maybeSingle: read,
      single: read,
    };
    return q;
  },
} as never;
const run = () => runFundingMessages(admin, { now: () => clock, sleep });
const finishes = () =>
  rpcs.filter((r) => r.fn === 'case_funding_finish').map((r) => r.args);

type GroupSend = {
  beforeGateway: (id: string) => Promise<void>;
  text: string;
};
/** As the service: the hand-off, then the gateway, then its answer. */
const gateway = (answer: () => unknown) => async (input: GroupSend) => {
  try {
    await input.beforeGateway('m1');
  } catch (err) {
    throw new SubmissionGroupSystemNotSentError('m1', err);
  }
  order.push('gateway');
  return answer();
};
const throws = (err: unknown) => () => {
  throw err;
};

beforeEach(() => {
  vi.clearAllMocks();
  claims = [group()];
  rpcs = [];
  order = [];
  inserted = [];
  handoff = { data: true, error: null };
  finishError = null;
  clock = NOW;
  rows = {
    submission_groups: { channel_id: 'n1' },
    conversations: { id: 'v1', contact_id: 'p1', channel_id: 'n1' },
    contacts: { id: 'p1', phone: '+971501234567' },
  };
  h.definite = false;
  h.template = {
    status: 'APPROVED',
    category: 'Utility',
    body_text: 'Hi {{1}}, {{2}}',
  };
  h.loadChannels.mockResolvedValue([CHANNEL]);
  h.sendSystem.mockImplementation(
    gateway(() => ({ status: 'sent', messageId: 'm1', waMessageId: 'w1' }))
  );
  h.sendText.mockImplementation(async () => {
    order.push('gateway');
    return { messageId: 'w1' };
  });
  h.sendTemplate.mockImplementation(async () => {
    order.push('gateway');
    return { messageId: 'w2' };
  });
});

describe('runFundingMessages, into the group', () => {
  it('hands off last, sends once and finishes once', async () => {
    expect(await run()).toEqual({ sent: 1, held: 0, failed: 0 });
    expect(order).toEqual(['handoff', 'gateway']);
    expect(h.sendSystem.mock.calls[0][0]).toMatchObject({
      groupId: 'g1',
      kind: 'status_update',
      key: 'funding:f1:2',
      text: expect.stringContaining(
        'Hi Asha, your *Wio Bank* business account is approved'
      ),
    });
    expect(finishes()).toEqual([
      {
        p_id: 'f1',
        p_claimed_at: base.claimed_at,
        p_outcome: 'sent',
        p_reason: null,
        p_via: 'group',
      },
    ]);
    expect(rpcs[0].args).toEqual({ p_now: NOW.toISOString() });
  });

  it.each<[string, () => unknown, string, string | null, string | null]>([
    [
      'sent but not recorded',
      throws(new SubmissionGroupSentNotRecordedError('m1', 'w1', null)),
      'sent',
      null,
      'group',
    ],
    [
      'an unclear answer',
      throws(new SubmissionGroupSendUnconfirmedError('m1', new TypeError('x'))),
      'unconfirmed',
      'typeerror',
      'group',
    ],
    [
      'a duplicate that was sent',
      () => ({ status: 'duplicate', messageId: 'm1', sendStatus: 'sent' }),
      'sent',
      null,
      'group',
    ],
    [
      'a duplicate still pending',
      () => ({ status: 'duplicate', messageId: 'm1', sendStatus: 'pending' }),
      'unconfirmed',
      'duplicate',
      'group',
    ],
    [
      'a refusal',
      () => ({ status: 'refused', code: 'NUMBER_REMOVED' }),
      'held',
      'number_removed',
      null,
    ],
    [
      'a customer who opted out',
      () => ({ status: 'blocked', reason: 'opted_out' }),
      'failed',
      'opted_out',
      null,
    ],
    [
      'a gateway that refused',
      throws(new SubmissionGroupSystemNotSentError('m1', new Error('403'))),
      'held',
      'not_sent',
      null,
    ],
    [
      'another error after the hand-off',
      throws(new Error('boom')),
      'unconfirmed',
      'error',
      'group',
    ],
  ])('records %s', async (_name, answer, outcome, reason, via) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.sendSystem.mockImplementation(gateway(answer));
    await run();
    log.mockRestore();
    expect(h.sendSystem).toHaveBeenCalledTimes(1);
    expect(finishes()).toEqual([
      expect.objectContaining({
        p_outcome: outcome,
        p_reason: reason,
        p_via: via,
      }),
    ]);
  });

  it('sends and finishes nothing when the case has changed', async () => {
    handoff = { data: false, error: null };
    claims = [group(), chat('f2')];
    expect(await run()).toEqual({ sent: 0, held: 2, failed: 0 });
    expect(order).toEqual(['handoff', 'handoff']);
    expect(finishes()).toEqual([]);
    expect(inserted).toEqual([]);
  });

  it('holds when the hand-off itself fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    handoff = { data: null, error: { code: '57014' } };
    claims = [group(), chat('f2')];
    expect(await run()).toEqual({ sent: 0, held: 2, failed: 0 });
    log.mockRestore();
    expect(order).toEqual(['handoff', 'handoff']);
    expect(finishes().map((f) => [f.p_outcome, f.p_reason])).toEqual([
      ['held', 'not_sent'],
      ['held', 'not_sent'],
    ]);
  });

  it.each([
    ['down', [{ ...CHANNEL, status: 'disconnected' }]],
    ['gone', []],
  ])('stores nothing in the group while its number is %s', async (_n, all) => {
    h.loadChannels.mockResolvedValue(all);
    expect(await run()).toEqual({ sent: 0, held: 1, failed: 0 });
    expect(h.sendSystem).not.toHaveBeenCalled();
    expect(finishes()[0]).toMatchObject({
      p_outcome: 'held',
      p_reason: 'number_disconnected',
    });
  });
});

describe('runFundingMessages, whichever way', () => {
  it.each([
    ['personal_number', { isPersonal: true }],
    ['automation_number', { automationOnly: true }],
  ])('never uses a %s for a customer', async (reason, over) => {
    h.loadChannels.mockResolvedValue([{ ...CHANNEL, ...over }]);
    claims = [group(), chat('f2')];
    expect(await run()).toEqual({ sent: 0, held: 0, failed: 2 });
    expect(order).toEqual([]);
    expect(h.sendSystem).not.toHaveBeenCalled();
    expect(finishes().map((f) => f.p_reason)).toEqual([reason, reason]);
  });

  it('gives up for now when the gateway refused the third try of the day', async () => {
    h.sendSystem.mockImplementation(
      gateway(throws(new SubmissionGroupSystemNotSentError('m1', null)))
    );
    h.definite = true;
    h.sendText.mockRejectedValue(new Error('403'));
    claims = [2, 3].flatMap((attempt) => [
      { ...group(), attempt },
      { ...chat('f2'), attempt },
    ]);
    expect(await run()).toEqual({ sent: 0, held: 2, failed: 2 });
    expect(finishes().map((f) => [f.p_id, f.p_outcome])).toEqual([
      ['f1', 'held'],
      ['f2', 'held'],
      ['f1', 'failed'],
      ['f2', 'failed'],
    ]);
    // Never handed over: the number is down, and may be back tomorrow.
    h.loadChannels.mockResolvedValue([{ ...CHANNEL, status: 'disconnected' }]);
    claims = [{ ...group(), attempt: 3 }];
    expect(await run()).toEqual({ sent: 0, held: 1, failed: 0 });
  });

  it('waits five seconds after a message that went out, not after a held one', async () => {
    claims = [group('f1'), group('f2'), chat('f3')];
    await run();
    expect(sleep.mock.calls).toEqual([[5_000], [5_000]]);
    sleep.mockClear();
    h.loadChannels.mockResolvedValue([]);
    claims = [group('f1'), group('f2')];
    await run();
    expect(sleep).not.toHaveBeenCalled();
  });

  it('stops claiming once its time is up', async () => {
    claims = [group('f1'), group('f2')];
    h.sendSystem.mockImplementation(
      gateway(() => {
        clock = new Date(NOW.getTime() + 5 * 60_000);
        return { status: 'sent', messageId: 'm1', waMessageId: 'w1' };
      })
    );
    expect(await run()).toEqual({ sent: 1, held: 0, failed: 0 });
    expect(claims).toHaveLength(1);
  });

  it('goes on after a claim that broke, logging ids and codes only', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.loadChannels.mockRejectedValueOnce(new Error('Asha +971501234567'));
    finishError = { code: '57014', message: 'Alpha LLC' };
    claims = [group('f1'), group('f2')];
    expect(await run()).toEqual({ sent: 1, held: 1, failed: 0 });
    const logged = JSON.stringify(log.mock.calls);
    log.mockRestore();
    expect(finishes().map((f) => [f.p_id, f.p_outcome, f.p_reason])).toEqual([
      ['f1', 'held', 'error'],
      ['f2', 'sent', null],
    ]);
    expect(logged).toContain('f1');
    expect(logged).toContain('57014');
    expect(logged).not.toMatch(/Asha|Alpha|97150/);
  });

  it('throws when the claim fails', async () => {
    const broken = {
      rpc: async () => ({ data: null, error: { message: 'down' } }),
    } as never;
    await expect(runFundingMessages(broken)).rejects.toThrow('down');
  });
});

describe('runFundingMessages, into the company chat', () => {
  beforeEach(() => {
    claims = [chat()];
  });

  it('sends the text as a bot message, the hand-off last', async () => {
    expect(await run()).toEqual({ sent: 1, held: 0, failed: 0 });
    expect(order).toEqual(['handoff', 'gateway']);
    expect(inserted).toEqual([
      expect.objectContaining({
        conversation_id: 'v1',
        sender_type: 'bot',
        content_text: expect.stringContaining('Hi Asha'),
      }),
    ]);
    expect(finishes()[0]).toMatchObject({ p_outcome: 'sent', p_via: 'text' });
  });

  it('never sends again after an unclear answer, and holds a refusal', async () => {
    h.sendText.mockRejectedValue(new TypeError('timed out'));
    await run();
    expect(h.sendText).toHaveBeenCalledTimes(1);
    expect(finishes()[0]).toMatchObject({
      p_outcome: 'unconfirmed',
      p_reason: 'typeerror',
      p_via: 'text',
    });
    h.definite = true;
    claims = [chat('f2')];
    expect(await run()).toEqual({ sent: 0, held: 1, failed: 0 });
    expect(finishes()[1]).toMatchObject({
      p_outcome: 'held',
      p_reason: 'typeerror',
      p_via: null,
    });
  });

  it.each([
    ['opted_out', { opted_out_at: '2026-12-17T05:59:00Z' }],
    ['invalid_number', { phone: 'none' }],
  ])('fails a refusal no other try can change: %s', async (reason, over) => {
    rows.contacts = { ...(rows.contacts as object), ...over };
    expect(await run()).toEqual({ sent: 0, held: 0, failed: 1 });
    expect(order).toEqual([]);
    expect(finishes()[0]).toMatchObject({
      p_outcome: 'failed',
      p_reason: reason,
    });
  });

  it('uses the template outside the window on Meta', async () => {
    h.loadChannels.mockResolvedValue([{ ...CHANNEL, provider: 'meta' }]);
    await run();
    expect(h.sendTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        bodyParams: ['Asha', 'Wio Bank business account'],
      })
    );
    expect(finishes()[0]).toMatchObject({
      p_outcome: 'sent',
      p_via: 'template',
    });
  });

  it.each([
    ['none is chosen', { template_name: null, template_language: null }, {}],
    ['it is not approved', {}, { status: 'PENDING' }],
    ['it wants a third value', {}, { body_text: '{{1}} {{2}} {{3}}' }],
  ])('holds on Meta outside the window when %s', async (_n, over, row) => {
    h.loadChannels.mockResolvedValue([{ ...CHANNEL, provider: 'meta' }]);
    h.template = { ...h.template, ...row };
    claims = [{ ...chat(), ...over }];
    expect(await run()).toEqual({ sent: 0, held: 1, failed: 0 });
    expect(order).toEqual([]);
    expect(finishes()[0]).toMatchObject({
      p_outcome: 'held',
      p_reason: 'awaiting_template',
    });
  });
});
