import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ requireApiKey: vi.fn() }));
vi.mock('@/lib/auth/api-context', () => ({ requireApiKey: m.requireApiKey }));

import { GET } from './route';
import { POST } from './[requestId]/route';

const ID = '3f1c2a8e-5b6d-4c7e-9f80-1a2b3c4d5e6f';

function fakeKey(rpcData: unknown) {
  return {
    accountId: 'acct-1',
    supabase: { rpc: vi.fn(async () => ({ data: rpcData, error: null })) },
  };
}

describe('the withdrawal sync needs its own scope (Compass only)', () => {
  beforeEach(() => m.requireApiKey.mockReset());

  it('reads pending withdrawals with case_withdrawals:sync', async () => {
    m.requireApiKey.mockResolvedValue(fakeKey([]));
    const res = await GET(new Request('http://x/api/v1/case-withdrawals'));
    expect(res.status).toBe(200);
    expect(m.requireApiKey).toHaveBeenCalledWith(
      expect.any(Request),
      'case_withdrawals:sync'
    );
  });

  it('marks one applied with case_withdrawals:sync, not submission_groups:write', async () => {
    m.requireApiKey.mockResolvedValue(fakeKey(true));
    const res = await POST(
      new Request(`http://x/api/v1/case-withdrawals/${ID}`, {
        method: 'POST',
        body: JSON.stringify({ applied: true }),
      }),
      { params: Promise.resolve({ requestId: ID }) }
    );
    expect(res.status).toBe(200);
    expect(m.requireApiKey).toHaveBeenCalledWith(
      expect.any(Request),
      'case_withdrawals:sync'
    );
    expect(m.requireApiKey).not.toHaveBeenCalledWith(
      expect.anything(),
      'submission_groups:write'
    );
  });
});
