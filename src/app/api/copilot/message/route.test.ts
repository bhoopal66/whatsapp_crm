import { beforeEach, describe, expect, it, vi } from 'vitest';

// The Copilot proxy: owners and admins only, off until configured, and a
// session handle opens only for the person it was sealed for (the agent
// does not check who uses a session).

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  send: vi.fn(),
  transfer: vi.fn(),
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'auth failed' }, { status: 403 })
  ),
}));
vi.mock('@/lib/copilot/agent', () => ({ sendCopilotMessage: mocks.send }));
vi.mock('@/lib/privacy/ai-transfer', () => ({
  assertAiTransfer: mocks.transfer,
}));

import { AiError } from '@/lib/ai/types';

import { sealSession } from '@/lib/copilot/token';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { GET, POST } from './route';

const SECRET = 'k'.repeat(40);
const ME = { accountId: 'ws-1', userId: 'u-1', role: 'admin' };
const post = (body: unknown) =>
  POST(
    new Request('http://localhost/api/copilot/message', {
      method: 'POST',
      body: JSON.stringify(body),
    })
  );

describe('POST /api/copilot/message', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetRateLimitForTests();
    vi.stubEnv('COPILOT_URL', 'https://copilot.example.com');
    vi.stubEnv('COPILOT_JWT_SECRET', SECRET);
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://crm.example.com');
    mocks.requireRole.mockResolvedValue(ME);
    mocks.send.mockResolvedValue({ sessionId: 'wrun_1' });
    mocks.transfer.mockResolvedValue(undefined);
  });

  it('passes the AI transfer rule first, and stops when refused', async () => {
    await post({ message: 'hi' });
    expect(mocks.transfer).toHaveBeenCalledWith(
      { accountId: 'ws-1', provider: 'anthropic' },
      'copilot',
      null,
      2
    );
    mocks.send.mockClear();
    mocks.transfer.mockRejectedValue(
      new AiError('basis required', {
        code: 'transfer_basis_required',
        status: 451,
      })
    );
    const res = await post({ message: 'hi' });
    expect(res.status).toBe(451);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('refuses below admin before anything else', async () => {
    mocks.requireRole.mockRejectedValue(new Error('forbidden'));
    const res = await post({ message: 'hi' });
    expect(res.status).toBe(403);
    expect(mocks.requireRole).toHaveBeenCalledWith('admin');
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('says whether it is set up', async () => {
    expect(await (await GET()).json()).toEqual({ configured: true });
    vi.stubEnv('COPILOT_JWT_SECRET', 'short');
    expect(await (await GET()).json()).toEqual({ configured: false });
  });

  it('is 503 while not set up', async () => {
    vi.stubEnv('COPILOT_URL', '');
    expect((await post({ message: 'hi' })).status).toBe(503);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('starts a session and seals it for the caller', async () => {
    const res = await post({ message: ' hi ' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      handle: sealSession(
        SECRET,
        { workspaceId: 'ws-1', userId: 'u-1' },
        'wrun_1'
      ),
    });
    expect(mocks.send).toHaveBeenCalledWith(
      expect.objectContaining({ agentUrl: 'https://copilot.example.com' }),
      { workspaceId: 'ws-1', userId: 'u-1', role: 'admin' },
      null,
      'hi'
    );
  });

  it("continues only the caller's own session", async () => {
    const mine = sealSession(
      SECRET,
      { workspaceId: 'ws-1', userId: 'u-1' },
      'wrun_1'
    );
    const theirs = sealSession(
      SECRET,
      { workspaceId: 'ws-1', userId: 'u-2' },
      'wrun_2'
    );
    expect((await post({ message: 'next', handle: mine })).status).toBe(200);
    expect(mocks.send.mock.calls[0][2]).toBe('wrun_1');
    mocks.send.mockClear();
    expect((await post({ message: 'next', handle: theirs })).status).toBe(404);
    expect((await post({ message: 'next', handle: 'wrun_2' })).status).toBe(
      404
    );
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('answers a send timeout with a generic 504', async () => {
    mocks.send.mockResolvedValue({ status: 504 });
    const res = await post({ message: 'hi' });
    expect(res.status).toBe(504);
    expect(await res.json()).toEqual({
      error: 'The Copilot took too long to answer',
    });
  });

  it('limits a person to 20 messages a minute', async () => {
    for (let i = 0; i < 20; i += 1)
      expect((await post({ message: 'hi' })).status).toBe(200);
    mocks.send.mockClear();
    mocks.transfer.mockClear();
    const res = await post({ message: 'hi' });
    expect(res.status).toBe(429);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.transfer).not.toHaveBeenCalled();
  });

  it('refuses an empty message and reports an unreachable agent', async () => {
    expect((await post({ message: '' })).status).toBe(400);
    mocks.send.mockResolvedValue({ status: 502 });
    expect((await post({ message: 'hi' })).status).toBe(502);
  });
});
