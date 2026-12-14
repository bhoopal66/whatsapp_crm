import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getCurrentAccount: vi.fn(),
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
  runApprovedProposal: mocks.runApprovedProposal,
}));

import { UnauthorizedError } from '@/lib/auth/account';

import { POST } from './route';

const ID = '66666666-6666-4666-8666-666666666666';
const user = { user: true };

const post = (body?: unknown) =>
  POST(
    new Request(`http://localhost/api/agent-work/proposals/${ID}/run`, {
      method: 'POST',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    { params: Promise.resolve({ id: ID }) }
  );

const as = (role: string) =>
  mocks.getCurrentAccount.mockResolvedValue({
    supabase: user,
    accountId: 'account-1',
    userId: 'user-1',
    role,
  });

describe('POST /api/agent-work/proposals/[id]/run', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    as('agent');
  });

  it('runs it as the signed-in person, in their active workspace, with after() for deferred work', async () => {
    mocks.runApprovedProposal.mockImplementation(async (input) => {
      input.defer(async () => {});
      return { status: 'executed', result: null, recorded: true };
    });
    // Nothing in the body is read: not who runs it, nor the workspace.
    const res = await post({ userId: 'someone-else', accountId: 'other' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      run: { status: 'executed', result: null, recorded: true },
    });
    expect(mocks.runApprovedProposal).toHaveBeenCalledTimes(1);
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

  it('passes a gate refusal and a failed run back as the run', async () => {
    mocks.runApprovedProposal.mockResolvedValueOnce({
      status: 'refused',
      code: 'GATE_REFUSED',
      reason: 'RATE_LIMITED',
    });
    const res = await post();
    expect(res.status).toBe(200);
    expect((await res.json()).run).toEqual({
      status: 'refused',
      code: 'GATE_REFUSED',
      reason: 'RATE_LIMITED',
    });
    mocks.runApprovedProposal.mockResolvedValueOnce({
      status: 'failed',
      errorCode: 'CHANGED',
      recorded: true,
    });
    expect((await (await post()).json()).run.errorCode).toBe('CHANGED');
  });

  it.each([
    ['NOT_FOUND', 404],
    ['NOT_DECIDER', 403],
    ['NOT_APPROVED', 409],
    ['NOT_EXECUTABLE', 409],
    ['TRUST_SUGGEST', 409],
    ['UNAVAILABLE', 503],
  ])('maps %s to %i with a plain message', async (code, status) => {
    mocks.runApprovedProposal.mockResolvedValue({ status: 'refused', code });
    const res = await post();
    expect(res.status).toBe(status);
    const body = await res.json();
    expect(body.code).toBe(code);
    expect(typeof body.error).toBe('string');
    expect(body).not.toHaveProperty('run');
  });

  it('refuses a viewer and a bank guest before running anything', async () => {
    for (const role of ['viewer', 'bank_guest']) {
      as(role);
      expect((await post()).status).toBe(403);
    }
    expect(mocks.runApprovedProposal).not.toHaveBeenCalled();
  });

  it('refuses a sales-restricted department before running anything', async () => {
    mocks.getCurrentAccount.mockResolvedValue({
      supabase: user,
      accountId: 'account-1',
      userId: 'user-1',
      role: 'agent',
      salesRestricted: true,
    });
    expect((await post()).status).toBe(403);
    expect(mocks.runApprovedProposal).not.toHaveBeenCalled();
  });

  it('answers the auth refusal', async () => {
    mocks.getCurrentAccount.mockRejectedValue(new UnauthorizedError());
    expect((await post()).status).toBe(401);
    expect(mocks.runApprovedProposal).not.toHaveBeenCalled();
  });
});
