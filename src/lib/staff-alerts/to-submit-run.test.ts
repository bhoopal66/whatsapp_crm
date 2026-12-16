import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  AutomationNumber,
  WhatsAppChannel,
} from '@/lib/whatsapp/channels';

import type { StaffAlertSendOutcome, StaffAlertSendRequest } from './send';
import type { ToSubmitSummaryCase } from './to-submit-message';
import { runToSubmitAlerts, type ToSubmitClaim } from './to-submit-run';

const NOW = new Date('2026-12-16T06:00:00Z');
const claim = (id: string): ToSubmitClaim => ({
  send_id: id,
  account_id: 'acc',
  automation: 'to_submit_coordinators',
  over: 24,
  full_name: 'Kabita Bista',
  phone: '971500000001',
  cases: [aCase('k1', { company: 'Alpha {name} LLC' })],
  text: null,
});
const aCase = (
  id: string,
  over: Partial<ToSubmitSummaryCase> = {}
): ToSubmitSummaryCase => ({
  id,
  ref: 'SUB-26-00482',
  company: `Company ${id} with a name that takes its share of the line`,
  contact: null,
  bank: 'WIO',
  since: '2026-12-01T06:00:00Z',
  open: 'group',
  ...over,
});
const channel = (over: Partial<WhatsAppChannel>): WhatsAppChannel =>
  ({
    id: 'c1',
    accountId: 'acc',
    provider: 'whapi',
    label: 'freeform 2',
    phoneNumberId: '97150',
    status: 'connected',
    isPersonal: false,
    createdAt: '2026-01-02',
    ...over,
  }) as WhatsAppChannel;
const refused = (error: string): StaffAlertSendOutcome => ({
  outcome: error === 'number_daily_limit' ? 'skipped' : 'failed',
  text: null,
  error,
});

let claims: ToSubmitClaim[];
let channels: WhatsAppChannel[];
let automation: AutomationNumber | null;
/** What each number answers, by channel id; sent unless said. */
let answers: Record<string, StaffAlertSendOutcome | Error>;
let calls: Array<{ fn: string; args: Record<string, unknown> }>;
let asked: StaffAlertSendRequest[];
let clock: Date;

const admin = {
  rpc: async (fn: string, args: Record<string, unknown>) => {
    calls.push({ fn, args });
    return {
      data:
        fn === 'staff_alert_to_submit_claim' ? (claims.shift() ?? null) : 'ok',
      error: null,
    };
  },
} as unknown as SupabaseClient;
const deps = {
  now: () => clock,
  sleep: vi.fn(async () => {}),
  loadChannels: async () => channels,
  loadAutomation: async () => automation,
  send: async (req: StaffAlertSendRequest) => {
    asked.push(req);
    const a = answers[req.channel!.id];
    if (a instanceof Error) throw a;
    return (
      a ?? { outcome: 'sent' as const, text: req.messageText, messageId: 'm1' }
    );
  },
  appUrl: 'https://crm.example',
};
const run = (now: Parameters<typeof runToSubmitAlerts>[1] = null) =>
  runToSubmitAlerts(admin, now, deps);
const finishes = () =>
  calls.filter((c) => c.fn === 'staff_alert_finish').map((c) => c.args);
/** What the chats were told, after the outcome was recorded. */
const noted = () =>
  calls.filter((c) => c.fn === 'staff_alert_to_submit_sent').map((c) => c.args);

beforeEach(() => {
  claims = [claim('s1')];
  channels = [channel({})];
  automation = null;
  answers = {};
  calls = [];
  asked = [];
  clock = NOW;
  deps.sleep.mockClear();
});

