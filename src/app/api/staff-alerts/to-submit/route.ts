// POST /api/staff-alerts/to-submit — "Send now" for the cases that stay in
// To submit (migration 438): today's summary to everyone who has not had
// theirs, for the caller's active workspace. Owner / admin. The SQL keeps
// it to one per person, step and day. -> 200 { sent, failed }

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { runToSubmitAlerts } from '@/lib/staff-alerts/to-submit-run';

export async function POST() {
  try {
    const { accountId, userId } = await requireRole('admin');
    return NextResponse.json(
      await runToSubmitAlerts(supabaseAdmin(), { accountId, userId })
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
