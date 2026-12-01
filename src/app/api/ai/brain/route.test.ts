import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  brainSyncAccess: vi.fn(),
  readBrainBundle: vi.fn(),
  diffBundle: vi.fn(),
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
vi.mock('@/lib/brain-sync/access', () => ({
  brainSyncAccess: mocks.brainSyncAccess,
}));
vi.mock('@/lib/brain-sync/source', () => ({
  readBrainBundle: mocks.readBrainBundle,
}));
vi.mock('@/lib/brain-sync/diff', async () => ({
  ...(await vi.importActual<typeof import('@/lib/brain-sync/diff')>(
    '@/lib/brain-sync/diff'
  )),
  diffBundle: mocks.diffBundle,
}));

import { GET } from './route';
import type {
  BrainBundle,
  BrainPreview,
  BrainSnapshot,
} from '@/lib/brain-sync/types';

const HASH = 'a'.repeat(64);
const mirror = {
  repo: 'brain',
  branch: 'main',
  commit: 'c0ffee',
  committed_at: null,
  fetched_at: null,
  ok: true,
  error: null,
};
const bundle: BrainBundle = {
  format: 'taamul-brain-crm-bundle',
  version: 1,
  knowledge: [{ key: 'fees', title: 'Fees', content: 'text' }],
  tests: { handoff_flags: [], cases: [] },
};
const snapshot = {
  bot: null,
  partner_banks: null,
  managed_docs: [],
  answers: [],
  applied: {
    hash: 'b'.repeat(64),
    commit: null,
    at: '2026-12-01T00:00:00Z',
    by_name: 'Admin',
    managed: [],
  },
  runs: [],
  tests: null,
} satisfies BrainSnapshot;

/** A preview of the applied bundle with nothing left to change. */
const cleanPreview: BrainPreview = {
  bot: [],
  partner_banks: null,
  knowledge: { added: [], changed: [], removed: [], unchanged: 1 },
  answers: { added: [], changed: [], removed: [], unchanged: 3 },
  tests: { cases: 4, hard: 1 },
  blocking: [],
};

function admin(snap: { data: unknown; error: unknown }) {
  const rpc = vi.fn().mockResolvedValue(snap);
  mocks.requireRole.mockResolvedValue({
    supabase: { rpc },
    accountId: 'acc-1',
    userId: 'u1',
  });
  return rpc;
}

describe('GET /api/ai/brain', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.brainSyncAccess.mockReturnValue({ enabled: true, dir: '/brain' });
  });

  it('answers the off state without reading anything', async () => {
    const rpc = admin({ data: null, error: null });
    mocks.brainSyncAccess.mockReturnValue({
      enabled: false,
      reason: 'not_allowed',
    });

    const res = await GET();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      enabled: false,
      reason: 'not_allowed',
      mirror: null,
      bundle: null,
      applied: null,
      drift: false,
      preview: null,
      runs: [],
      tests: null,
    });
    expect(rpc).not.toHaveBeenCalled();
    expect(mocks.readBrainBundle).not.toHaveBeenCalled();
  });

  it('previews a valid bundle that is not the applied one', async () => {
    const rpc = admin({ data: snapshot, error: null });
    mocks.readBrainBundle.mockResolvedValue({
      kind: 'ok',
      hash: HASH,
      bundle,
      mirror,
    });
    mocks.diffBundle.mockReturnValue({ blocking: [] });

    const res = await GET();
    const body = await res.json();

    expect(rpc).toHaveBeenCalledWith('brain_sync_snapshot', {
      p_account_id: 'acc-1',
    });
    expect(mocks.diffBundle).toHaveBeenCalledWith(bundle, snapshot);
    expect(body).toEqual({
      enabled: true,
      mirror,
      bundle: {
        state: 'ok',
        hash: HASH,
        counts: { knowledge: 1, answers: 0, tests: 0 },
        sections: ['knowledge', 'tests'],
      },
      applied: snapshot.applied,
      drift: false,
      preview: { blocking: [] },
      runs: [],
      tests: null,
    });
  });

  it('reports drift when the CRM no longer matches the applied bundle', async () => {
    const applied = {
      ...snapshot,
      applied: { ...snapshot.applied, hash: HASH },
    };
    admin({ data: applied, error: null });
    mocks.readBrainBundle.mockResolvedValue({
      kind: 'ok',
      hash: HASH,
      bundle,
      mirror,
    });
    const drifted = {
      ...cleanPreview,
      knowledge: {
        added: [{ key: 'fees', title: 'Fees' }],
        changed: [],
        removed: [],
        unchanged: 0,
      },
    };
    mocks.diffBundle.mockReturnValue(drifted);

    const body = await (await GET()).json();

    expect(mocks.diffBundle).toHaveBeenCalledWith(bundle, applied);
    expect(body).toMatchObject({ drift: true, preview: drifted });
  });

  it.each([
    ['a bot field', { bot: [{ field: 'system_prompt', from: 'x', to: 'y' }] }],
    ['partner banks', { partner_banks: { from: null, to: ['ENBD'] } }],
    [
      'an answer',
      {
        answers: {
          added: [],
          changed: [],
          removed: [{ ref: 'KB-001', question: 'Q?' }],
          unchanged: 0,
        },
      },
    ],
  ])('counts %s as drift', async (_n, patch) => {
    admin({
      data: { ...snapshot, applied: { ...snapshot.applied, hash: HASH } },
      error: null,
    });
    mocks.readBrainBundle.mockResolvedValue({
      kind: 'ok',
      hash: HASH,
      bundle,
      mirror,
    });
    mocks.diffBundle.mockReturnValue({ ...cleanPreview, ...patch });

    expect((await (await GET()).json()).drift).toBe(true);
  });

  it('shows no preview for the applied bundle, and passes an invalid one through', async () => {
    admin({
      data: { ...snapshot, applied: { ...snapshot.applied, hash: HASH } },
      error: null,
    });
    mocks.readBrainBundle.mockResolvedValueOnce({
      kind: 'ok',
      hash: HASH,
      bundle,
      mirror,
    });
    // Unchanged sections and a test count are not drift.
    mocks.diffBundle.mockReturnValue(cleanPreview);
    const same = await (await GET()).json();
    expect(same).toMatchObject({ drift: false, preview: null });

    const issues = [{ path: 'answers[0].ref', message: 'bad ref' }];
    mocks.readBrainBundle.mockResolvedValueOnce({
      kind: 'invalid',
      hash: HASH,
      issues,
      mirror,
    });
    const body = await (await GET()).json();
    expect(body.bundle).toEqual({ state: 'invalid', hash: HASH, issues });
    expect(body.preview).toBeNull();
    expect(mocks.diffBundle).toHaveBeenCalledTimes(1);
  });

  it('answers 500 without echoing a snapshot error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    admin({ data: null, error: { code: 'XX000', message: 'secret detail' } });
    mocks.readBrainBundle.mockResolvedValue({
      kind: 'missing',
      detail: 'no bundle',
      mirror: null,
    });

    const res = await GET();

    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain('secret detail');
  });
});
