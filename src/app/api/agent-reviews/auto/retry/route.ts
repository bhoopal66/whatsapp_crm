// ============================================================
// POST /api/agent-reviews/auto/retry → { retried } (migration 413)
// Puts the failed automatic reviews of the last 14 days back in the
// queue, for after an outage is fixed. Owner or admin;
// agent_call_review_retry_failed checks it again. 0: every failed call
// is older than that.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';

const NO_STORE = { 'Cache-Control': 'no-store' };

const answer = (body: object, status = 200) =>
  NextResponse.json(body, { status, headers: NO_STORE });

export async function POST() {
  try {
    const ctx = await requireRole('admin');
    const limit = checkRateLimit(
      `agent-review-auto:${ctx.userId}`,
      RATE_LIMITS.adminAction
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { data, error } = await ctx.supabase.rpc(
      'agent_call_review_retry_failed'
    );
    if (error?.code === '42501')
      return answer(
        { error: 'Only an owner or admin can retry call reviews.' },
        403
      );
    if (error) {
      console.error('[agent-reviews] auto retry failed:', error.code);
      return answer({ error: 'The calls could not be put back.' }, 503);
    }
    return answer({ retried: data as number });
  } catch (err) {
    return toErrorResponse(err);
  }
}
