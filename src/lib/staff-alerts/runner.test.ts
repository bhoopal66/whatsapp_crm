import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import type {
  AutomationNumber,
  WhatsAppChannel,
} from '@/lib/whatsapp/channels';

import {
  runStaffAlerts,
  type ClaimedStaffAlertSend,
  type RunnerDeps,
} from './runner';
import type { StaffAlertSendOutcome, StaffAlertSendRequest } from './send';

const NOW = new Date('2026-12-11T06:30:00Z');

function row(over: Partial<ClaimedStaffAlertSend> = {}): ClaimedStaffAlertSend {
  return {
    send_id: 's1',
    account_id: 'acc-1',
    user_id: 'u1',
    full_name: 'Sara Ali',
    phone: '971501234567',
    observed_count: 0,
    local_date: '2026-12-11',
    attempts: 0,
    rule_id: 'r1',
    rule_name: 'Calls',
    kind: 'calls',
    check_time: '10:30:00',
    count_from: '00:00:00',
    min_count: 1,
    channel_id: 'ch-1',
    message_text: 'Hi {first_name}',
    template_id: null,
    template_params: [],
    ...over,
  };
}

function channel(
  id: string,
  accountId: string,
  provider: WhatsAppChannel['provider'] = 'whapi'
) {
  return {
    id,
    accountId,
    provider,
    status: 'connected',
    isPersonal: false,
  } as WhatsAppChannel;
}

function fakeDb(opts: {
  rows: ClaimedStaffAlertSend[];
  dueError?: boolean;
  sendsError?: boolean;
  finishError?: string;
  templates?: unknown[];
  templateError?: boolean;
  /** What the first try of a row left as its error; unread: 503. */
  firstError?: string | null;
}) {
  const finishes: Record<string, unknown>[] = [];
  const templateReads: unknown[] = [];
  const rpc = vi.fn(async (fn: string, args: Record<string, unknown>) => {
    if (fn === 'staff_alert_claim_due')
      return opts.dueError
        ? { data: null, error: { message: 'boom' } }
        : { data: 2, error: null };
    if (fn === 'staff_alert_claim_sends')
      return opts.sendsError
        ? { data: null, error: { message: 'boom' } }
        : { data: opts.rows, error: null };
    if (fn === 'staff_alert_finish') {
      finishes.push(args);
      if (args.p_send_id === opts.finishError)
        return { data: null, error: { message: 'nope' } };
      return { data: 'ok', error: null };
    }
    throw new Error(`unexpected rpc ${fn}`);
  });
  const from = vi.fn((table: string) => {
    if (table === 'staff_alert_sends')
      return {
        select: () => ({
          in: async (_c: string, ids: string[]) => ({
            data: ids.map((id) => ({
              id,
              error:
                opts.firstError === undefined
                  ? 'gateway_unavailable: 503'
                  : opts.firstError,
            })),
            error: null,
          }),
        }),
      };
    expect(table).toBe('message_templates');
    return {
      select: () => ({
        in: async (_c: string, ids: unknown) => {
          templateReads.push(ids);
          return opts.templateError
            ? { data: null, error: { message: 'down' } }
            : { data: opts.templates ?? [], error: null };
        },
      }),
    };
  });
  return {
    db: { rpc, from } as unknown as SupabaseClient,
    rpc,
    from,
    finishes,
    templateReads,
  };
}

function deps(over: Partial<RunnerDeps> = {}) {
  const sent: StaffAlertSendRequest[] = [];
  const d: RunnerDeps = {
    now: () => NOW,
    sleep: vi.fn(async () => {}),
    loadChannels: vi.fn(async (_db, accountId: string) =>
      [channel('ch-1', 'acc-1'), channel('ch-2', 'acc-2', 'meta')].filter(
        (c) => c.accountId === accountId
      )
    ),
    loadAutomation: vi.fn(async () => null),
    send: vi.fn(
      async (req: StaffAlertSendRequest): Promise<StaffAlertSendOutcome> => {
        sent.push(req);
        return { outcome: 'sent', text: 'Hi', messageId: `wa-${sent.length}` };
      }
    ),
    ...over,
  };
  return { d, sent };
}

