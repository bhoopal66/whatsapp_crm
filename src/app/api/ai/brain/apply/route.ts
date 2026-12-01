import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { brainSyncAccess } from '@/lib/brain-sync/access';
import { applyBrainBundle, BrainApplyError } from '@/lib/brain-sync/apply';
import { catalogueBankCodes } from '@/lib/brain-sync/bundle';
import { readBrainBundle } from '@/lib/brain-sync/source';
import { SHA256_HEX_RE } from '@/lib/brain-sync/types';

/**
 * POST /api/ai/brain/apply  (admin+)
 *
 * Body `{ bundle_hash, base_hash }`: the bundle the admin previewed and
 * the applied hash it was previewed against (null = nothing applied).
 * The bundle is read again from the mirror and applied only if it is
 * still the one previewed; `brain_apply_bundle` refuses (409 'stale')
 * when the applied hash moved meanwhile. Optional `force: true` applies
 * the bundle even when it is already the applied one, to repair drift
 * (the run's summary then carries `repair: true`).
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin');
    const limit = checkRateLimit(`ai-brain:${userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as {
      bundle_hash?: unknown;
      base_hash?: unknown;
      force?: unknown;
    } | null;
    const bundleHash = body?.bundle_hash;
    const baseHash = body?.base_hash;
    const force = body?.force === undefined ? false : body.force;
    if (typeof force !== 'boolean') {
      return NextResponse.json(
        { error: 'force must be a boolean' },
        { status: 400 }
      );
    }
    if (
      typeof bundleHash !== 'string' ||
      !SHA256_HEX_RE.test(bundleHash) ||
      !(
        baseHash === null ||
        (typeof baseHash === 'string' && SHA256_HEX_RE.test(baseHash))
      )
    ) {
      return NextResponse.json(
        { error: 'bundle_hash and base_hash are required' },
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

    const read = await readBrainBundle(access.dir, {
      bankCodes: catalogueBankCodes(),
    });
    if (read.kind === 'missing' || read.kind === 'corrupt') {
      return NextResponse.json(
        { error: 'No usable bundle has been fetched.', code: 'no_bundle' },
        { status: 503 }
      );
    }
    if (read.kind === 'invalid') {
      return NextResponse.json(
        {
          error: 'The fetched bundle is not valid.',
          code: 'invalid_bundle',
          issues: read.issues,
        },
        { status: 422 }
      );
    }
    if (read.hash !== bundleHash) {
      return NextResponse.json(
        {
          error: 'A newer bundle was fetched. Review the preview again.',
          code: 'bundle_changed',
        },
        { status: 409 }
      );
    }

    const result = await applyBrainBundle({
      supabase,
      accountId,
      bundle: read.bundle,
      hash: read.hash,
      commit: read.mirror?.commit ?? null,
      baseHash,
      kind: 'apply',
      rollbackOf: null,
      force,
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
