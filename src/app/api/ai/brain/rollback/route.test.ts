import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  brainSyncAccess: vi.fn(),
  validateBundle: vi.fn(),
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
vi.mock('@/lib/brain-sync/bundle', () => ({
  catalogueBankCodes: () => new Set(['enbd']),
  validateBundle: mocks.validateBundle,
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

const RUN = '6f1c2a3b-1d2e-4f50-8a9b-0c1d2e3f4a5b';
const HASH = 'a'.repeat(64);
const BASE = 'b'.repeat(64);
const stored = { format: 'taamul-brain-crm-bundle', version: 1 };

/** A chainable query builder that records its calls and resolves `result`. */
function query(result: { data: unknown; error: unknown }) {
  const calls: [string, unknown[]][] = [];
  const builder: Record<string, unknown> = {};
  for (const m of ['select', 'eq']) {
    builder[m] = (...args: unknown[]) => {
      calls.push([m, args]);
      return builder;
    };
  }
  builder.maybeSingle = () => Promise.resolve(result);
  return { builder, calls };
}

function admin(run: unknown) {
  const q = query({ data: run, error: null });
  const from = vi.fn(() => q.builder);
  const supabase = { from };
  mocks.requireRole.mockResolvedValue({
    supabase,
    accountId: 'acc-1',
    userId: 'u1',
  });
  return { supabase, from, calls: q.calls };
}

function post(body: unknown) {
  return new Request('http://x', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

const appliedRun = {
  id: RUN,
  status: 'applied',
  bundle_hash: HASH,
  bundle_commit: 'c0ffee',
  bundle: stored,
};

describe('POST /api/ai/brain/rollback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.brainSyncAccess.mockReturnValue({ enabled: true, dir: '/brain' });
  });

  it('refuses a malformed body, then a workspace without brain sync', async () => {
    const { from } = admin(appliedRun);
    const bad = await POST(post({ run_id: 'run-1', base_hash: null }));
    expect(bad.status).toBe(400);

    mocks.brainSyncAccess.mockReturnValue({
      enabled: false,
      reason: 'not_allowed',
    });
    const off = await POST(post({ run_id: RUN, base_hash: BASE }));
    expect(off.status).toBe(503);
    expect((await off.json()).code).toBe('not_allowed');
    expect(from).not.toHaveBeenCalled();
  });

  it('answers 404 for a run that is missing, failed or has no bundle', async () => {
    for (const run of [
      null,
      { ...appliedRun, status: 'failed' },
      { ...appliedRun, bundle: null },
    ]) {
      admin(run);
      const res = await POST(post({ run_id: RUN, base_hash: BASE }));
      expect(res.status).toBe(404);
      expect((await res.json()).code).toBe('run_not_found');
    }
    expect(mocks.applyBrainBundle).not.toHaveBeenCalled();
  });

  it('refuses a stored bundle that no longer validates', async () => {
    admin(appliedRun);
    const issues = [{ path: 'partner_banks[0]', message: 'unknown bank' }];
    mocks.validateBundle.mockReturnValue({ ok: false, issues });

    const res = await POST(post({ run_id: RUN, base_hash: BASE }));

    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: 'invalid_bundle', issues });
    expect(mocks.applyBrainBundle).not.toHaveBeenCalled();
  });

  it('re-applies the run bundle as a rollback', async () => {
    const { supabase, from, calls } = admin(appliedRun);
    const valid = { ...stored, knowledge: [] };
    mocks.validateBundle.mockReturnValue({ ok: true, bundle: valid });
    mocks.applyBrainBundle.mockResolvedValue({ status: 'no_change' });

    const res = await POST(post({ run_id: RUN, base_hash: BASE }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'no_change' });
    expect(from).toHaveBeenCalledWith('brain_sync_runs');
    expect(calls).toEqual([
      ['select', ['id, status, bundle_hash, bundle_commit, bundle']],
      ['eq', ['id', RUN]],
      ['eq', ['account_id', 'acc-1']],
    ]);
    expect(mocks.validateBundle).toHaveBeenCalledWith(stored, {
      bankCodes: new Set(['enbd']),
    });
    expect(mocks.applyBrainBundle).toHaveBeenCalledWith({
      supabase,
      accountId: 'acc-1',
      bundle: valid,
      hash: HASH,
      commit: 'c0ffee',
      baseHash: BASE,
      kind: 'rollback',
      rollbackOf: RUN,
    });
  });
});
