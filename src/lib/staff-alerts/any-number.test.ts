import { describe, expect, it, vi } from 'vitest';

import type { WhatsAppChannel } from '@/lib/whatsapp/channels';

import { sendFromAnyNumber, type AnyNumberRequest } from './any-number';
import type {
  StaffAlertSendOutcome,
  StaffAlertSendRequest,
  StaffAlertTemplate,
} from './send';
import type { StaffAlertVars } from './types';

const channel = (
  id: string,
  over: Partial<WhatsAppChannel> = {}
): WhatsAppChannel =>
  ({
    id,
    accountId: 'acc',
    provider: 'whapi',
    label: `Phone ${id}`,
    status: 'connected',
    isPersonal: false,
    createdAt: `2026-01-0${id}`,
    ...over,
  }) as WhatsAppChannel;
const fail = (
  error: string,
  outcome: 'failed' | 'skipped' | 'retry' = 'failed'
): StaffAlertSendOutcome => ({ outcome, text: null, error });
const template = {
  id: 't1',
  account_id: 'acc',
  status: 'APPROVED',
  category: 'Utility',
  body_text: 'Hello {{1}}, please call.',
} as StaffAlertTemplate;

async function run(
  over: Partial<AnyNumberRequest>,
  answers: Record<string, StaffAlertSendOutcome | Error> = {},
  req: Partial<AnyNumberRequest['req']> = {}
) {
  const asked: StaffAlertSendRequest[] = [];
  const result = await sendFromAnyNumber({
    wanted: channel('1'),
    channels: [channel('3'), channel('2'), channel('1')],
    send: async (r) => {
      asked.push(r);
      const a = answers[r.channel?.id ?? 'none'];
      if (a instanceof Error) throw a;
      return a ?? { outcome: 'sent', text: r.messageText, messageId: 'm' };
    },
    ...over,
    req: {
      accountId: 'acc',
      template: null,
      phone: '971500000001',
      messageText: 'Hi {name}',
      templateParams: [],
      vars: { name: 'Sara {rule}' } as StaffAlertVars,
      idempotencyKey: 'k',
      ...req,
    },
  });
  return { ...result, asked, ids: asked.map((a) => a.channel?.id ?? null) };
}

describe('sendFromAnyNumber', () => {
  it('asks the wanted number alone while it can send', async () => {
    const r = await run({});
    expect(r.ids).toEqual(['1']);
    expect(r.asked[0].idempotencyKey).toBe('k');
    expect(r.from).toEqual({ id: '1', name: 'Phone 1' });
  });

  it('goes on in connection order, each with a key of its own', async () => {
    const r = await run(
      {},
      {
        '1': fail('number_disconnected'),
        '2': fail('number_daily_limit', 'skipped'),
      }
    );
    expect(r.outcome.outcome).toBe('sent');
    expect(r.asked.map((a) => a.idempotencyKey)).toEqual(['k', 'k:2', 'k:3']);
    expect(r.from).toEqual({ id: '3', name: 'Phone 3' });
  });

  it('never uses a Meta, personal or disconnected number instead', async () => {
    const r = await run(
      {
        channels: [
          channel('2', { provider: 'meta' }),
          channel('3', { isPersonal: true }),
          channel('4', { status: 'disconnected' }),
        ],
      },
      { '1': fail('number_disconnected') }
    );
    expect(r.ids).toEqual(['1']);
    expect(r.outcome).toEqual(fail('number_disconnected'));
  });

  it.each([
    fail('channel_unusable'),
    fail('template_missing: not approved'),
    fail('uncertain: timeout'),
    fail('gateway_unavailable: 503', 'retry'),
    fail('gateway_refused: rate limit', 'retry'),
  ])('leaves the wanted number its answer %j', async (answer) => {
    const r = await run({}, { '1': answer });
    expect(r.ids).toEqual(['1']);
    expect(r.outcome).toEqual(answer);
  });

  it('a wanted number that is gone stays final', async () => {
    const r = await run({ wanted: null }, { none: fail('no_channel') });
    expect(r.ids).toEqual([null]);
    expect(r.outcome).toEqual(fail('no_channel'));
  });

  it.each([
    ['a 503', fail('gateway_unavailable: 503', 'retry'), 'uncertain: 503'],
    ['a throw', new Error('boom'), 'uncertain: boom'],
  ])('%s from a stand-in is final and uncertain', async (_n, answer, error) => {
    const r = await run({}, { '1': fail('number_disconnected'), '2': answer });
    expect(r.ids).toEqual(['1', '2']);
    expect(r.outcome).toEqual(fail(error));
  });

  it('goes past a rate-limited stand-in, and keeps the first reason', async () => {
    const r = await run(
      {},
      {
        '1': fail('number_disconnected'),
        '2': fail('gateway_refused: rate limit', 'retry'),
        '3': fail('gateway_refused'),
      }
    );
    expect(r.ids).toEqual(['1', '2', '3']);
    expect(r.outcome).toEqual(fail('number_disconnected'));
    expect(r.from?.id).toBe('1');
  });

  it("says the Meta template's own words from a phone", async () => {
    const meta = channel('1', { provider: 'meta' });
    const down = { '1': fail('number_disconnected') };
    const r = await run({ wanted: meta }, down, {
      template,
      templateParams: ['name'],
      messageText: '',
    });
    expect(r.asked[1]).toMatchObject({
      messageText: 'Hello Sara {rule}, please call.',
      template: null,
    });
    // The text is ready: the sender must not fill in "{rule}".
    expect(r.asked[1].vars.rule).toBe('{rule}');
    for (const t of [
      null,
      { ...template, account_id: 'other' },
      { ...template, status: 'PENDING' } as StaffAlertTemplate,
    ])
      expect((await run({ wanted: meta }, down, { template: t })).ids).toEqual([
        '1',
      ]);
  });

  it('stops where the run says so, with its outcome', async () => {
    const stop = fail('gateway_unavailable: out of time', 'retry');
    const before = vi.fn(async (c: WhatsAppChannel) =>
      c.id === '2' ? stop : null
    );
    const r = await run({ before }, { '1': fail('number_disconnected') });
    expect(r.ids).toEqual(['1']);
    expect(r.outcome).toBe(stop);
  });
});

