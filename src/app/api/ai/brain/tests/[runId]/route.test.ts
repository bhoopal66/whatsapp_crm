import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  brainSyncAccess: vi.fn(),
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

import { GET } from './route';

const RUN_ID = '6f1c2a3b-1d2e-4f50-8a9b-0c1d2e3f4a5b';
const ctx = (runId: string) => ({ params: Promise.resolve({ runId }) });
const req = () => new Request('http://x');

/** A chainable builder per table, answering the queued result. */
function fakeSupabase(results: Record<string, { data: unknown }>) {
  const calls: Record<string, [string, unknown[]][]> = {};
  const from = (table: string) => {
    const log: [string, unknown[]][] = (calls[table] = []);
    const builder: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'order']) {
      builder[m] = (...args: unknown[]) => {
        log.push([m, args]);
        return builder;
      };
    }
    const answer = { ...results[table], error: null };
    builder.maybeSingle = () => Promise.resolve(answer);
    builder.then = (resolve: (v: unknown) => unknown) => resolve(answer);
    return builder;
  };
  return { supabase: { from }, calls };
}

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.brainSyncAccess.mockReturnValue({ enabled: true, dir: '/x' });
});

describe('GET /api/ai/brain/tests/[runId]', () => {
  it('answers 503 with the reason when brain sync is off', async () => {
    mocks.requireRole.mockResolvedValue({
      supabase: fakeSupabase({}).supabase,
      accountId: 'a1',
    });
    mocks.brainSyncAccess.mockReturnValue({
      enabled: false,
      reason: 'not_allowed',
    });
    const res = await GET(req(), ctx(RUN_ID));
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe('not_allowed');
  });

  it('answers 404 for a malformed id and for a run not found', async () => {
    const db = fakeSupabase({ brain_test_runs: { data: null } });
    mocks.requireRole.mockResolvedValue({
      supabase: db.supabase,
      accountId: 'a1',
    });
    const bad = await GET(req(), ctx('nope'));
    expect(bad.status).toBe(404);
    expect((await bad.json()).code).toBe('run_not_found');
    expect(db.calls.brain_test_runs).toBeUndefined();

    const missing = await GET(req(), ctx(RUN_ID));
    expect(missing.status).toBe(404);
  });

  it('returns the run with done = number of results', async () => {
    const db = fakeSupabase({
      brain_test_runs: { data: { id: RUN_ID, status: 'running', total: 5 } },
      brain_test_results: {
        data: [{ test_id: 'T001' }, { test_id: 'T002' }],
      },
    });
    mocks.requireRole.mockResolvedValue({
      supabase: db.supabase,
      accountId: 'a1',
    });
    const res = await GET(req(), ctx(RUN_ID));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.run).toMatchObject({ id: RUN_ID, total: 5, done: 2 });
    expect(body.results).toHaveLength(2);
    expect(db.calls.brain_test_runs).toContainEqual([
      'eq',
      ['account_id', 'a1'],
    ]);
    expect(db.calls.brain_test_results).toContainEqual([
      'order',
      ['test_id', { ascending: true }],
    ]);
  });
});
