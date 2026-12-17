import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ rpc: vi.fn(), visible: vi.fn() }));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: async () => ({
    userId: 'u-me',
    accountId: 'acct-1',
    role: 'team_leader',
    salesRestricted: false,
    supabase: { rpc: m.visible },
  }),
}));
vi.mock('@/lib/submission-groups/server', () => ({
  supabaseAdmin: () => ({ rpc: m.rpc }),
}));
vi.mock('@/lib/cases/http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cases/http')>()),
  loadCaseForCaller: async () => ({ case: { id: 'c-1' }, role: 'agent' }),
}));
vi.mock('@/lib/cases/server', () => ({ caseStore: () => ({}) }));

import { GET } from './route';

beforeEach(() => vi.clearAllMocks());

describe('GET /api/cases/[id]/withdrawal', () => {
  it('names only the people asked whom the caller may see (449)', async () => {
    m.visible.mockResolvedValue({ data: ['u-a'], error: null });
    const data = {
      request: { id: 'r-1' },
      questions: [
        { id: 'q-1', asked_user: 'u-a', asked_name: 'Amal' },
        { id: 'q-2', asked_user: 'u-b', asked_name: 'Hidden' },
        { id: 'q-3', asked_user: null, asked_name: null },
      ],
    };
    m.rpc.mockResolvedValue({ data, error: null });
    const res = await GET(new Request('http://x'), {
      params: Promise.resolve({ id: 'c-1' }),
    });
    expect(await res.json()).toEqual({
      ...data,
      questions: [
        data.questions[0],
        { ...data.questions[1], asked_name: '' },
        data.questions[2],
      ],
    });
  });
});
