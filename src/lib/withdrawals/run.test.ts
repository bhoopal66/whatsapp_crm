import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import { AiError } from '@/lib/ai/types';
import type {
  AutomationNumber,
  WhatsAppChannel,
} from '@/lib/whatsapp/channels';

import {
  defaultWithdrawalDeps,
  dubaiDay,
  runDailyFollowups,
  runQuestionNotifications,
  runWithdrawalAgents,
  type WithdrawalRunDeps,
} from './run';

const loadAiConfig = vi.hoisted(() => vi.fn(async () => null));
vi.mock('@/lib/ai/config', () => ({ loadAiConfig }));

function fakeAdmin(work: unknown[], chat: unknown[] = []) {
  const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const admin = {
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, args });
      if (fn === 'case_withdrawal_agent_work')
        return { data: work, error: null };
      if (fn === 'case_withdrawal_chat') return { data: chat, error: null };
      return { data: 1, error: null };
    }),
  } as unknown as SupabaseClient;
  return { admin, calls };
}

const deps = (over: Partial<WithdrawalRunDeps> = {}): WithdrawalRunDeps => ({
  now: () => new Date('2026-12-13T05:00:00Z'),
  loadConfig: async () => null,
  generate: vi.fn(),
  logUsage: vi.fn(async () => undefined),
  loadChannels: async () => [],
  loadAutomation: async () => null,
  send: vi.fn(),
  appUrl: 'https://crm.example',
  ...over,
});

const row = {
  request_id: 'r1',
  account_id: 'acc',
  case_id: 'c1',
  reason: 'customer found another bank',
  agent_id: 'a1',
  coordinator_id: 'k1',
  leader_id: 'l1',
  requested_by: 'k1',
};

describe('runWithdrawalAgents', () => {
  it('asks the coordinator the fixed questions when no model is configured', async () => {
    const { admin, calls } = fakeAdmin([{ ...row, step: 'ask_coordinator' }]);
    const out = await runWithdrawalAgents(admin, deps());
    expect(out).toEqual({ asked: 1, failed: 0 });
    const ask = calls.find((c) => c.fn === 'case_withdrawal_agent_ask')!;
    const qs = ask.args.p_questions as Array<{ role: string; user: string }>;
    expect(qs).toHaveLength(3);
    expect(qs.every((q) => q.role === 'coordinator' && q.user === 'k1')).toBe(
      true
    );
  });

  it("uses the model's questions on a redacted chat", async () => {
    const generate = vi.fn(async () => ({
      text: '{"questions":["Why did he change his mind?"]}',
      handoff: false,
      usage: null,
    }));
    const { admin, calls } = fakeAdmin(
      [{ ...row, step: 'ask_coordinator' }],
      [
        {
          sender: 'customer',
          body: 'call me on +971 50 123 4567',
          sent_at: '2026-12-12T10:00:00Z',
        },
      ]
    );
    await runWithdrawalAgents(
      admin,
      deps({
        loadConfig: async () => ({ model: 'm' }) as never,
        generate: generate as never,
      })
    );
    const prompt = (
      generate.mock.calls[0] as unknown as [
        { messages: Array<{ content: string }> },
      ]
    )[0].messages[0].content;
    expect(prompt).not.toContain('123 4567');
    const ask = calls.find((c) => c.fn === 'case_withdrawal_agent_ask')!;
    expect((ask.args.p_questions as unknown[]).length).toBe(1);
  });

  it('asks the RO and the team leader at the feedback step', async () => {
    const { admin, calls } = fakeAdmin([{ ...row, step: 'ask_feedback' }]);
    await runWithdrawalAgents(admin, deps());
    const qs = calls.find((c) => c.fn === 'case_withdrawal_agent_ask')!.args
      .p_questions as Array<{ role: string }>;
    expect(qs.map((q) => q.role)).toEqual([
      'agent',
      'agent',
      'team_lead',
      'team_lead',
    ]);
  });

  it('records a failed step instead of throwing', async () => {
    const { admin, calls } = fakeAdmin([{ ...row, step: 'ask_feedback' }]);
    (admin.rpc as ReturnType<typeof vi.fn>).mockImplementation(
      async (fn: string) =>
        fn === 'case_withdrawal_agent_work'
          ? { data: [{ ...row, step: 'ask_feedback' }], error: null }
          : fn === 'case_withdrawal_agent_ask'
            ? { data: null, error: { code: 'P0001' } }
            : (calls.push({ fn, args: {} }), { data: null, error: null })
    );
    const out = await runWithdrawalAgents(admin, deps());
    expect(out.failed).toBe(1);
    expect(calls.some((c) => c.fn === 'case_withdrawal_agent_error')).toBe(
      true
    );
  });
});

