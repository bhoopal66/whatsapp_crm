import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  loadAiConfig: vi.fn(),
  ingestDocument: vi.fn(),
}));

vi.mock('@/lib/ai/admin-client', () => ({
  supabaseAdmin: () => ({ from: mocks.from }),
}));
vi.mock('@/lib/ai/config', () => ({ loadAiConfig: mocks.loadAiConfig }));
vi.mock('@/lib/ai/knowledge', () => ({
  ingestDocument: mocks.ingestDocument,
}));

import { applyBrainBundle, BrainApplyError } from './apply';
import type { BrainApplySummary, BrainBundle } from './types';

const HASH = 'a'.repeat(64);
const BASE = 'b'.repeat(64);

const bundle: BrainBundle = {
  format: 'taamul-brain-crm-bundle',
  version: 1,
  knowledge: [
    { key: 'fees', title: 'Fees', content: 'fees text' },
    { key: 'loans', title: 'Loans', content: 'loans text' },
    { key: 'kept', title: 'Kept', content: 'kept text' },
  ],
};

const summary: BrainApplySummary = {
  bot_changed: [],
  banks_changed: false,
  knowledge: { added: 1, changed: 1, removed: 0, unchanged: 1 },
  answers: {
    added: 0,
    changed: 0,
    removed: 0,
    unchanged: 0,
    demoted: 0,
    issues: 0,
  },
};

function updateChain() {
  const calls: [string, unknown[]][] = [];
  const builder: Record<string, unknown> = {};
  for (const m of ['update', 'eq']) {
    builder[m] = (...args: unknown[]) => {
      calls.push([m, args]);
      return builder;
    };
  }
  builder.then = (resolve: (v: unknown) => unknown) => resolve({ error: null });
  return { builder, calls };
}

function client(result: { data: unknown; error: unknown }) {
  const rpc = vi.fn().mockResolvedValue(result);
  return { rpc, supabase: { rpc } as unknown as SupabaseClient };
}

function args(supabase: SupabaseClient) {
  return {
    supabase,
    accountId: 'acc-1',
    bundle,
    hash: HASH,
    commit: 'c0ffee',
    baseHash: BASE,
    kind: 'apply' as const,
    rollbackOf: null,
  };
}

const applied = {
  status: 'applied',
  run_id: 'run-1',
  summary,
  reindex: {
    inserted: [{ key: 'fees', id: 'doc-1' }],
    updated: [{ key: 'loans', id: 'doc-2' }],
  },
};

describe('applyBrainBundle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadAiConfig.mockResolvedValue({ embeddingsApiKey: 'sk-emb' });
  });

  it('re-indexes the inserted and updated documents and records a failure', async () => {
    const run = updateChain();
    mocks.from.mockReturnValue(run.builder);
    mocks.ingestDocument.mockImplementation(
      async (_db, _acc, _cfg, id: string) => {
        if (id === 'doc-2') throw new Error('x'.repeat(500));
      }
    );
    const { rpc, supabase } = client({ data: applied, error: null });

    const result = await applyBrainBundle(args(supabase));

    expect(rpc).toHaveBeenCalledWith('brain_apply_bundle', {
      p_account_id: 'acc-1',
      p_base_hash: BASE,
      p_bundle_hash: HASH,
      p_bundle_commit: 'c0ffee',
      p_bundle: bundle,
      p_kind: 'apply',
      p_rollback_of: null,
      p_force: false,
    });
    expect(mocks.ingestDocument).toHaveBeenCalledTimes(2);
    expect(mocks.ingestDocument).toHaveBeenCalledWith(
      expect.anything(),
      'acc-1',
      { embeddingsApiKey: 'sk-emb' },
      'doc-1',
      'fees text'
    );
    expect(mocks.ingestDocument).toHaveBeenCalledWith(
      expect.anything(),
      'acc-1',
      { embeddingsApiKey: 'sk-emb' },
      'doc-2',
      'loans text'
    );
    const index = {
      ok: 1,
      failed: [{ key: 'loans', error: 'x'.repeat(200) }],
      words_only: false,
    };
    expect(result).toEqual({
      status: 'applied',
      runId: 'run-1',
      summary: { ...summary, index },
    });
    expect(mocks.from).toHaveBeenCalledWith('brain_sync_runs');
    expect(run.calls).toEqual([
      ['update', [{ summary: { ...summary, index } }]],
      ['eq', ['id', 'run-1']],
      ['eq', ['account_id', 'acc-1']],
    ]);
  });

  it('indexes for word search only when the AI config cannot be read', async () => {
    mocks.from.mockReturnValue(updateChain().builder);
    mocks.loadAiConfig.mockRejectedValue(new Error('bad decrypt'));
    mocks.ingestDocument.mockResolvedValue(undefined);
    const { supabase } = client({ data: applied, error: null });

    const result = await applyBrainBundle(args(supabase));

    expect(mocks.ingestDocument).toHaveBeenCalledWith(
      expect.anything(),
      'acc-1',
      { embeddingsApiKey: null },
      'doc-1',
      'fees text'
    );
    expect(result.status === 'applied' && result.summary.index).toEqual({
      ok: 2,
      failed: [],
      words_only: true,
    });
  });

  it('passes force to the RPC and keeps the repair flag', async () => {
    mocks.from.mockReturnValue(updateChain().builder);
    mocks.ingestDocument.mockResolvedValue(undefined);
    const { rpc, supabase } = client({
      data: { ...applied, summary: { ...summary, repair: true } },
      error: null,
    });

    const result = await applyBrainBundle({ ...args(supabase), force: true });

    expect(rpc).toHaveBeenCalledWith(
      'brain_apply_bundle',
      expect.objectContaining({ p_force: true })
    );
    expect(result.status === 'applied' && result.summary.repair).toBe(true);
  });

  it('re-indexes nothing when the bundle changes nothing', async () => {
    const { supabase } = client({ data: { status: 'no_change' }, error: null });

    await expect(applyBrainBundle(args(supabase))).resolves.toEqual({
      status: 'no_change',
    });
    expect(mocks.ingestDocument).not.toHaveBeenCalled();
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it.each([
    [{ code: '40001', message: 'brain_stale' }, 409, 'stale'],
    [
      { code: 'P0001', message: 'brain_no_ai_config: set up AI' },
      400,
      'no_ai_config',
    ],
    [{ code: '42501', message: 'denied' }, 403, 'forbidden'],
    [{ code: '22023', message: 'bad bundle' }, 422, 'invalid_bundle'],
    [{ code: 'P0001', message: 'something else' }, 500, 'apply_failed'],
    [{ code: '08006', message: 'secret internals' }, 500, 'apply_failed'],
  ])('maps the RPC error %o to %i', async (error, status, code) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { supabase } = client({ data: null, error });

    const err = await applyBrainBundle(args(supabase)).catch((e) => e);

    expect(err).toBeInstanceOf(BrainApplyError);
    expect(err).toMatchObject({ status, code });
    expect(err.message).not.toContain(error.message);
    expect(mocks.ingestDocument).not.toHaveBeenCalled();
  });
});
