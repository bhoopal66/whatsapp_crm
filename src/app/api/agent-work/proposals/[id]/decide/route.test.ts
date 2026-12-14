import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getCurrentAccount: vi.fn(),
  decideProposal: vi.fn(),
  runApprovedProposal: vi.fn(),
  after: vi.fn(),
  admin: { admin: true },
}));

vi.mock('next/server', async (orig) => ({
  ...(await orig<typeof import('next/server')>()),
  after: mocks.after,
}));
vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: mocks.getCurrentAccount,
}));
vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: () => mocks.admin }));
vi.mock('@/lib/agent-work/proposals', () => ({
  decideProposal: mocks.decideProposal,
  runApprovedProposal: mocks.runApprovedProposal,
}));

import { UnauthorizedError } from '@/lib/auth/account';

import { POST } from './route';

const ID = '66666666-6666-4666-8666-666666666666';
const user = { user: true };

const post = (body: unknown) =>
  POST(
    new Request(`http://localhost/api/agent-work/proposals/${ID}/decide`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: ID }) }
  );

describe('POST /api/agent-work/proposals/[id]/decide', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getCurrentAccount.mockResolvedValue({
      supabase: user,
      accountId: 'account-1',
      userId: 'user-1',
      role: 'agent',
    });
  });

  it('approves as the caller, then runs it as the caller with after() for deferred work', async () => {
    mocks.decideProposal.mockResolvedValue({ ok: true, status: 'approved' });
    mocks.runApprovedProposal.mockImplementation(async (input) => {
      input.defer(async () => {});
      return { status: 'executed', result: null, recorded: true };
    });
    const res = await post({ approve: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: 'approved',
      run: { status: 'executed', result: null, recorded: true },
    });
    expect(mocks.decideProposal).toHaveBeenCalledWith(user, ID, true);
    expect(mocks.runApprovedProposal).toHaveBeenCalledWith(
      expect.objectContaining({
        userClient: user,
        admin: mocks.admin,
        userId: 'user-1',
        accountId: 'account-1',
        proposalId: ID,
      })
    );
    expect(mocks.after).toHaveBeenCalledTimes(1);
  });

  it('rejects without running anything', async () => {
    mocks.decideProposal.mockResolvedValue({ ok: true, status: 'rejected' });
    const res = await post({ approve: false });
    expect(await res.json()).toEqual({ status: 'rejected' });
    expect(mocks.runApprovedProposal).not.toHaveBeenCalled();
  });

  it('passes a refused run back with the approval', async () => {
    mocks.decideProposal.mockResolvedValue({ ok: true, status: 'approved' });
    mocks.runApprovedProposal.mockResolvedValue({
      status: 'refused',
      code: 'GATE_REFUSED',
      reason: 'RATE_LIMITED',
    });
    const body = await (await post({ approve: true })).json();
    expect(body.run).toEqual({
      status: 'refused',
      code: 'GATE_REFUSED',
      reason: 'RATE_LIMITED',
    });
  });

  it.each([
    ['AGENT_PROPOSAL_INVALID', 400],
    ['AGENT_PROPOSAL_NOT_ALLOWED', 403],
    ['AGENT_PROPOSAL_DECIDED', 409],
    ['AGENT_PROPOSAL_EXPIRED', 409],
    ['AGENT_TRUST_SUGGEST', 409],
    ['FAILED', 500],
  ])('maps %s to %i with a plain message', async (code, status) => {
    mocks.decideProposal.mockResolvedValue({ ok: false, code });
    const res = await post({ approve: true });
    expect(res.status).toBe(status);
    const body = await res.json();
    expect(body.code).toBe(code);
    expect(typeof body.error).toBe('string');
    expect(body.error).not.toMatch(/AGENT_/);
    expect(mocks.runApprovedProposal).not.toHaveBeenCalled();
  });

  it('refuses a viewer before deciding, as the list does', async () => {
    mocks.getCurrentAccount.mockResolvedValue({
      supabase: user,
      accountId: 'account-1',
      userId: 'user-1',
      role: 'viewer',
    });
    const res = await post({ approve: true });
    expect(res.status).toBe(403);
    expect(mocks.decideProposal).not.toHaveBeenCalled();
    expect(mocks.runApprovedProposal).not.toHaveBeenCalled();
  });

  it('refuses a body without a boolean before deciding', async () => {
    const res = await post({ approve: 'yes' });
    expect(res.status).toBe(400);
    expect(mocks.decideProposal).not.toHaveBeenCalled();
  });

  it('refuses a sales-restricted department before deciding', async () => {
    mocks.getCurrentAccount.mockResolvedValue({
      supabase: user,
      accountId: 'account-1',
      userId: 'user-1',
      role: 'agent',
      salesRestricted: true,
    });
    const res = await post({ approve: true });
    expect(res.status).toBe(403);
    expect(mocks.decideProposal).not.toHaveBeenCalled();
    expect(mocks.runApprovedProposal).not.toHaveBeenCalled();
  });

  it('answers the auth refusal', async () => {
    mocks.getCurrentAccount.mockRejectedValue(new UnauthorizedError());
    expect((await post({ approve: true })).status).toBe(401);
  });
});
