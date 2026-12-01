import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { brainSyncAccess } from '@/lib/brain-sync/access';
import { applyBrainBundle, BrainApplyError } from '@/lib/brain-sync/apply';
import { catalogueBankCodes, validateBundle } from '@/lib/brain-sync/bundle';
import { SHA256_HEX_RE } from '@/lib/brain-sync/types';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * POST /api/ai/brain/rollback  (admin+)
 *
 * Body `{ run_id, base_hash }`: re-applies the bundle an earlier applied
 * run stored, as a new 'rollback' run. The stored bundle is validated
 * again (the bank catalogue may have moved since), and `base_hash`
 * guards against a concurrent apply exactly as Apply's does.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin');
    const limit = checkRateLimit(`ai-brain:${userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as {
      run_id?: unknown;
      base_hash?: unknown;
    } | null;
    const runId = body?.run_id;
    const baseHash = body?.base_hash;
    if (
      typeof runId !== 'string' ||
      !UUID_RE.test(runId) ||
      !(
        baseHash === null ||
        (typeof baseHash === 'string' && SHA256_HEX_RE.test(baseHash))
      )
    ) {
      return NextResponse.json(
        { error: 'run_id and base_hash are required' },
        { status: 400 }
      );
    }

    const access = brainSyncAccess(accountId);
    if (!access.enabled) {
      return NextResponse.json(
        { error: 'Brain sync is not available.', code: access.reason },
        { status: 503 }
      );
    }

    const { data: run, error } = await supabase
      .from('brain_sync_runs')
      .select('id, status, bundle_hash, bundle_commit, bundle')
      .eq('id', runId)
      .eq('account_id', accountId)
      .maybeSingle();
    if (error) {
      console.error('[ai/brain/rollback] run read error:', error);
      return NextResponse.json(
        { error: 'Could not load the run.' },
        { status: 500 }
      );
    }
    if (!run || run.status !== 'applied' || !run.bundle) {
      return NextResponse.json(
        { error: 'That version cannot be restored.', code: 'run_not_found' },
        { status: 404 }
      );
    }

    const valid = validateBundle(run.bundle, {
      bankCodes: catalogueBankCodes(),
    });
    if (!valid.ok) {
      return NextResponse.json(
        {
          error: 'That version is no longer valid.',
          code: 'invalid_bundle',
          issues: valid.issues,
        },
        { status: 422 }
      );
    }

    const result = await applyBrainBundle({
      supabase,
      accountId,
      bundle: valid.bundle,
      hash: run.bundle_hash as string,
      commit: (run.bundle_commit as string | null) ?? null,
      baseHash,
      kind: 'rollback',
      rollbackOf: runId,
    });
    if (result.status === 'no_change') {
      return NextResponse.json({ status: 'no_change' });
    }
    return NextResponse.json({
      status: 'applied',
      run_id: result.runId,
      summary: result.summary,
    });
  } catch (err) {
    if (err instanceof BrainApplyError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status }
      );
    }
    return toErrorResponse(err);
  }
}
