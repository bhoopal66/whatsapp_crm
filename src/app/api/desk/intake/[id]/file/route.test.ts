// Filing never depends on Jev: the decision hook (247) runs after 220's
// intake_file returned, and its failure leaves the answer unchanged.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ getCurrentAccount: vi.fn(), rpc: vi.fn() }));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: m.getCurrentAccount,
}));
vi.mock('@/lib/submission-groups/server', () => ({
  supabaseAdmin: () => ({ rpc: m.rpc }),
}));

import { POST } from './route';

const ITEM = '11111111-1111-4111-8111-111111111111';
const CASE = '22222222-2222-4222-8222-222222222222';
const params = { params: Promise.resolve({ id: ITEM }) };
const filed = {
  item_id: ITEM,
  state: 'filed',
  case_id: CASE,
  case_number: 'TC-26-00001-RAK',
  caption_code: null,
  file_id: null,
  duplicate_of_item: null,
  queue_bank_code: null,
  queue_reason: null,
  replayed: false,
};

beforeEach(() => {
  vi.clearAllMocks();
  m.getCurrentAccount.mockResolvedValue({
    userId: 'u-1',
    accountId: 'acc-1',
    salesRestricted: false,
  });
});

const file = () =>
  POST(
    new Request('http://x', {
      method: 'POST',
      body: JSON.stringify({ caseId: CASE, kind: 'info' }),
    }),
    params
  );

describe('POST /api/desk/intake/[id]/file with the Jev decision hook', () => {
  it('records the decision after filing', async () => {
    m.rpc.mockImplementation(async (fn: string) =>
      fn === 'intake_file'
        ? { data: [filed], error: null }
        : { data: 1, error: null }
    );
    const res = await file();
    expect(res.status).toBe(200);
    expect(m.rpc.mock.calls.map((c) => c[0])).toEqual([
      'intake_file',
      'desk_jev_decide_from_item',
    ]);
  });

  it('a failing hook (247 not applied, Jev off) leaves filing working', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    m.rpc.mockImplementation(async (fn: string) =>
      fn === 'intake_file'
        ? { data: [filed], error: null }
        : { data: null, error: { code: '42883' } }
    );
    const res = await file();
    expect(res.status).toBe(200);
    expect((await res.json()).item).toBeTruthy();
    err.mockRestore();
  });
});
