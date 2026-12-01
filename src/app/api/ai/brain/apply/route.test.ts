import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  brainSyncAccess: vi.fn(),
  readBrainBundle: vi.fn(),
  applyBrainBundle: vi.fn(),
}));

vi.mock('@/lib/auth/account', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/auth/account')>(
      '@/lib/auth/account'
    );
  return {
    requireRole: mocks.requireRole,
    toErrorResponse: actual.toErrorResponse,
  };
});
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: vi.fn(),
  RATE_LIMITS: { adminAction: {} },
}));
vi.mock('@/lib/brain-sync/access', () => ({
  brainSyncAccess: mocks.brainSyncAccess,
}));
vi.mock('@/lib/brain-sync/source', () => ({
  readBrainBundle: mocks.readBrainBundle,
}));
vi.mock('@/lib/brain-sync/apply', async () => {
  const actual = await vi.importActual<typeof import('@/lib/brain-sync/apply')>(
    '@/lib/brain-sync/apply'
  );
  return {
    applyBrainBundle: mocks.applyBrainBundle,
    BrainApplyError: actual.BrainApplyError,
  };
});

import { POST } from './route';
import { BrainApplyError } from '@/lib/brain-sync/apply';

const HASH = 'a'.repeat(64);
const BASE = 'b'.repeat(64);
const bundle = { format: 'taamul-brain-crm-bundle', version: 1 };
const supabase = { rpc: vi.fn() };

function post(body: unknown) {
  return new Request('http://x', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

describe('POST /api/ai/brain/apply', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireRole.mockResolvedValue({
      supabase,
      accountId: 'acc-1',
      userId: 'u1',
    });
    mocks.brainSyncAccess.mockReturnValue({ enabled: true, dir: '/brain' });
  });

  it('refuses a malformed body, then a workspace without brain sync', async () => {
    const bad = await POST(
      post({ bundle_hash: 'A'.repeat(64), base_hash: null })
    );
    expect(bad.status).toBe(400);
    const noBase = await POST(post({ bundle_hash: HASH }));
    expect(noBase.status).toBe(400);

    mocks.brainSyncAccess.mockReturnValue({
      enabled: false,
      reason: 'not_configured',
    });
    const off = await POST(post({ bundle_hash: HASH, base_hash: null }));
    expect(off.status).toBe(503);
    expect((await off.json()).code).toBe('not_configured');
    expect(mocks.readBrainBundle).not.toHaveBeenCalled();
  });

  it('refuses a missing, an invalid or a different bundle', async () => {
    mocks.readBrainBundle.mockResolvedValueOnce({
      kind: 'corrupt',
      detail: 'checksum',
      mirror: null,
    });
    const missing = await POST(post({ bundle_hash: HASH, base_hash: BASE }));
    expect(missing.status).toBe(503);
    expect((await missing.json()).code).toBe('no_bundle');

    const issues = [{ path: 'version', message: 'must be 1' }];
    mocks.readBrainBundle.mockResolvedValueOnce({
      kind: 'invalid',
      hash: HASH,
      issues,
      mirror: null,
    });
    const invalid = await POST(post({ bundle_hash: HASH, base_hash: BASE }));
    expect(invalid.status).toBe(422);
    expect(await invalid.json()).toMatchObject({
      code: 'invalid_bundle',
      issues,
    });

    mocks.readBrainBundle.mockResolvedValueOnce({
      kind: 'ok',
      hash: 'c'.repeat(64),
      bundle,
      mirror: null,
    });
    const changed = await POST(post({ bundle_hash: HASH, base_hash: BASE }));
    expect(changed.status).toBe(409);
    expect((await changed.json()).code).toBe('bundle_changed');
    expect(mocks.applyBrainBundle).not.toHaveBeenCalled();
  });

  it('answers an apply refusal with its status and code', async () => {
    mocks.readBrainBundle.mockResolvedValue({
      kind: 'ok',
      hash: HASH,
      bundle,
      mirror: null,
    });
    mocks.applyBrainBundle.mockRejectedValue(
      new BrainApplyError('Reload and try again.', 'stale', 409)
    );

    const res = await POST(post({ bundle_hash: HASH, base_hash: BASE }));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'Reload and try again.',
      code: 'stale',
    });
  });

  it('applies the re-read bundle with the mirror commit', async () => {
    const mirror = { commit: 'c0ffee' };
    mocks.readBrainBundle.mockResolvedValue({
      kind: 'ok',
      hash: HASH,
      bundle,
      mirror,
    });
    const summary = { banks_changed: true };
    mocks.applyBrainBundle.mockResolvedValue({
      status: 'applied',
      runId: 'run-1',
      summary,
    });

    const res = await POST(post({ bundle_hash: HASH, base_hash: null }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: 'applied',
      run_id: 'run-1',
      summary,
    });
    expect(mocks.applyBrainBundle).toHaveBeenCalledWith({
      supabase,
      accountId: 'acc-1',
      bundle,
      hash: HASH,
      commit: 'c0ffee',
      baseHash: null,
      kind: 'apply',
      rollbackOf: null,
      force: false,
    });
  });

  it('refuses a force that is not a boolean', async () => {
    for (const force of ['true', 1, null]) {
      const res = await POST(
        post({ bundle_hash: HASH, base_hash: BASE, force })
      );
      expect(res.status).toBe(400);
    }
    expect(mocks.readBrainBundle).not.toHaveBeenCalled();
  });

  it('passes force through and returns the repair summary', async () => {
    mocks.readBrainBundle.mockResolvedValue({
      kind: 'ok',
      hash: HASH,
      bundle,
      mirror: null,
    });
    const summary = { banks_changed: false, repair: true };
    mocks.applyBrainBundle.mockResolvedValue({
      status: 'applied',
      runId: 'run-2',
      summary,
    });

    const res = await POST(
      post({ bundle_hash: HASH, base_hash: HASH, force: true })
    );

    expect(res.status).toBe(200);
    expect((await res.json()).summary).toEqual(summary);
    expect(mocks.applyBrainBundle).toHaveBeenCalledWith(
      expect.objectContaining({ baseHash: HASH, force: true })
    );
  });
});
