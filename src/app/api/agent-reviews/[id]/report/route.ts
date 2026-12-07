// ============================================================
// GET /api/agent-reviews/{reviewId}/report — a review's AI report
// (migration 403, docs/agent-reviews.md "Who does what").
//
// The report (insights, ai_coaching) is made from the customer's words,
// so it opens only for someone who can open the reviewed call or chat,
// however many reviews they may read. `authenticated` cannot select
// those columns; only agent_review_report hands them out. In order:
//  1. the list's access: someone the list refuses (the reviewed agent,
//     anyone without review or view access) is refused the same way;
//  2. the review is read on the caller's client: one RLS hides is 404;
//  3. the call or chat is read on the caller's client: one they cannot
//     open is { status: 'hidden' } and nothing below runs;
//  4. a call review writes a 'transcript' row to call_access_log first,
//     as reading the call's saved analysis does (its guard refuses a
//     recording that is not playable: 409, nothing read);
//  5. agent_review_report, on the caller's client, answers the report
//     → { status: 'ok', … }, or null → { status: 'none' }.
// ============================================================

import { NextResponse } from 'next/server';

import { visibleReviewTargets } from '@/lib/agent-reviews/visible';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import type { CallCoaching, CallInsights } from '@/lib/call-analysis/report';
import { pbxServiceDb } from '@/lib/pbx/admin';
import { UUID, logRecordingAccess, visibleCall } from '@/lib/pbx/calls';

const NO_STORE = { 'Cache-Control': 'no-store' };

const answer = (body: object, status = 200) =>
  NextResponse.json(body, { status, headers: NO_STORE });

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireRole('viewer');
    const access = await ctx.supabase.rpc('agent_review_access');
    const a = (access.data ?? {}) as {
      can_review?: boolean;
      sees_all?: boolean;
    };
    if (access.error || (!a.can_review && !a.sees_all))
      return answer(
        { error: 'Agent reviews are for team leaders, HR and admins.' },
        403
      );

    const { id } = await context.params;
    if (!UUID.test(id)) return answer({ error: 'Review not found' }, 400);

    const { data: review, error: readError } = await ctx.supabase
      .from('agent_reviews')
      .select('id, kind, call_id, conversation_id')
      .eq('id', id)
      .eq('account_id', ctx.accountId)
      .maybeSingle();
    if (readError)
      return answer({ error: 'The report could not be loaded.' }, 503);
    const r = review as {
      id: string;
      kind: 'call' | 'chat';
      call_id: string | null;
      conversation_id: string | null;
    } | null;
    if (!r) return answer({ error: 'Review not found' }, 404);

    // The report is the conversation in other words: only for someone
    // who can open that conversation, through their own RLS.
    const target = r.kind === 'call' ? r.call_id : r.conversation_id;
    const visible = target
      ? await visibleReviewTargets(ctx.supabase, {
          calls: r.kind === 'call' ? [target] : [],
          chats: r.kind === 'chat' ? [target] : [],
        })
      : { calls: new Set<string>(), chats: new Set<string>() };
    if (!visible)
      return answer({ error: 'The report could not be loaded.' }, 503);
    if (
      !target ||
      !(r.kind === 'call' ? visible.calls : visible.chats).has(target)
    )
      return answer({ status: 'hidden' });

    if (r.kind === 'call') {
      // Recorded as reading the call's saved analysis is: the row first.
      const call = await visibleCall(ctx.supabase, target);
      if (!call || call.account_id !== ctx.accountId)
        return answer({ status: 'hidden' });
      const refused = await logRecordingAccess(
        pbxServiceDb(),
        call,
        ctx.userId,
        'transcript'
      );
      if (refused) {
        refused.headers.set('Cache-Control', 'no-store');
        return refused;
      }
    }

    const { data, error } = await ctx.supabase.rpc('agent_review_report', {
      p_review: id,
    });
    if (error) {
      console.error('[agent-reviews] report failed:', error.code);
      return answer({ error: 'The report could not be loaded.' }, 503);
    }
    const report = data as {
      insights?: CallInsights | null;
      ai_coaching?: CallCoaching | null;
    } | null;
    if (!report?.insights) return answer({ status: 'none' });
    return answer({
      status: 'ok',
      insights: report.insights,
      ai_coaching: report.ai_coaching ?? null,
    });
  } catch (err) {
    const res = toErrorResponse(err);
    res.headers.set('Cache-Control', 'no-store');
    return res;
  }
}