describe('the interview model call', () => {
  const chat = [
    { sender: 'customer', body: 'not now', sent_at: '2026-12-12T10:00:00Z' },
  ];
  const config = { model: 'm', provider: 'openai' } as never;

  it("respects the workspace's AI master switch", async () => {
    const d = defaultWithdrawalDeps({} as SupabaseClient);
    await d.loadConfig({} as SupabaseClient, 'acc');
    expect(loadAiConfig).toHaveBeenCalledWith({}, 'acc', {
      requireActive: true,
    });
  });

  it('records one usage row per call, mode case_withdrawal', async () => {
    const usage = { promptTokens: 5, completionTokens: 3, totalTokens: 8 };
    const logUsage = vi.fn(async () => undefined);
    const { admin } = fakeAdmin([{ ...row, step: 'ask_coordinator' }], chat);
    await runWithdrawalAgents(
      admin,
      deps({
        loadConfig: async () => config,
        generate: (async () => ({
          text: '{"questions":["Why?"]}',
          handoff: false,
          usage,
        })) as never,
        logUsage,
      })
    );
    expect(logUsage).toHaveBeenCalledTimes(1);
    expect(logUsage).toHaveBeenCalledWith(admin, {
      accountId: 'acc',
      conversationId: null,
      mode: 'case_withdrawal',
      provider: 'openai',
      model: 'm',
      usage,
    });
  });

  it('records a billed call that failed, and falls back to the fixed questions', async () => {
    const usage = { promptTokens: 5, completionTokens: 0, totalTokens: 5 };
    const logUsage = vi.fn(async () => undefined);
    const err = new AiError('cut off', { code: 'truncated', usage });
    const { admin, calls } = fakeAdmin(
      [{ ...row, step: 'ask_coordinator' }],
      chat
    );
    await runWithdrawalAgents(
      admin,
      deps({
        loadConfig: async () => config,
        generate: (async () => {
          throw err;
        }) as never,
        logUsage,
      })
    );
    expect(logUsage).toHaveBeenCalledTimes(1);
    expect(
      (logUsage.mock.calls[0] as unknown as [unknown, { usage: unknown }])[1]
        .usage
    ).toBe(usage);
    const ask = calls.find((c) => c.fn === 'case_withdrawal_agent_ask')!;
    expect((ask.args.p_questions as unknown[]).length).toBe(3);
  });
});

