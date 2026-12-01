import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/ai/admin-client';
import { brainSyncAccess } from '@/lib/brain-sync/access';
import {
  BrainTestError,
  cancelBrainTestRun,
} from '@/lib/brain-sync/test-runner';

type Params = { params: Promise<{ runId: string }> };

/** POST /api/ai/brain/tests/[runId]/cancel  (admin+) */
export async function POST(_request: Request, { params }: Params) {
  try {
    const { accountId } = await requireRole('admin');
    const access = brainSyncAccess(accountId);
    if (!access.enabled) {
      return NextResponse.json(
        { error: 'Brain sync is not available here.', code: access.reason },
        { status: 503 }
      );
    }
    const { runId } = await params;
    await cancelBrainTestRun({ admin: supabaseAdmin(), accountId, runId });
    return NextResponse.json({ ok: true });
  } catch (err) {
    if (err instanceof BrainTestError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status }
      );
    }
    return toErrorResponse(err);
  }
}
