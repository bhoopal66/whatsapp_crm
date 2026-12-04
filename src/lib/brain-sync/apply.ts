import type { SupabaseClient } from '@supabase/supabase-js';
import { supabaseAdmin } from '@/lib/ai/admin-client';
import { loadAiConfig } from '@/lib/ai/config';
import type { AiConfig } from '@/lib/ai/types';
import { ingestDocument } from '@/lib/ai/knowledge';
import type { BrainApplySummary, BrainBundle } from './types';

/**
 * Applying a validated bundle: `brain_apply_bundle` (migration 384) does
 * every write in one transaction as the admin (it stamps auth.uid() and
 * checks the role itself); then the knowledge documents it inserted or
 * changed are re-chunked and re-embedded here, outside the transaction,
 * because embedding calls a remote API and takes seconds per document.
 * Re-indexing never fails the apply: the run is committed by then, so a
 * document that could not be indexed is reported in `summary.index`.
 */

export class BrainApplyError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number
  ) {
    super(message);
    this.name = 'BrainApplyError';
  }
}

export type BrainApplyResult =
  | { status: 'applied'; runId: string; summary: BrainApplySummary }
  | { status: 'no_change' };

export interface ApplyBrainBundleArgs {
  /** The admin's own client: the RPC stamps auth.uid() and checks the role. */
  supabase: SupabaseClient;
  accountId: string;
  /** A bundle `validateBundle` returned. */
  bundle: BrainBundle;
  hash: string;
  commit: string | null;
  /** The applied hash the admin previewed against; null = nothing applied. */
  baseHash: string | null;
  kind: 'apply' | 'rollback';
  rollbackOf: string | null;
  /**
   * Apply even when `hash` is already the applied bundle, to repair a CRM
   * that drifted from it (`p_force`; the summary then has `repair`).
   */
  force?: boolean;
}

type DocRef = { key: string; id: string };

type RpcResult =
  | { status: 'no_change' }
  | {
      status: 'applied';
      run_id: string;
      summary: BrainApplySummary;
      reindex: { inserted: DocRef[]; updated: DocRef[] };
    };

/** Documents re-indexed at once: each one is an embeddings round trip. */
const REINDEX_CONCURRENCY = 2;
const INDEX_ERROR_CHARS = 200;

function rpcError(error: { code?: string; message?: string }): BrainApplyError {
  const message = error.message ?? '';
  if (error.code === '40001') {
    return new BrainApplyError(
      'The brain settings changed since this preview. Reload and try again.',
      'stale',
      409
    );
  }
  if (error.code === 'P0001' && message.includes('brain_no_ai_config')) {
    return new BrainApplyError(
      'Set up the AI agent before applying bot settings from the brain.',
      'no_ai_config',
      400
    );
  }
  if (error.code === '42501') {
    return new BrainApplyError(
      'Only an admin can apply the brain.',
      'forbidden',
      403
    );
  }
  if (error.code === '22023') {
    return new BrainApplyError(
      'The database refused the bundle as invalid.',
      'invalid_bundle',
      422
    );
  }
  console.error('[brain-sync/apply] rpc error:', error);
  return new BrainApplyError('Applying the brain failed.', 'apply_failed', 500);
}

/** A short reason for the summary: never the document's text. */
function indexErrorText(err: unknown): string {
  const text = err instanceof Error ? err.message : 'Indexing failed';
  return text.slice(0, INDEX_ERROR_CHARS);
}

async function embeddingsKey(
  accountId: string
): Promise<Pick<AiConfig, 'embeddingsApiKey' | 'embeddingsProvider'> | null> {
  try {
    const config = await loadAiConfig(supabaseAdmin(), accountId, {
      requireActive: false,
    });
    // The key travels with its provider (395): OpenAI or OpenRouter.
    return config?.embeddingsApiKey
      ? {
          embeddingsApiKey: config.embeddingsApiKey,
          embeddingsProvider: config.embeddingsProvider,
        }
      : null;
  } catch (err) {
    // A key that cannot be decrypted still lets word search work.
    console.error('[brain-sync/apply] ai config error:', err);
    return null;
  }
}

async function reindex(
  accountId: string,
  bundle: BrainBundle,
  docs: DocRef[]
): Promise<NonNullable<BrainApplySummary['index']>> {
  const failed: { key: string; error: string }[] = [];
  if (docs.length === 0) return { ok: 0, failed, words_only: false };

  const db = supabaseAdmin();
  const key = await embeddingsKey(accountId);
  const content = new Map(
    (bundle.knowledge ?? []).map((d) => [d.key, d.content])
  );

  let ok = 0;
  let next = 0;
  const worker = async () => {
    while (next < docs.length) {
      const doc = docs[next++];
      const text = content.get(doc.key);
      if (text === undefined) {
        failed.push({ key: doc.key, error: 'Not in the bundle' });
        continue;
      }
      try {
        await ingestDocument(
          db,
          accountId,
          key ?? { embeddingsApiKey: null },
          doc.id,
          text
        );
        ok++;
      } catch (err) {
        failed.push({ key: doc.key, error: indexErrorText(err) });
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(REINDEX_CONCURRENCY, docs.length) }, worker)
  );
  return { ok, failed, words_only: key === null };
}

export async function applyBrainBundle(
  args: ApplyBrainBundleArgs
): Promise<BrainApplyResult> {
  const { supabase, accountId, bundle } = args;
  const { data, error } = await supabase.rpc('brain_apply_bundle', {
    p_account_id: accountId,
    p_base_hash: args.baseHash,
    p_bundle_hash: args.hash,
    p_bundle_commit: args.commit,
    p_bundle: bundle,
    p_kind: args.kind,
    p_rollback_of: args.rollbackOf,
    p_force: args.force ?? false,
  });
  if (error) throw rpcError(error);

  const result = data as RpcResult;
  if (result.status === 'no_change') return { status: 'no_change' };

  const index = await reindex(accountId, bundle, [
    ...result.reindex.inserted,
    ...result.reindex.updated,
  ]);
  const summary: BrainApplySummary = { ...result.summary, index };

  const { error: updErr } = await supabaseAdmin()
    .from('brain_sync_runs')
    .update({ summary })
    .eq('id', result.run_id)
    .eq('account_id', accountId);
  if (updErr) {
    // The bundle is applied; only the run's record of the index is missing.
    console.error('[brain-sync/apply] run summary update error:', updErr);
  }

  return { status: 'applied', runId: result.run_id, summary };
}