describe('runQuestionNotifications', () => {
  const q = (id: string, user: string, phone: string | null, ref: string) => ({
    question_id: id,
    asked_user: user,
    full_name: `Name ${user}`,
    phone,
    purpose: 'daily_followup',
    submission_ref: ref,
  });

  function notifyAdmin(
    claimed: unknown[],
    channel: string | null = 'ch',
    accounts = ['acc']
  ) {
    const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
    const admin = {
      rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
        calls.push({ fn, args });
        if (fn === 'case_followup_enabled_accounts')
          return {
            data: accounts.map((id) => ({
              account_id: id,
              channel_id: channel,
            })),
            error: null,
          };
        if (fn === 'case_questions_claim_notify')
          return { data: claimed, error: null };
        if (fn === 'case_questions_notify_failed')
          return { data: (args.p_questions as unknown[]).length, error: null };
        return { data: null, error: null };
      }),
    } as unknown as SupabaseClient;
    return { admin, calls };
  }

  it('sends one WhatsApp per person listing their questions', async () => {
    const send = vi.fn(async () => ({
      outcome: 'sent' as const,
      text: 'x',
      messageId: 'm',
    }));
    const { admin } = notifyAdmin([
      q('q1', 'u1', '+971500000001', 'S-1'),
      q('q2', 'u1', '+971500000001', 'S-2'),
      q('q3', 'u2', '+971500000002', 'S-3'),
    ]);
    const out = await runQuestionNotifications(
      admin,
      deps({ send, loadChannels: async () => [{ id: 'ch' }] as never })
    );
    expect(send).toHaveBeenCalledTimes(2);
    const first = (
      send.mock.calls[0] as unknown as [{ messageText: string }]
    )[0].messageText;
    expect(first).toContain('2 questions wait');
    expect(first).toContain('case S-1: daily follow-up');
    expect(first).toContain('case S-2: daily follow-up');
    expect(first).toContain('https://crm.example/withdrawals');
    expect(out).toEqual({ sent: 3, skipped: 0, givenBack: 0 });
  });

  it('sends from another number while the chosen one is disconnected', async () => {
    const asked: string[] = [];
    const { admin } = notifyAdmin([q('q1', 'u1', '+971500000001', 'S-1')]);
    const out = await runQuestionNotifications(
      admin,
      deps({
        send: async (req) => {
          asked.push(req.channel!.id);
          return req.channel!.status === 'connected'
            ? { outcome: 'sent', text: 'x', messageId: 'm' }
            : { outcome: 'failed', text: null, error: 'number_disconnected' };
        },
        loadChannels: async () =>
          [
            { id: 'ch', provider: 'openwa', status: 'disconnected' },
            { id: 'ch2', provider: 'openwa', status: 'connected' },
          ] as WhatsAppChannel[],
      })
    );
    expect(asked).toEqual(['ch', 'ch2']);
    expect(out).toEqual({ sent: 1, skipped: 0, givenBack: 0 });
  });

  it('sends from the number for automatic messages, chosen one or not (443)', async () => {
    const automation = {
      channel: { id: 'auto', provider: 'openwa', status: 'connected' },
      fallback: false,
    } as AutomationNumber;
    for (const chosen of ['ch', null]) {
      const asked: string[] = [];
      const { admin, calls } = notifyAdmin(
        [q('q1', 'u1', '+971500000001', 'S-1')],
        chosen
      );
      const over: Partial<WithdrawalRunDeps> = {
        send: async (req) => {
          asked.push(req.channel!.id);
          return { outcome: 'sent', text: 'x', messageId: 'm' };
        },
        loadChannels: async () =>
          [
            { id: 'ch', provider: 'openwa', status: 'connected' },
          ] as WhatsAppChannel[],
      };
      const out = await runQuestionNotifications(
        admin,
        deps({ ...over, loadAutomation: async () => automation })
      );
      expect(asked).toEqual(['auto']);
      expect(out).toEqual({ sent: 1, skipped: 0, givenBack: 0 });

      // Without one, a workspace that chose no number claims nothing.
      calls.length = 0;
      await runQuestionNotifications(admin, deps(over));
      expect(calls.some((c) => c.fn === 'case_questions_claim_notify')).toBe(
        chosen !== null
      );
    }
  });

  it('gives the claim back when the send did not go out', async () => {
    const send = vi.fn(async () => ({
      outcome: 'retry' as const,
      text: null,
      error: 'gateway_refused: too many messages',
    }));
    const { admin, calls } = notifyAdmin([
      q('q2', 'u1', '+971500000001', 'S-2'),
      q('q1', 'u1', '+971500000001', 'S-1'),
      q('q3', 'u2', null, 'S-3'),
    ]);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = await runQuestionNotifications(
      admin,
      deps({ send, loadChannels: async () => [{ id: 'ch' }] as never })
    );
    const back = calls.filter((c) => c.fn === 'case_questions_notify_failed');
    expect(back).toHaveLength(1);
    expect(back[0].args).toEqual({
      p_account: 'acc',
      p_questions: ['q1', 'q2'],
    });
    expect(out).toEqual({ sent: 0, skipped: 3, givenBack: 2 });
    expect(JSON.stringify(err.mock.calls)).not.toContain('97150');
    err.mockRestore();
  });

  it.each([
    { outcome: 'failed' as const, error: 'uncertain: timeout' },
    { outcome: 'retry' as const, error: 'gateway_unavailable: HTTP 503' },
  ])('never sends again what may have gone out ($error)', async (answer) => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { admin, calls } = notifyAdmin([
      q('q1', 'u1', '+971500000001', 'S-1'),
    ]);
    const out = await runQuestionNotifications(
      admin,
      deps({
        send: async () => ({ ...answer, text: 'x' }),
        loadChannels: async () => [{ id: 'ch' }] as never,
      })
    );
    expect(calls.map((c) => c.fn)).not.toContain(
      'case_questions_notify_failed'
    );
    expect(out).toEqual({ sent: 0, skipped: 1, givenBack: 0 });
    err.mockRestore();
  });

  it('claims nothing while the number for automatic messages is logged out, unless another may send', async () => {
    const run = async (fallback: boolean) => {
      const { admin, calls } = notifyAdmin([
        q('q1', 'u1', '+971500000001', 'S-1'),
      ]);
      const asked: string[] = [];
      const out = await runQuestionNotifications(
        admin,
        deps({
          send: async (req) => {
            asked.push(req.channel!.id);
            return req.channel!.id === 'ch'
              ? { outcome: 'sent', text: 'x', messageId: 'm' }
              : { outcome: 'failed', text: null, error: 'number_disconnected' };
          },
          loadAutomation: async () =>
            ({
              channel: {
                id: 'auto',
                provider: 'openwa',
                status: 'disconnected',
              },
              fallback,
            }) as AutomationNumber,
          loadChannels: async () =>
            [
              { id: 'ch', provider: 'openwa', status: 'connected' },
            ] as WhatsAppChannel[],
        })
      );
      const claimed = calls.some((c) => c.fn === 'case_questions_claim_notify');
      return { claimed, asked, sent: out.sent };
    };
    expect(await run(false)).toEqual({ claimed: false, asked: [], sent: 0 });
    expect(await run(true)).toEqual({
      claimed: true,
      asked: ['auto', 'ch'],
      sent: 1,
    });
  });

  it('one failing workspace does not stop the others', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { admin, calls } = notifyAdmin(
      [q('q1', 'u1', '+971500000001', 'S-1')],
      'ch',
      ['acc', 'acc2']
    );
    const out = await runQuestionNotifications(
      admin,
      deps({
        send: async () => ({ outcome: 'sent', text: 'x', messageId: 'm' }),
        loadAutomation: async (_db, accountId) => {
          if (accountId === 'acc') throw new Error('whatsapp_config: 57014');
          return null;
        },
        loadChannels: async () => [{ id: 'ch' }] as never,
      })
    );
    expect(
      calls
        .filter((c) => c.fn === 'case_questions_claim_notify')
        .map((c) => c.args.p_account)
    ).toEqual(['acc2']);
    expect(out.sent).toBe(1);
    expect(err).toHaveBeenCalledWith(
      '[withdrawals] question notifications failed:',
      'acc',
      'whatsapp_config: 57014'
    );
    err.mockRestore();
  });
});

