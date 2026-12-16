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
