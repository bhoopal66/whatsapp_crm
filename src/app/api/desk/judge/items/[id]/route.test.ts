import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  getCurrentAccount: vi.fn(),
  rpc: vi.fn(),
  port: null as unknown,
}));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: m.getCurrentAccount,
}));
vi.mock('@/lib/submission-groups/server', () => ({
  supabaseAdmin: () => ({ rpc: m.rpc, storage: { from: () => ({}) } }),
}));
vi.mock('@/lib/judge/jev', () => ({ jevPort: () => m.port }));

import { fakeJudge } from '@/lib/judge/fake';

import { POST } from './route';

const ITEM = '11111111-1111-4111-8111-111111111111';
const params = { params: Promise.resolve({ id: ITEM }) };
const post = () => POST(new Request('http://x', { method: 'POST' }), params);

beforeEach(() => {
  vi.clearAllMocks();
  m.port = null;
  m.getCurrentAccount.mockResolvedValue({
    userId: 'u-1',
    accountId: 'acc-1',
    salesRestricted: false,
  });
});

describe('POST /api/desk/judge/items/[id]', () => {
  it('501 NOT_CONFIGURED without Jev, touching nothing', async () => {
    const res = await post();
    expect(res.status).toBe(501);
    expect((await res.json()).code).toBe('NOT_CONFIGURED');
    expect(m.rpc).not.toHaveBeenCalled();
  });

  it('off by default: answers off and asks Jev nothing', async () => {
    const port = fakeJudge();
    m.port = port;
    m.rpc.mockResolvedValue({ data: { enabled: false }, error: null });
    const res = await post();
    expect(await res.json()).toEqual({ status: 'off' });
    expect(port.calls).toHaveLength(0);
    expect(m.rpc.mock.calls.map((c) => c[0])).toEqual([
      'desk_jev_settings_get',
    ]);
  });

  it('shadow: stored, nothing shown', async () => {
    const port = fakeJudge();
    m.port = port;
    m.rpc.mockImplementation(async (fn: string) => {
      if (fn === 'desk_jev_settings_get')
        return { data: { enabled: true, mode: 'shadow' }, error: null };
      if (fn === 'desk_jev_item_input')
        return {
          data: {
            item: { id: ITEM, note: 'please check', mime: 'image/png' },
            banks: [{ code: 'RAK', name: 'RAKBANK' }],
            checklists: {},
            candidates: [],
          },
          error: null,
        };
      if (fn === 'desk_jev_record') return { data: 4, error: null };
      return { data: null, error: { code: 'XX' } };
    });
    const res = await post();
    expect(await res.json()).toEqual({ status: 'shadow' });
    expect(port.calls).toHaveLength(1);
    expect(m.rpc.mock.calls.map((c) => c[0])).toEqual([
      'desk_jev_settings_get',
      'desk_jev_item_input',
      'desk_jev_record',
    ]);
  });

  it('maps a refusal for someone who may not sort the item', async () => {
    m.port = fakeJudge();
    m.rpc.mockImplementation(async (fn: string) =>
      fn === 'desk_jev_settings_get'
        ? { data: { enabled: true }, error: null }
        : { data: null, error: { hint: 'ITEM_NOT_FOUND', code: '23514' } }
    );
    const res = await post();
    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe('ITEM_NOT_FOUND');
  });
});
