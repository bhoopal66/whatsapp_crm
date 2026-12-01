import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/ai/admin-client';
import { brainSyncAccess } from '@/lib/brain-sync/access';
import {
  BrainTestError,
  startBrainTestRun,
} from '@/lib/brain-sync/test-runner';

/** POST /api/ai/brain/tests  (admin+) — queue a run of the chat tests. */
export async function POST() {
  try {
    const { accountId, userId } = await requireRole('admin');
    const access = brainSyncAccess(accountId);
    if (!access.enabled) {
      return NextResponse.json(
        { error: 'Brain sync is not available here.', code: access.reason },
        { status: 503 }
      );
    }
    const { runId } = await startBrainTestRun({
      admin: supabaseAdmin(),
      accountId,
      userId,
    });
    return NextResponse.json({ run_id: runId });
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
