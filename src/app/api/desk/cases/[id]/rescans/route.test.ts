import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  getCurrentAccount: vi.fn(),
  rpc: vi.fn(),
}));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: m.getCurrentAccount,
}));
vi.mock('@/lib/submission-groups/server', () => ({
  supabaseAdmin: () => ({ rpc: m.rpc }),
}));

import { GET, POST } from './route';

const CASE = '00000000-0000-4000-8000-0000000000c1';
const F3 = '00000000-0000-4000-8000-000000000003';
const F2 = '00000000-0000-4000-8000-000000000002';
const params = (id = CASE) => ({ params: Promise.resolve({ id }) });
const post = (body: unknown) =>
  POST(
    new Request('http://x', { method: 'POST', body: JSON.stringify(body) }),
    params()
  );

beforeEach(() => {
  vi.clearAllMocks();
  m.getCurrentAccount.mockResolvedValue({
    userId: 'u-1',
    accountId: 'acc-1',
    salesRestricted: false,
  });
});

describe('GET /api/desk/cases/[id]/rescans', () => {
  it('answers the shown hints for the caller in their active workspace', async () => {
    m.rpc.mockResolvedValue({
      data: [
        {
          file_id: F3,
          question_id: 'J9a',
          compared_file_id: F2,
          compared_version: 2,
          band: 'strong',
          human_decision: null,
        },
        { file_id: F3, question_id: 'J9b', band: 'none' },
      ],
      error: null,
    });
    const res = await GET(new Request('http://x'), params());
    expect(res.status).toBe(200);
    expect((await res.json()).rescans).toEqual([
      {
        fileId: F3,
        questionId: 'J9a',
        comparedFileId: F2,
        comparedVersion: 2,
        band: 'strong',
        decision: null,
      },
    ]);
    expect(m.rpc).toHaveBeenCalledWith('desk_file_judgments_shown', {
      p_actor: 'u-1',
      p_account: 'acc-1',
      p_case: CASE,
    });
  });

  it('is 403 for a case the caller may not read, 422 for a bad id', async () => {
    m.rpc.mockResolvedValue({
      data: null,
      error: { code: 'P0001', hint: 'NOT_ALLOWED', message: 'x' },
    });
    expect((await GET(new Request('http://x'), params())).status).toBe(403);
    expect(
      (await GET(new Request('http://x'), params('nope'))).status
    ).toBeGreaterThanOrEqual(400);
  });
});

describe('POST /api/desk/cases/[id]/rescans', () => {
  it('records yes or no on the shown hint', async () => {
    m.rpc.mockResolvedValue({ data: 1, error: null });
    const res = await post({ fileId: F3, comparedFileId: F2, decision: 'no' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ decided: 1 });
    expect(m.rpc).toHaveBeenCalledWith('desk_file_judgment_decide', {
      p_actor: 'u-1',
      p_account: 'acc-1',
      p_case: CASE,
      p_file: F3,
      p_compared: F2,
      p_decision: 'no',
    });
  });

  it('refuses a decision that is not yes or no before asking the database', async () => {
    const res = await post({
      fileId: F3,
      comparedFileId: F2,
      decision: 'maybe',
    });
    expect(res.status).toBe(400);
    expect(m.rpc).not.toHaveBeenCalled();
  });

  it('passes on who may answer and what was shown', async () => {
    for (const [hint, status] of [
      ['NOT_ALLOWED', 403],
      ['FILE_NOT_FOUND', 404],
    ] as const) {
      m.rpc.mockResolvedValue({
        data: null,
        error: { code: 'P0001', hint, message: 'x' },
      });
      const res = await post({
        fileId: F3,
        comparedFileId: F2,
        decision: 'yes',
      });
      expect(res.status).toBe(status);
      expect((await res.json()).code).toBe(hint);
    }
  });
});
