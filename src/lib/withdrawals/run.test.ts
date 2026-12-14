import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import type { WhatsAppChannel } from '@/lib/whatsapp/channels';

import {
  dubaiDay,
  runDailyFollowups,
  runWithdrawalAgents,
  type WithdrawalRunDeps,
} from './run';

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
  loadChannels: async () => [],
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
    await expect(runDailyFollowups(admin, deps())).rejects.toThrow(
      'case_followup_due'
    );
    expect(calls).not.toContain('case_followup_finish_run');
  });
});