describe('with a number for automatic messages (443)', () => {
  const auto = (over: Partial<WhatsAppChannel> = {}, fallback = false) => ({
    channel: channel('auto', { provider: 'openwa', ...over }),
    fallback,
  });

  it.each([
    ['the rule has a number', { wanted: channel('1') }],
    ['its number is gone', { wanted: null }],
    ['none is chosen', { wanted: 'any' as const }],
  ])('it alone sends, when %s', async (_name, over) => {
    const r = await run({ ...over, automation: auto() });
    expect(r.ids).toEqual(['auto']);
    expect(r.asked[0].idempotencyKey).toBe('k');
    expect(r.from).toEqual({ id: 'auto', name: 'Phone auto' });
  });

  it('a Meta rule sends the words of its template from it', async () => {
    const meta = channel('1', { provider: 'meta' });
    const said = {
      template,
      templateParams: ['name' as const],
      messageText: '',
    };
    for (const wanted of [meta, null]) {
      const r = await run({ wanted, automation: auto() }, {}, said);
      expect(r.asked[0]).toMatchObject({
        messageText: 'Hello Sara {rule}, please call.',
        template: null,
      });
      expect(r.asked[0].vars.rule).toBe('{rule}');
    }
    const gone = await run({ wanted: meta, automation: auto() });
    expect(gone.ids).toEqual([]);
    expect(gone.outcome).toEqual(fail('template_missing'));
  });

  it.each([
    fail('number_disconnected'),
    fail('gateway_refused'),
    fail('uncertain: timeout'),
    fail('gateway_unavailable: 503', 'retry'),
  ])('keeps %j to itself unless another number may send', async (answer) => {
    const r = await run({ automation: auto() }, { auto: answer });
    expect(r.ids).toEqual(['auto']);
    expect(r.outcome).toEqual(answer);
  });

  describe('when another number may send', () => {
    const down = fail('number_disconnected');

    it("asks the rule's own first, as without it", async () => {
      const r = await run({ automation: auto({}, true) }, { auto: down });
      expect(r.ids).toEqual(['auto', '1']);
      expect(r.asked.map((a) => a.idempotencyKey)).toEqual(['k', 'k:other']);
      expect(r.from?.id).toBe('1');
    });

    it('sends a Meta rule from Meta, with its template', async () => {
      const r = await run(
        {
          wanted: channel('1', { provider: 'meta' }),
          automation: auto({}, true),
        },
        { auto: down },
        { template, templateParams: ['name'], messageText: '' }
      );
      expect(r.asked[1]).toMatchObject({ template, messageText: '' });
    });

    it('goes on to any company number when that one is gone or down', async () => {
      const answers = { auto: down, '1': down };
      for (const wanted of [null, 'any' as const])
        expect(
          (await run({ wanted, automation: auto({}, true) }, answers)).ids
        ).toEqual(['auto', '1', '2']);
    });

    it.each([
      fail('uncertain: timeout'),
      fail('gateway_unavailable: 503', 'retry'),
      fail('gateway_refused: rate limit', 'retry'),
    ])('never after %j: it may have gone out, or goes out later', async (a) => {
      const r = await run({ automation: auto({}, true) }, { auto: a });
      expect(r.ids).toEqual(['auto']);
      expect(r.outcome).toEqual(a);
    });

    it('a 503 from the other number is final: a retry starts here again', async () => {
      const r = await run(
        { automation: auto({}, true) },
        { auto: down, '1': fail('gateway_unavailable: 503', 'retry') }
      );
      expect(r.ids).toEqual(['auto', '1']);
      expect(r.outcome).toEqual(fail('uncertain: 503'));
    });

    it('keeps its own reason when no other number can send', async () => {
      const r = await run(
        { wanted: null, channels: [], automation: auto({}, true) },
        { auto: fail('gateway_refused: no WhatsApp') }
      );
      expect(r.outcome).toEqual(fail('gateway_refused: no WhatsApp'));
      expect(r.from?.id).toBe('auto');
    });
  });
});
