import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

import { GET } from './route';

const row = (n: number, customer: string | null = 'Kite LLC') => ({
  file_id: `f${n}`,
  case_id: 'k1',
  doc_key: 'trade_licence',
  expires_on: '2026-12-20',
  case_number: 'TC-26-04271-RAK',
  ref_number: null,
  bank_code: 'RAK',
  contact_id: 'c1',
  customer_name: customer,
});

beforeEach(() => {
  vi.clearAllMocks();
  m.getCurrentAccount.mockResolvedValue({
    userId: 'u-1',
    accountId: 'acc-1',
    salesRestricted: false,
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('GET /api/cases/expiring-documents', () => {
  it('asks for the caller in their active workspace, 30 days ahead in UAE days', async () => {
    // 01:00 on 18 Dec in the UAE, still the 17th in UTC and in the zone of a server.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-17T21:00:00Z'));
    m.rpc.mockResolvedValue({ data: [row(1), row(2, null)], error: null });
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(
      body.rows.map((r: { customer: string | null }) => r.customer)
    ).toEqual(['Kite LLC', null]);
    expect(body).toMatchObject({ truncated: false, unavailable: false });
    const [fn, args] = m.rpc.mock.lastCall!;
    expect(fn).toBe('case_documents_expiring');
    expect(args).toMatchObject({
      p_actor: 'u-1',
      p_account: 'acc-1',
      p_limit: 51,
    });
    expect(args.p_until).toBe('2027-01-17');
  });

  it('refuses a restricted sales department', async () => {
    m.getCurrentAccount.mockResolvedValue({
      userId: 'u-1',
      accountId: 'acc-1',
      salesRestricted: true,
    });
    expect((await GET()).status).toBe(403);
    expect(m.rpc).not.toHaveBeenCalled();
  });

  it('lists 50 and says there are more', async () => {
    m.rpc.mockResolvedValue({
      data: Array.from({ length: 51 }, (_, i) => row(i)),
      error: null,
    });
    const body = await (await GET()).json();
    expect(body.rows).toHaveLength(50);
    expect(body.truncated).toBe(true);
  });

  it('says unavailable, not failed, before migration 440 is applied', async () => {
    m.rpc.mockResolvedValue({ data: null, error: { code: 'PGRST202' } });
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      rows: [],
      truncated: false,
      unavailable: true,
    });
  });

  it('fails on any other database error', async () => {
    m.rpc.mockResolvedValue({ data: null, error: { code: 'XX000' } });
    expect((await GET()).status).toBeGreaterThanOrEqual(500);
  });
});
