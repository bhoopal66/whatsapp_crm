import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ requireRole: vi.fn() }));

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'auth failed' }, { status: 403 })
  ),
}));

import { GET } from './route';

function fakeClient(rows: unknown[]) {
  const builder: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'gte', 'order', 'limit']) {
    builder[m] = () => builder;
  }
  builder.then = (resolve: (r: unknown) => unknown) =>
    Promise.resolve({ data: rows, error: null }).then(resolve);
  return { from: () => builder };
}

const row = (mode: string, total: number) => ({
  created_at: new Date().toISOString(),
  mode,
  provider: 'openai',
  model: 'gpt',
  prompt_tokens: total,
  completion_tokens: 0,
  total_tokens: total,
});

beforeEach(() => mocks.requireRole.mockReset());

describe('GET /api/ai/usage', () => {
  it('tallies translate, hr_agent, kb_learn, chat_assist, meeting_notes, call_transcribe, brain_test, call_review, staff_assist, case_withdrawal, owner_draft and morning_brief rows in their own buckets', async () => {
    mocks.requireRole.mockResolvedValue({
      supabase: fakeClient([
        row('translate', 7),
        row('translate', 3),
        row('draft', 5),
        row('hr_agent', 4),
        row('kb_learn', 6),
        row('chat_assist', 2),
        row('meeting_notes', 9),
        row('call_transcribe', 1),
        row('brain_test', 8),
        row('call_review', 10),
        row('staff_assist', 11),
        row('case_withdrawal', 12),
        row('owner_draft', 13),
        row('morning_brief', 14),
        row('deal_room_summary', 14),
      ]),
      accountId: 'account-1',
    });
    const res = await GET(new Request('http://localhost/api/ai/usage'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.by_mode).toEqual({
      auto_reply: { calls: 0, tokens: 0 },
      draft: { calls: 1, tokens: 5 },
      translate: { calls: 2, tokens: 10 },
      hr_agent: { calls: 1, tokens: 4 },
      kb_learn: { calls: 1, tokens: 6 },
      chat_assist: { calls: 1, tokens: 2 },
      meeting_notes: { calls: 1, tokens: 9 },
      call_transcribe: { calls: 1, tokens: 1, cost_usd: 0 },
      brain_test: { calls: 1, tokens: 8 },
      call_review: { calls: 1, tokens: 10 },
      staff_assist: { calls: 1, tokens: 11 },
      case_withdrawal: { calls: 1, tokens: 12 },
      owner_draft: { calls: 1, tokens: 13 },
      morning_brief: { calls: 1, tokens: 14 },
      deal_room_summary: { calls: 1, tokens: 14 },
    });
    expect(body.totals.total_tokens).toBe(119);
  });

  it('adds up the cost of transcription calls, given as a number or a string', async () => {
    mocks.requireRole.mockResolvedValue({
      supabase: fakeClient([
        { ...row('call_transcribe', 0), cost_usd: 0.006 },
        { ...row('call_transcribe', 0), cost_usd: '0.003' },
        { ...row('draft', 5), cost_usd: null },
      ]),
      accountId: 'account-1',
    });
    const res = await GET(new Request('http://localhost/api/ai/usage'));
    const body = await res.json();
    expect(body.by_mode.call_transcribe).toEqual({
      calls: 2,
      tokens: 0,
      cost_usd: 0.009,
    });
    expect(body.totals.cost_usd).toBe(0.009);
    expect(body.totals.calls).toBe(3);
  });
});
