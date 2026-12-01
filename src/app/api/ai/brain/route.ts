import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { brainSyncAccess } from '@/lib/brain-sync/access';
import { bundleSections, catalogueBankCodes } from '@/lib/brain-sync/bundle';
import { diffBundle, previewHasChanges } from '@/lib/brain-sync/diff';
import { readBrainBundle } from '@/lib/brain-sync/source';
import type {
  BrainPreview,
  BrainSnapshot,
  BrainStatusResponse,
  BundleSourceResult,
} from '@/lib/brain-sync/types';

function bundleStatus(read: BundleSourceResult): BrainStatusResponse['bundle'] {
  switch (read.kind) {
    case 'missing':
    case 'corrupt':
      return { state: read.kind, detail: read.detail };
    case 'invalid':
      return { state: 'invalid', hash: read.hash, issues: read.issues };
    case 'ok': {
      const b = read.bundle;
      return {
        state: 'ok',
        hash: read.hash,
        counts: {
          knowledge: b.knowledge?.length ?? 0,
          answers: b.answers?.length ?? 0,
          tests: b.tests?.cases.length ?? 0,
        },
        sections: bundleSections(b),
      };
    }
    default: {
      const never: never = read;
      return never;
    }
  }
}

/**
 * GET /api/ai/brain  (admin+)
 *
 * The Brain tab: what the server mirror fetched from the company brain,
 * what the CRM has applied, and — when the fetched bundle is valid and
 * not the applied one — a preview of what Apply would change. When it
 * is the applied one, `drift` says whether the CRM still matches it.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('admin');

    const access = brainSyncAccess(accountId);
    if (!access.enabled) {
      const off: BrainStatusResponse = {
        enabled: false,
        reason: access.reason,
        mirror: null,
        bundle: null,
        applied: null,
        drift: false,
        preview: null,
        runs: [],
        tests: null,
      };
      return NextResponse.json(off);
    }

    const [read, snap] = await Promise.all([
      readBrainBundle(access.dir, { bankCodes: catalogueBankCodes() }),
      supabase.rpc('brain_sync_snapshot', { p_account_id: accountId }),
    ]);
    if (snap.error) {
      console.error('[ai/brain GET] snapshot error:', snap.error);
      return NextResponse.json(
        { error: 'Could not load the brain sync status.' },
        { status: 500 }
      );
    }
    const snapshot = snap.data as BrainSnapshot;

    // The applied bundle is diffed too: anything it would still change
    // is drift (edited or deleted here since), which a forced re-apply
    // repairs.
    let preview: BrainPreview | null = null;
    let drift = false;
    if (read.kind === 'ok') {
      const diff = diffBundle(read.bundle, snapshot);
      if (read.hash !== snapshot.applied?.hash) preview = diff;
      else if (previewHasChanges(diff)) {
        drift = true;
        preview = diff;
      }
    }

    const body: BrainStatusResponse = {
      enabled: true,
      mirror: read.mirror,
      bundle: bundleStatus(read),
      applied: snapshot.applied,
      drift,
      preview,
      runs: snapshot.runs,
      tests: snapshot.tests,
    };
    return NextResponse.json(body);
  } catch (err) {
    return toErrorResponse(err);
  }
}
