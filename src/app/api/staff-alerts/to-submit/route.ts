// POST /api/staff-alerts/to-submit — "Send now" for the cases that stay in
// To submit (migration 438): today's summary to everyone who has not had
// theirs, for the caller's active workspace. Owner / admin. The SQL keeps
// it to one per person, step and day.
// -> 200 { sent, failed }, with running: true when it is still sending

import { after, NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { runToSubmitAlerts } from '@/lib/staff-alerts/to-submit-run';

/** Cloudflare gives up on a request after 100 s; a run may take longer. */
const ANSWER_MS = 45_000;

export async function POST() {
  try {
    const { accountId, userId } = await requireRole('admin');
    const run = runToSubmitAlerts(supabaseAdmin(), { accountId, userId });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const out = await Promise.race([
      run,
      new Promise<null>((done) => {
        timer = setTimeout(() => done(null), ANSWER_MS);
      }),
    ]).finally(() => clearTimeout(timer));
    if (out) return NextResponse.json(out);
    after(() =>
      run.catch((err) =>
        console.error(
          '[staff-alerts] send now failed:',
          err instanceof Error ? err.message : err
        )
      )
    );
    return NextResponse.json({ sent: 0, failed: 0, running: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
