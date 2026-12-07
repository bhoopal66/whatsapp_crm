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
//     one whose words were removed is { status: 'none' } at once;
//  3. a call is read on the caller's client, a chat is asked of
//     agent_review_can_open_chat (the rule the report rpc applies): one
//     they cannot open is { status: 'hidden' } and nothing below runs;
//  4. a call review writes a 'transcript' row to call_access_log first,
//     as reading the call's saved analysis does. Its guard refuses a
//     recording that is not playable (55000) → { status: 'unavailable' },
//     and a role below agent (42501) → { status: 'hidden' }; no rpc;
//  5. agent_review_report, on the caller's client, answers the report
//     → { status: 'ok', … }, or null → { status: 'none' }.
// ============================================================

import { NextResponse } from 'next/server';

import { visibleReviewTargets } from '@/lib/agent-reviews/visible';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import type { CallCoaching, CallInsights } from '@/lib/call-analysis/report';
import { pbxServiceDb } from '@/lib/pbx/admin';
import {
  RecordingLogError,
  UUID,
  logRecordingAccess,
  visibleCall,
} from '@/lib/pbx/calls';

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
      .select('id, kind, call_id, conversation_id, words_removed_at')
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
      words_removed_at: string | null;
    } | null;
    if (!r) return answer({ error: 'Review not found' }, 404);
    // The words were removed: nothing to open, read or log (the list row
    // already says so).
    if (r.words_removed_at) return answer({ status: 'none' });

    // The report is the conversation in other words: only for someone
    // who can open it. A chat is decided by the rule the report rpc
    // applies; a call through the caller's own RLS.
    const target = r.kind === 'call' ? r.call_id : r.conversation_id;
    if (!target) return answer({ status: 'hidden' });
    if (r.kind === 'chat') {
      const open = await ctx.supabase.rpc('agent_review_can_open_chat', {
        p_conversation: target,
      });
      if (open.error) {
        console.error('[agent-reviews] chat check failed:', open.error.code);
        return answer({ error: 'The report could not be loaded.' }, 503);
      }
      if (open.data !== true) return answer({ status: 'hidden' });
    } else {
      const visible = await visibleReviewTargets(ctx.supabase, {
        calls: [target],
        chats: [],
      });
      if (!visible)
        return answer({ error: 'The report could not be loaded.' }, 503);
      if (!visible.calls.has(target)) return answer({ status: 'hidden' });

      // Recorded as reading the call's saved analysis is: the row first.
      const call = await visibleCall(ctx.supabase, target);
      if (!call || call.account_id !== ctx.accountId)
        return answer({ status: 'hidden' });
      try {
        const refused = await logRecordingAccess(
          pbxServiceDb(),
          call,
          ctx.userId,
          'transcript'
        );
        // The log's only response is its 409: the recording is not
        // playable (erased, held, not fetched), so there is nothing to
        // report on. Not an error the reader can retry.
        if (refused) return answer({ status: 'unavailable' });
      } catch (err) {
        // 42501: the guard refuses a role below agent (an HR viewer).
        if (err instanceof RecordingLogError && err.code === '42501')
          return answer({ status: 'hidden' });
        throw err;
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
