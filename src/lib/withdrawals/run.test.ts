import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import { dubaiDay, runWithdrawalAgents, type WithdrawalRunDeps } from './run';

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
