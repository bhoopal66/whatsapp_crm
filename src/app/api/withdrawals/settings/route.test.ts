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

import { PUT } from './route';

const put = (body: unknown) =>
  PUT(
    new Request('http://localhost/api/withdrawals/settings', {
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
  mocks.rpc.mockReset();
});

describe('PUT /api/withdrawals/settings', () => {
  it.each([
    ['CHANNEL_NOT_USABLE', 'linked device'],
    ['DIGEST_NOT_MEMBER', 'not a member'],
  ])('answers %s with 422 and plain words', async (code, words) => {
    mocks.rpc.mockResolvedValue({
      data: null,
      error: { code: '23514', hint: code },
    });
    const res = await put({
      enabled: true,
      idleDays: 7,
      channelId: '33333333-3333-4333-8333-333333333333',
    });
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.code).toBe(code);
    expect(body.error).toContain(words);
  });
});
