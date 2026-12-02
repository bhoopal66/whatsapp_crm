import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ getCurrentAccount: vi.fn(), rpc: vi.fn() }));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: m.getCurrentAccount,
}));
vi.mock('@/lib/submission-groups/server', () => ({
  supabaseAdmin: () => ({ rpc: m.rpc }),
}));

import { GET } from './route';

beforeEach(() => {
  vi.clearAllMocks();
  m.getCurrentAccount.mockResolvedValue({
    userId: 'u-1',
    accountId: 'acc-1',
    salesRestricted: false,
  });
});

describe('GET /api/desk/judge/precision', () => {
  it('asks for the last 7 days and answers the parsed rows', async () => {
    m.rpc.mockResolvedValue({
      data: [
        {
          question_id: 'J1',
          bank_code: 'RAK',
          band: 'strong',
          decided: 70,
          correct: 69,
          hit_rate: '0.9857',
        },
        { question_id: 'J2', band: 'bogus' },
      ],
      error: null,
    });
    const before = Date.now();
    const res = await GET();
    expect(res.status).toBe(200);
    const [fn, args] = m.rpc.mock.lastCall!;
    expect(fn).toBe('desk_judge_precision');
    expect(args).toMatchObject({ p_actor: 'u-1', p_account: 'acc-1' });
    expect(args).not.toHaveProperty('p_until');
    const body = await res.json();
    expect(body.precision.since).toBe(args.p_since);
    const ago = before - Date.parse(args.p_since);
    expect(ago).toBeGreaterThanOrEqual(7 * 86_400_000 - 1_000);
    expect(ago).toBeLessThanOrEqual(7 * 86_400_000 + 1_000);
    expect(body.precision.rows).toEqual([
      {
        questionId: 'J1',
        bankCode: 'RAK',
        band: 'strong',
        decided: 70,
        correct: 69,
      },
    ]);
  });

  it('answers 403 when the database refuses the caller', async () => {
    m.rpc.mockResolvedValue({
      data: null,
      error: { code: '42501', hint: 'NOT_ALLOWED', message: 'NOT_ALLOWED' },
    });
    expect((await GET()).status).toBe(403);
  });
});
