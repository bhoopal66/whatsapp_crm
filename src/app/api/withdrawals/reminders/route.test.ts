import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  rpc: vi.fn(),
}));

vi.mock('@/lib/auth/account', async (orig) => ({
  ...(await orig<typeof import('@/lib/auth/account')>()),
  requireRole: mocks.requireRole,
}));
vi.mock('@/lib/submission-groups/server', () => ({
  supabaseAdmin: () => ({ rpc: mocks.rpc }),
}));

import { GET, PUT } from './route';

const put = (body: unknown) =>
  PUT(
    new Request('http://localhost/api/withdrawals/reminders', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  );

beforeEach(() => {
  mocks.requireRole.mockReset().mockResolvedValue({
    userId: '11111111-1111-4111-8111-111111111111',
    accountId: '22222222-2222-4222-8222-222222222222',
  });
  mocks.rpc.mockReset().mockResolvedValue({ data: null, error: null });
});

describe('/api/withdrawals/reminders', () => {
  it('is for admins', async () => {
    await GET();
    expect(mocks.requireRole).toHaveBeenCalledWith('admin');
  });

  it('shows the defaults before anything is saved', async () => {
    mocks.rpc.mockResolvedValue({ data: [], error: null });
    const body = await (await GET()).json();
    expect(body).toEqual({
      followupEnabled: false,
      enabled: true,
      submitStatuses: [
        'OPEN',
        'NOT SUBMITTED',
        'TO CHECK',
        'CHECKED',
        'TO SUBMIT',
      ],
      bankStatuses: ['BANK FULFILLMENT', 'BANK FULFILMENT'],
      bankEveryDays: 3,
    });
  });

  it('saves the switch, lists and interval as the caller', async () => {
    const res = await put({
      enabled: false,
      submitStatuses: ['To Submit'],
      bankStatuses: ['Bank Fulfillment'],
      bankEveryDays: 5,
    });
    expect(res.status).toBe(200);
    expect(mocks.rpc).toHaveBeenCalledWith(
      'case_coordinator_reminder_settings_set',
      {
        p_actor: '11111111-1111-4111-8111-111111111111',
        p_account: '22222222-2222-4222-8222-222222222222',
        p_enabled: false,
        p_submit: ['To Submit'],
        p_bank: ['Bank Fulfillment'],
        p_every: 5,
      }
    );
  });

  it('refuses a list that is not strings, before the database', async () => {
    const res = await put({ submitStatuses: 'Open' });
    expect(res.status).toBe(400);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("answers the database's INVALID with 422", async () => {
    mocks.rpc.mockResolvedValue({
      data: null,
      error: { code: 'P0001', hint: 'INVALID' },
    });
    const res = await put({ bankEveryDays: 0 });
    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe('INVALID');
  });
});