describe('dubaiDay', () => {
  it('is UTC+4', () => {
    expect(dubaiDay(new Date('2026-12-12T20:30:00Z'))).toBe('2026-12-13');
    expect(dubaiDay(new Date('2026-12-12T19:30:00Z'))).toBe('2026-12-12');
  });
});

describe('runDailyFollowups', () => {
  const claimed = {
    account_id: 'acc',
    idle_days: 7,
    channel_id: null,
    digest_user_id: null,
    run_on: '2026-12-13',
  };
  function followupAdmin(dueFails: boolean) {
    const calls: string[] = [];
    const admin = {
      rpc: vi.fn(async (fn: string) => {
        calls.push(fn);
        if (fn === 'case_followup_claim_runs')
          return { data: [claimed], error: null };
        if (fn === 'case_followup_due')
          return dueFails
            ? { data: null, error: { code: '57014' } }
            : { data: [], error: null };
        // 454's reminders: none in these runs.
        if (fn === 'case_coordinator_reminders_due')
          return { data: [], error: null };
        return { data: true, error: null };
      }),
    } as unknown as SupabaseClient;
    return { admin, calls };
  }

  it('marks the day done after the workspace ran', async () => {
    const { admin, calls } = followupAdmin(false);
    await runDailyFollowups(admin, deps());
    expect(calls.at(-1)).toBe('case_followup_finish_run');
    expect(admin.rpc).toHaveBeenLastCalledWith('case_followup_finish_run', {
      p_account: 'acc',
      p_run_on: '2026-12-13',
    });
  });

  it('sends the digest only from the run that marked the day', async () => {
    for (const first of [true, false]) {
      const calls: string[] = [];
      const admin = {
        rpc: vi.fn(async (fn: string) => {
          calls.push(fn);
          if (fn === 'case_followup_claim_runs')
            return {
              data: [{ ...claimed, channel_id: 'ch', digest_user_id: 'u1' }],
              error: null,
            };
          if (fn === 'case_followup_due') return { data: [], error: null };
          if (fn === 'case_followup_person')
            return {
              data: [{ full_name: 'Lead', phone: '971500000000' }],
              error: null,
            };
          if (fn === 'case_followup_finish_run')
            return { data: first, error: null };
          return { data: null, error: null };
        }),
      } as unknown as SupabaseClient;
      const send = vi.fn(async () => ({
        outcome: 'sent' as const,
        text: 'x',
        messageId: 'm',
      }));
      const out = await runDailyFollowups(
        admin,
        deps({
          send,
          loadChannels: async () => [{ id: 'ch' } as WhatsAppChannel],
        })
      );
      expect(calls).toContain('case_followup_finish_run');
      expect(send).toHaveBeenCalledTimes(first ? 1 : 0);
      expect(out.digests).toBe(first ? 1 : 0);
    }
  });

  it('leaves a crashed run unfinished, to be claimed again', async () => {
    const { admin, calls } = followupAdmin(true);
    await expect(runDailyFollowups(admin, deps())).resolves.toMatchObject({
      workspaces: 1,
      checked: 0,
    });
    expect(calls).not.toContain('case_followup_finish_run');
  });

  it('one failing workspace does not stop the others', async () => {
    const finished: string[] = [];
    const admin = {
      rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
        if (fn === 'case_followup_claim_runs')
          return {
            data: ['A', 'B', 'C'].map((id) => ({ ...claimed, account_id: id })),
            error: null,
          };
        if (fn === 'case_followup_due')
          return args.p_account === 'A'
            ? { data: null, error: { code: '57014' } }
            : { data: [], error: null };
        if (fn === 'case_followup_finish_run')
          finished.push(String(args.p_account));
        // 454's reminders: none in these runs.
        if (fn === 'case_coordinator_reminders_due')
          return { data: [], error: null };
        return { data: true, error: null };
      }),
    } as unknown as SupabaseClient;
    const out = await runDailyFollowups(admin, deps());
    expect(out.workspaces).toBe(3);
    expect(finished).toEqual(['B', 'C']);
  });

  it('a workspace where every case failed is not marked done', async () => {
    const calls: string[] = [];
    const admin = {
      rpc: vi.fn(async (fn: string) => {
        calls.push(fn);
        if (fn === 'case_followup_claim_runs')
          return {
            data: [{ ...claimed, channel_id: 'ch', digest_user_id: 'u1' }],
            error: null,
          };
        if (fn === 'case_followup_due')
          return {
            data: [
              {
                case_id: 'c1',
                agent_id: 'a1',
                coordinator_id: null,
                leader_id: null,
                contact_id: null,
                submission_ref: null,
                bank_code: null,
                idle_days: 7,
                returning_today: false,
              },
            ],
            error: null,
          };
        if (fn === 'case_followup_record')
          return { data: null, error: { code: 'XX000' } };
        return { data: [], error: null };
      }),
    } as unknown as SupabaseClient;
    const send = vi.fn();
    const out = await runDailyFollowups(admin, deps({ send }));
    expect(calls).toContain('case_followup_record');
    expect(calls).not.toContain('case_followup_finish_run');
    expect(send).not.toHaveBeenCalled();
    expect(out.checked).toBe(0);
  });

  it('the digest carries the run day, not the day it was sent', async () => {
    const admin = {
      rpc: vi.fn(async (fn: string) => {
        if (fn === 'case_followup_claim_runs')
          return {
            data: [{ ...claimed, channel_id: 'ch', digest_user_id: 'u1' }],
            error: null,
          };
        if (fn === 'case_followup_due') return { data: [], error: null };
        if (fn === 'case_followup_person')
          return {
            data: [{ full_name: 'Lead', phone: '971500000000' }],
            error: null,
          };
        // 454's reminders: none in these runs.
        if (fn === 'case_coordinator_reminders_due')
          return { data: [], error: null };
        return { data: true, error: null };
      }),
    } as unknown as SupabaseClient;
    const send = vi.fn(async () => ({
      outcome: 'sent' as const,
      text: 'x',
      messageId: 'm',
    }));
    // 02:00 Dubai on the 14th: the run was for the 13th.
    await runDailyFollowups(
      admin,
      deps({
        send,
        now: () => new Date('2026-12-13T22:00:00Z'),
        loadChannels: async () => [{ id: 'ch' } as WhatsAppChannel],
      })
    );
    const arg = (
      send.mock.calls as unknown as Array<[{ vars: { date: string } }]>
    )[0][0];
    expect(arg.vars.date).toBe('2026-12-13');
  });

  it("asks the coordinator in the idle case's check, and alone otherwise, then sweeps", async () => {
    const records: Array<Record<string, unknown>> = [];
    const calls: string[] = [];
    const admin = {
      rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
        calls.push(fn);
        if (fn === 'case_followup_claim_runs')
          return { data: [claimed], error: null };
        if (fn === 'case_followup_due')
          return {
            data: [
              {
                case_id: 'idle',
                agent_id: 'a1',
                coordinator_id: 'co1',
                leader_id: null,
                contact_id: null,
                submission_ref: 'S-1',
                bank_code: null,
                idle_days: 8,
                returning_today: false,
              },
            ],
            error: null,
          };
        if (fn === 'case_coordinator_reminders_due')
          return {
            data: [
              {
                case_id: 'idle',
                kind: 'not_submitted',
                coordinator_id: 'co1',
                submission_ref: 'S-1',
                bank_code: null,
                submission_status: 'Not Submitted',
                days: 8,
              },
              {
                case_id: 'bank',
                kind: 'bank_feedback',
                coordinator_id: 'co2',
                submission_ref: 'S-2',
                bank_code: 'NBF',
                submission_status: 'Bank Fulfillment',
                days: 3,
              },
            ],
            error: null,
          };
        if (fn === 'case_followup_contact') return { data: [], error: null };
        if (fn === 'case_followup_record') records.push(args);
        return { data: true, error: null };
      }),
    } as unknown as SupabaseClient;
    const out = await runDailyFollowups(admin, deps());
    expect(records).toHaveLength(2);
    const idle = records.find((r) => r.p_case === 'idle');
    const purposes = (idle?.p_questions as Array<{ purpose: string }>).map(
      (q) => q.purpose
    );
    expect(purposes).toContain('daily_followup');
    expect(purposes).toContain('not_submitted');
    const bank = records.find((r) => r.p_case === 'bank');
    expect(bank).toMatchObject({ p_idle: 3, p_kind: 'none', p_call: null });
    expect(bank?.p_questions).toEqual([
      expect.objectContaining({
        purpose: 'bank_feedback',
        role: 'coordinator',
        user: 'co2',
      }),
    ]);
    expect(out).toMatchObject({ checked: 1, reminders: 2 });
    // The sweep runs after the day's questions, before the day is marked.
    expect(calls.indexOf('case_coordinator_reminder_sweep')).toBeGreaterThan(
      calls.lastIndexOf('case_followup_record')
    );
    expect(calls.indexOf('case_coordinator_reminder_sweep')).toBeLessThan(
      calls.indexOf('case_followup_finish_run')
    );
  });

  it('a workspace where every reminder failed is not marked done', async () => {
    const calls: string[] = [];
    const admin = {
      rpc: vi.fn(async (fn: string) => {
        calls.push(fn);
        if (fn === 'case_followup_claim_runs')
          return { data: [claimed], error: null };
        if (fn === 'case_followup_due') return { data: [], error: null };
        if (fn === 'case_coordinator_reminders_due')
          return {
            data: [
              {
                case_id: 'c1',
                kind: 'not_submitted',
                coordinator_id: 'co1',
                submission_ref: null,
                bank_code: null,
                submission_status: 'Open',
                days: 1,
              },
            ],
            error: null,
          };
        if (fn === 'case_followup_record')
          return { data: null, error: { code: 'XX000' } };
        return { data: true, error: null };
      }),
    } as unknown as SupabaseClient;
    await runDailyFollowups(admin, deps());
    expect(calls).toContain('case_followup_record');
    expect(calls).not.toContain('case_followup_finish_run');
  });
});