describe('runToSubmitAlerts', () => {
  it('sends each summary once and records it without a customer', async () => {
    claims = [claim('s1'), claim('s2')];
    expect(await run()).toEqual({ sent: 2, failed: 0 });
    expect(asked).toHaveLength(2);
    expect(asked[0].phone).toBe('971500000001');
    expect(asked[0].messageText).toContain('Alpha {name} LLC: 15 days');
    // Each workspace counts its own cases: the link names this one.
    expect(asked[0].messageText).toMatch(
      new RegExp(
        `https://crm\\.example/go/26-482-${claim('s1').account_id.slice(0, 6)}\\n?`
      )
    );
    expect(asked[0].vars.name).toBe('{name}');
    expect(deps.sleep).toHaveBeenCalledTimes(1);
    expect(finishes()[0]).toMatchObject({
      p_send_id: 's1',
      p_outcome: 'sent',
      p_message_text: 'Summary of 1 case: WIO 1. Sent from freeform 2.',
      p_provider_message_id: 'm1',
      p_error: null,
    });
    // One moment for the whole run, so a summary is not handed out twice.
    clock = new Date(NOW.getTime() + 60_000);
    const moments = calls
      .filter((c) => c.fn === 'staff_alert_to_submit_claim')
      .map((c) => c.args);
    expect(moments).toEqual(
      Array(3).fill({
        p_account: null,
        p_requested_by: null,
        p_now: NOW.toISOString(),
      })
    );
  });

  it('asks for one workspace on Send now', async () => {
    await run({ accountId: 'acc', userId: 'boss' });
    expect(calls[0].args).toMatchObject({
      p_account: 'acc',
      p_requested_by: 'boss',
    });
  });

  it('uses connected company numbers only, the oldest first', async () => {
    channels = [
      channel({ id: 'new', createdAt: '2026-03-01' }),
      channel({ id: 'meta', provider: 'meta', createdAt: '2025-01-01' }),
      channel({ id: 'own', isPersonal: true, createdAt: '2025-01-01' }),
      channel({ id: 'down', status: 'disconnected', createdAt: '2025-01-01' }),
      channel({ id: 'old', provider: 'openwa', createdAt: '2026-02-01' }),
    ];
    await run();
    expect(asked.map((a) => a.channel!.id)).toEqual(['old']);
  });

  it('turns to the next number while nothing can have gone out', async () => {
    channels = ['a', 'b', 'c'].map((id) => channel({ id, label: id }));
    answers = {
      a: refused('number_daily_limit'),
      b: refused('gateway_refused: no such session'),
    };
    expect(await run()).toEqual({ sent: 1, failed: 0 });
    expect(asked.map((a) => a.channel!.id)).toEqual(['a', 'b', 'c']);
    expect(new Set(asked.map((a) => a.idempotencyKey)).size).toBe(3);
    expect(finishes()).toHaveLength(1);
    expect(finishes()[0].p_message_text).toContain('Sent from c.');
  });

  it('records the last refusal when every number refused', async () => {
    channels = [channel({ id: 'a' }), channel({ id: 'b' })];
    answers = {
      a: refused('gateway_refused'),
      b: refused('number_daily_limit'),
    };
    expect(await run()).toEqual({ sent: 0, failed: 1 });
    expect(finishes()[0]).toMatchObject({
      p_outcome: 'skipped',
      p_error: 'number_daily_limit',
    });
  });

  it.each<[string, StaffAlertSendOutcome | Error, string]>([
    ['an unclear answer', refused('uncertain: timeout'), 'uncertain: timeout'],
    [
      'a gateway that did not answer',
      { outcome: 'retry', text: 'x', error: 'gateway_unavailable: 503' },
      'uncertain: 503',
    ],
    ['a send that threw', new Error('boom'), 'uncertain: boom'],
  ])('never repeats it after %s', async (_name, answer, error) => {
    channels = [channel({ id: 'a' }), channel({ id: 'b' })];
    answers = { a: answer };
    expect(await run()).toEqual({ sent: 0, failed: 1 });
    expect(asked).toHaveLength(1);
    expect(finishes()).toHaveLength(1);
    expect(finishes()[0]).toMatchObject({
      p_outcome: 'failed',
      p_error: error,
      p_message_text: null,
    });
  });

  it('says the number is not connected when there is none to use', async () => {
    channels = [channel({ status: 'disconnected' })];
    expect(await run()).toEqual({ sent: 0, failed: 1 });
    expect(finishes()[0]).toMatchObject({
      p_outcome: 'failed',
      p_error: 'number_disconnected',
    });
    claims = [claim('s1')];
    calls = [];
    await runToSubmitAlerts(admin, null, {
      ...deps,
      loadChannels: async () => {
        throw new Error('no database');
      },
    });
    expect(finishes()[0].p_error).toBe('number_disconnected: no database');
  });

  it('goes out from the number for automatic messages, and waits with it (443)', async () => {
    automation = {
      channel: channel({ id: 'auto', label: 'Robot', provider: 'openwa' }),
      fallback: false,
    };
    expect(await run()).toEqual({ sent: 1, failed: 0 });
    expect(asked.map((r) => r.channel!.id)).toEqual(['auto']);
    expect(finishes()[0].p_message_text).toContain('Robot');

    claims = [claim('s2')];
    answers = { auto: refused('number_disconnected') };
    expect(await run()).toEqual({ sent: 0, failed: 1 });
    expect(asked.map((r) => r.channel!.id)).toEqual(['auto', 'auto']);

    claims = [claim('s3')];
    automation = { ...automation, fallback: true };
    expect(await run()).toEqual({ sent: 1, failed: 0 });
    expect(asked.map((r) => r.channel!.id).slice(2)).toEqual(['auto', 'c1']);
  });

  it('tells the chats of the cases it named, once the summary is out', async () => {
    await run();
    expect(noted()).toEqual([
      {
        p_send_id: 's1',
        p_cases: [{ id: 'k1', since: '2026-12-01T06:00:00Z' }],
      },
    ]);
    expect(calls.map((c) => c.fn).slice(1, 3)).toEqual([
      'staff_alert_finish',
      'staff_alert_to_submit_sent',
    ]);
    claims = [claim('s2')];
    calls = [];
    answers = { c1: refused('gateway_refused') };
    await run();
    expect(finishes()).toHaveLength(1);
    expect(noted()).toEqual([]);
  });

  it('uses the workspace’s own wording', async () => {
    claims = [{ ...claim('s1'), text: 'Good morning {first_name}\n{cases}' }];
    await run();
    expect(asked[0].messageText).toMatch(/^Good morning Kabita\n\*WIO\* \(1\)/);
  });

  describe('a list too long for one message', () => {
    const long = { ...claim('s1') };
    long.cases = Array.from({ length: 70 }, (_, i) => aCase(`k${i}`));
    const ids = (args: Record<string, unknown>) =>
      (args.p_cases as { id: string }[]).map((c) => c.id);

    it('stays on the number that began it, whichever that was', async () => {
      claims = [long, { ...long, send_id: 's2' }];
      automation = {
        channel: channel({ id: 'auto', provider: 'openwa' }),
        fallback: true,
      };
      channels = [channel({ id: 'a' })];
      const send = deps.send;
      let auto = 0;
      await runToSubmitAlerts(admin, null, {
        ...deps,
        // Down for the first message only.
        send: async (req) =>
          req.channel!.id === 'auto' && auto++ === 0
            ? (asked.push(req), refused('number_disconnected'))
            : send(req),
      });
      expect(asked.map((r) => r.channel!.id)).toEqual([
        'auto',
        'a',
        'a',
        'a',
        'auto',
        'auto',
        'auto',
      ]);
    });

    it('goes out in several from one number, as one summary', async () => {
      claims = [long];
      channels = [channel({ id: 'a' }), channel({ id: 'b', label: 'b' })];
      answers = { a: refused('number_daily_limit') };
      expect(await run()).toEqual({ sent: 1, failed: 0 });
      // b began it, so the rest is not asked of a again.
      expect(asked.map((r) => r.channel!.id)).toEqual(['a', 'b', 'b', 'b']);
      expect(new Set(asked.map((r) => r.idempotencyKey)).size).toBe(4);
      expect(deps.sleep).toHaveBeenCalledTimes(2);
      expect(finishes()).toHaveLength(1);
      expect(finishes()[0].p_message_text).toBe(
        'Summary of 70 cases: WIO 70. Sent from b.'
      );
      expect(ids(noted()[0])).toEqual(long.cases.map((c) => c.id));
    });

    it('is not sent again when a later message fails, and names what went out', async () => {
      claims = [long];
      let n = 0;
      const out = await runToSubmitAlerts(admin, null, {
        ...deps,
        send: async (req) =>
          ++n === 2 ? refused('uncertain: timeout') : deps.send(req),
      });
      expect(out).toEqual({ sent: 1, failed: 0 });
      expect(n).toBe(2);
      const first = ids(noted()[0]);
      expect(first.length).toBeGreaterThan(10);
      expect(first.length).toBeLessThan(70);
      expect(finishes()[0]).toMatchObject({
        p_outcome: 'sent',
        p_error: null,
        p_message_text: `Summary of ${first.length} cases: WIO ${first.length}. Sent from freeform 2. ${70 - first.length} more cases may not have arrived.`,
      });
    });
  });

  it('stops claiming once its time is up', async () => {
    claims = [claim('s1'), claim('s2')];
    const out = await runToSubmitAlerts(admin, null, {
      ...deps,
      send: async (req) => {
        clock = new Date(NOW.getTime() + 5 * 60_000);
        return deps.send(req);
      },
    });
    expect(out).toEqual({ sent: 1, failed: 0 });
    expect(claims).toHaveLength(1);
  });

  it('throws when the claim fails', async () => {
    const broken = {
      rpc: async () => ({ data: null, error: { message: 'down' } }),
    } as unknown as SupabaseClient;
    await expect(runToSubmitAlerts(broken, null, deps)).rejects.toThrow('down');
  });
});