describe('runStaffAlerts', () => {
  it('claims due rules, then sends, and finishes each send', async () => {
    const f = fakeDb({ rows: [row()] });
    const { d, sent } = deps();
    expect(await runStaffAlerts(f.db, d)).toEqual({
      queued: 2,
      sent: 1,
      failed: 0,
      skipped: 0,
      retried: 0,
    });
    expect(f.rpc.mock.calls.map((c) => c[0])).toEqual([
      'staff_alert_claim_due',
      'staff_alert_claim_sends',
      'staff_alert_finish',
    ]);
    expect(f.rpc.mock.calls[1][1]).toEqual({
      p_limit: 20,
      p_now: NOW.toISOString(),
    });
    expect(sent[0]).toMatchObject({
      accountId: 'acc-1',
      phone: '971501234567',
      idempotencyKey: 'staff-alert:s1',
      vars: expect.objectContaining({
        first_name: 'Sara',
        time: '10:30',
        date: '11/12/2026',
      }),
    });
    expect(f.finishes[0]).toEqual({
      p_send_id: 's1',
      p_outcome: 'sent',
      p_message_text: 'Hi',
      p_provider_message_id: 'wa-1',
      p_error: null,
      p_retry_at: null,
    });
  });

  it('a failed claim throws', async () => {
    await expect(
      runStaffAlerts(fakeDb({ rows: [], dueError: true }).db, deps().d)
    ).rejects.toThrow(/claim_due/);
    await expect(
      runStaffAlerts(fakeDb({ rows: [], sendsError: true }).db, deps().d)
    ).rejects.toThrow(/claim_sends/);
  });

  it('loads channels once per account and templates once', async () => {
    const rows = [
      row({ send_id: 'a', template_id: null }),
      row({
        send_id: 'b',
        account_id: 'acc-2',
        channel_id: 'ch-2',
        template_id: 'tpl-1',
        template_params: ['name'],
      }),
      row({ send_id: 'c' }),
      row({
        send_id: 'd',
        account_id: 'acc-2',
        channel_id: 'ch-2',
        template_id: 'tpl-1',
      }),
    ];
    const f = fakeDb({
      rows,
      templates: [{ id: 'tpl-1', account_id: 'acc-2' }],
    });
    const { d, sent } = deps();
    await runStaffAlerts(f.db, d);
    expect(d.loadChannels).toHaveBeenCalledTimes(2);
    expect(f.templateReads).toEqual([['tpl-1']]);
    expect(sent.map((s) => s.accountId)).toEqual([
      'acc-1',
      'acc-1',
      'acc-2',
      'acc-2',
    ]);
    expect(sent[2].template).toMatchObject({ id: 'tpl-1' });
    expect(sent[2].templateParams).toEqual(['name']);
  });

  it('waits between two sends on one linked-device number only', async () => {
    const rows = [
      row({ send_id: 'a' }),
      row({ send_id: 'b' }),
      row({ send_id: 'm1', account_id: 'acc-2', channel_id: 'ch-2' }),
      row({ send_id: 'm2', account_id: 'acc-2', channel_id: 'ch-2' }),
    ];
    const { d } = deps();
    await runStaffAlerts(fakeDb({ rows }).db, d);
    expect(d.sleep).toHaveBeenCalledTimes(1);
    expect(d.sleep).toHaveBeenCalledWith(1000);
  });

  it('a retry is requeued two minutes on', async () => {
    const f = fakeDb({ rows: [row()] });
    const { d } = deps({
      send: async () => ({
        outcome: 'retry',
        text: 'Hi',
        error: 'gateway_unavailable: down',
      }),
    });
    expect(await runStaffAlerts(f.db, d)).toMatchObject({ retried: 1 });
    expect(f.finishes[0]).toMatchObject({
      p_outcome: 'retry',
      p_error: 'gateway_unavailable: down',
      p_provider_message_id: null,
      p_retry_at: new Date(NOW.getTime() + 120_000).toISOString(),
    });
  });

  it('one failure never stops the others', async () => {
    const rows = [
      row({ send_id: 'a' }),
      row({ send_id: 'b' }),
      row({ send_id: 'c' }),
    ];
    const f = fakeDb({ rows, finishError: 'a' });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let n = 0;
    const { d } = deps({
      send: async () => {
        n += 1;
        if (n === 2) throw new Error('kaboom');
        return { outcome: 'skipped', text: null, error: 'number_daily_limit' };
      },
    });
    expect(await runStaffAlerts(f.db, d)).toMatchObject({
      skipped: 2,
      failed: 1,
    });
    expect(f.finishes.map((x) => [x.p_send_id, x.p_outcome])).toEqual([
      ['a', 'skipped'],
      ['b', 'failed'],
      ['c', 'skipped'],
    ]);
    expect(f.finishes[1].p_error).toMatch(/^uncertain: /);
    expect(error).toHaveBeenCalledWith(
      '[staff-alerts] could not record send',
      'a',
      'nope'
    );
    error.mockRestore();
  });

  it('an account whose channels will not load retries its rows: nothing was sent', async () => {
    const rows = [
      row({ send_id: 'a' }),
      row({ send_id: 'b', account_id: 'acc-2', channel_id: 'ch-2' }),
    ];
    const f = fakeDb({ rows });
    const { d } = deps({
      loadChannels: vi.fn(async (_db, accountId: string) => {
        if (accountId === 'acc-1')
          throw new Error('Could not load WhatsApp channels.');
        return [channel('ch-2', 'acc-2', 'meta')];
      }),
    });
    expect(await runStaffAlerts(f.db, d)).toMatchObject({
      retried: 1,
      failed: 0,
      sent: 1,
    });
    expect(f.finishes[0]).toMatchObject({
      p_send_id: 'a',
      p_outcome: 'retry',
      p_error: 'channel_unusable: Could not load WhatsApp channels.',
    });
  });

  it('stops sending after five minutes and hands the untried rows back at once', async () => {
    const rows = [
      row({ send_id: 'a' }),
      row({ send_id: 'b' }),
      row({ send_id: 'c' }),
      row({ send_id: 'd', account_id: 'acc-2', channel_id: 'ch-2' }),
    ];
    const f = fakeDb({ rows });
    let clock = NOW.getTime();
    const { d, sent } = deps({ now: () => new Date(clock) });
    const send = d.send;
    // Each send takes three minutes: 'c' would start at minute six.
    d.send = async (req) => {
      const o = await send(req);
      clock += 3 * 60_000;
      return o;
    };
    expect(await runStaffAlerts(f.db, d)).toMatchObject({
      sent: 2,
      retried: 2,
      failed: 0,
    });
    expect(sent.map((s) => s.idempotencyKey)).toEqual([
      'staff-alert:a',
      'staff-alert:b',
    ]);
    expect(d.loadChannels).toHaveBeenCalledTimes(1);
    const sixMinutes = new Date(NOW.getTime() + 6 * 60_000).toISOString();
    for (const id of ['c', 'd']) {
      expect(f.finishes.find((x) => x.p_send_id === id)).toEqual({
        p_send_id: id,
        p_outcome: 'retry',
        p_message_text: null,
        p_provider_message_id: null,
        p_error: expect.stringMatching(
          /^gateway_unavailable: .*ran out of time/
        ),
        p_retry_at: sixMinutes,
      });
    }
  });

  it('checks the time again after the pause between two sends', async () => {
    const rows = [row({ send_id: 'a' }), row({ send_id: 'b' })];
    const f = fakeDb({ rows });
    let clock = NOW.getTime();
    const { d, sent } = deps({
      now: () => new Date(clock),
      sleep: vi.fn(async () => {
        clock += 5 * 60_000;
      }),
    });
    expect(await runStaffAlerts(f.db, d)).toMatchObject({
      sent: 1,
      retried: 1,
    });
    expect(sent).toHaveLength(1);
    expect(f.finishes[1]).toMatchObject({ p_send_id: 'b', p_outcome: 'retry' });
  });

  it('a number that is gone fails channel_unusable; no number at all reaches the sender', async () => {
    const rows = [
      row({ send_id: 'a', channel_id: 'ch-9' }),
      row({ send_id: 'b', channel_id: null }),
    ];
    const f = fakeDb({ rows });
    const { d, sent } = deps();
    await runStaffAlerts(f.db, d);
    expect(f.finishes[0]).toMatchObject({
      p_outcome: 'failed',
      p_error: 'channel_unusable: the number is gone',
    });
    expect(sent).toHaveLength(1);
    expect(sent[0].channel).toBeNull();
  });

  it('templates that cannot be read retry the rows that need one', async () => {
    const rows = [
      row({
        send_id: 'a',
        channel_id: 'ch-2',
        account_id: 'acc-2',
        template_id: 'tpl-1',
      }),
      row({ send_id: 'b' }),
    ];
    const f = fakeDb({ rows, templateError: true });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { d, sent } = deps();
    expect(await runStaffAlerts(f.db, d)).toMatchObject({
      retried: 1,
      sent: 1,
    });
    expect(sent.map((s) => s.idempotencyKey)).toEqual(['staff-alert:b']);
    error.mockRestore();
  });

  describe('with a number for automatic messages (443)', () => {
    const auto = (over: Partial<AutomationNumber> = {}): AutomationNumber => ({
      channel: channel('auto', 'acc-1', 'openwa'),
      fallback: false,
      ...over,
    });
    const asks = (automation: AutomationNumber, rows = [row()]) => {
      const asked: string[] = [];
      const f = fakeDb({ rows });
      const { d } = deps({
        loadAutomation: async (_db, accountId) =>
          accountId === 'acc-1' ? automation : null,
        send: async (req) => {
          asked.push(req.channel?.id ?? 'none');
          return req.channel?.status === 'connected'
            ? { outcome: 'sent', text: 'Hi', messageId: 'wa' }
            : { outcome: 'failed', text: null, error: 'number_disconnected' };
        },
      });
      return { f, asked, run: () => runStaffAlerts(f.db, d) };
    };
    const off = {
      ...channel('auto', 'acc-1', 'openwa'),
      status: 'disconnected',
    };

    it("sends every rule's message from it, each workspace its own", async () => {
      const { asked, run } = asks(auto(), [
        row({ send_id: 'a' }),
        // This rule's own number is gone: nothing is lost with it.
        row({ send_id: 'b', channel_id: 'removed' }),
        row({
          send_id: 'c',
          account_id: 'acc-2',
          channel_id: 'ch-2',
          template_id: null,
        }),
      ]);
      await run();
      expect(asked).toEqual(['auto', 'auto', 'ch-2']);
    });

    it('sends nothing from another number while it is disconnected', async () => {
      const { f, asked, run } = asks(auto({ channel: off }));
      await run();
      expect(asked).toEqual(['auto']);
      expect(f.finishes[0]).toMatchObject({
        p_outcome: 'failed',
        p_error: 'number_disconnected',
      });
    });

    it('lets the other numbers send when the workspace allows it, on a first try only', async () => {
      const first = asks(auto({ channel: off, fallback: true }));
      await first.run();
      expect(first.asked).toEqual(['auto', 'ch-1']);
      // An earlier try may have gone out from it.
      const later = asks(auto({ channel: off, fallback: true }), [
        row({ attempts: 2 }),
      ]);
      await later.run();
      expect(later.asked).toEqual(['auto']);
    });

    it('a lookup that fails sends nothing and tries again', async () => {
      const f = fakeDb({ rows: [row()] });
      const { d, sent } = deps({
        loadAutomation: async () => {
          throw new Error('down');
        },
      });
      expect(await runStaffAlerts(f.db, d)).toMatchObject({
        retried: 1,
        sent: 0,
      });
      expect(sent).toHaveLength(0);
    });
  });

  describe('while the number is disconnected', () => {
    const down = { ...channel('ch-1', 'acc-1'), status: 'disconnected' };
    const standIn = channel('ch-3', 'acc-1', 'openwa');
    const setup = (over: Partial<RunnerDeps> = {}) => {
      const asked: StaffAlertSendRequest[] = [];
      const { d } = deps({
        loadChannels: async () => [down, standIn],
        send: async (req) => {
          asked.push(req);
          return req.channel?.status === 'connected'
            ? { outcome: 'sent', text: 'Hi', messageId: 'wa' }
            : { outcome: 'failed', text: null, error: 'number_disconnected' };
        },
        ...over,
      });
      return { d, asked };
    };

    it('sends from another one, with a pause between two sends on it', async () => {
      const rows = [row({ send_id: 'a' }), row({ send_id: 'b' })];
      const { d, asked } = setup();
      expect(await runStaffAlerts(fakeDb({ rows }).db, d)).toMatchObject({
        sent: 2,
        failed: 0,
      });
      expect(asked.map((s) => s.idempotencyKey)).toEqual([
        'staff-alert:a',
        'staff-alert:a:ch-3',
        'staff-alert:b',
        'staff-alert:b:ch-3',
      ]);
      expect(d.sleep).toHaveBeenCalledTimes(1);
    });

    it('a later attempt stays on its own number: an earlier one may have gone out', async () => {
      const f = fakeDb({ rows: [row({ attempts: 2 })] });
      const { d, asked } = setup();
      await runStaffAlerts(f.db, d);
      expect(asked).toHaveLength(1);
      expect(f.finishes[0]).toMatchObject({
        p_outcome: 'failed',
        p_error: 'number_disconnected',
      });
    });

    it('a second try goes to another number when the first one certainly sent nothing', async () => {
      const tries = async (firstError: string | null, attempts = 2) => {
        const f = fakeDb({ rows: [row({ attempts })], firstError });
        const { d, asked } = setup();
        await runStaffAlerts(f.db, d);
        return asked.length;
      };
      // What a run that ran out of time leaves, word for word.
      const f = fakeDb({ rows: [row()] });
      let clock = NOW.getTime();
      await runStaffAlerts(
        f.db,
        setup({
          now: () => new Date(clock),
          loadChannels: async () => {
            clock += 5 * 60_000;
            return [down, standIn];
          },
        }).d
      );
      const notTried = f.finishes[0].p_error as string;
      expect(f.finishes[0].p_outcome).toBe('retry');

      for (const error of [
        notTried,
        'gateway_refused: 429',
        'channel_unusable: down',
      ])
        expect(await tries(error)).toBe(2);
      for (const error of ['gateway_unavailable: 503', 'uncertain: x', null])
        expect(await tries(error)).toBe(1);
      // By then only the second try's error is left on the row.
      expect(await tries(notTried, 3)).toBe(1);
    });

    it('hands the row back at once when the time is up before the other number', async () => {
      const rows = [row({ send_id: 'a' }), row({ send_id: 'b' })];
      const f = fakeDb({ rows });
      let clock = NOW.getTime();
      const { d, asked } = setup({
        now: () => new Date(clock),
        sleep: async () => {
          clock += 5 * 60_000;
        },
      });
      expect(await runStaffAlerts(f.db, d)).toMatchObject({
        sent: 1,
        retried: 1,
      });
      expect(asked).toHaveLength(3);
      expect(f.finishes[1]).toMatchObject({
        p_outcome: 'retry',
        p_retry_at: new Date(clock).toISOString(),
      });
    });
  });

  it('does nothing more when no send is claimed', async () => {
    const f = fakeDb({ rows: [] });
    expect(await runStaffAlerts(f.db, deps().d)).toEqual({
      queued: 2,
      sent: 0,
      failed: 0,
      skipped: 0,
      retried: 0,
    });
    expect(f.from).not.toHaveBeenCalled();
  });
});
