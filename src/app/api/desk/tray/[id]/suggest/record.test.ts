import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  getCurrentAccount: vi.fn(),
  rpc: vi.fn(),
  suggest: vi.fn(),
}));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: m.getCurrentAccount,
}));
vi.mock('@/lib/submission-groups/server', () => ({
  supabaseAdmin: () => ({ rpc: m.rpc }),
}));
vi.mock('@/lib/desk/suggest', () => ({ suggestTrayCase: m.suggest }));

import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { POST } from './route';

const TRAY = '11111111-1111-4111-8111-111111111111';
const CASE = '22222222-2222-4222-8222-222222222222';
const ctx = { userId: 'u-1', accountId: 'acc-1', salesRestricted: false };
const params = { params: Promise.resolve({ id: TRAY }) };
const post = () => new Request('http://x', { method: 'POST' });
const suggested = { status: 'suggested', caseId: CASE, p: 0.9 };

beforeEach(() => {
  vi.clearAllMocks();
  __resetRateLimitForTests();
  m.getCurrentAccount.mockResolvedValue(ctx);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('POST /api/desk/tray/[id]/suggest, shown record (341)', () => {
  it('records a suggestion shown and answers it', async () => {
    m.suggest.mockResolvedValue({ suggestion: suggested });
    m.rpc.mockResolvedValue({ data: null, error: null });
    const res = await POST(post(), params);
    expect(await res.json()).toEqual({ suggestion: suggested });
    expect(m.rpc).toHaveBeenCalledWith(
      'desk_suggestion_shown',
      expect.objectContaining({ p_tray: TRAY, p_case: CASE })
    );
  });

  it('records nothing when no case was suggested', async () => {
    m.suggest.mockResolvedValue({ suggestion: { status: 'unsure' } });
    const res = await POST(post(), params);
    expect(res.status).toBe(200);
    expect(m.rpc).not.toHaveBeenCalled();
  });

  it.each([
    ['an error', () => m.rpc.mockResolvedValue({ error: { code: 'XX000' } })],
    ['a throw', () => m.rpc.mockRejectedValue(new Error('network'))],
  ])(
    'a record that fails with %s never blocks the suggestion',
    async (_n, fail) => {
      m.suggest.mockResolvedValue({ suggestion: suggested });
      fail();
      const res = await POST(post(), params);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ suggestion: suggested });
    }
  );
});
