// ============================================================
// Agent reviews (migration 403, docs/agent-reviews.md).
//
// GET  /api/agent-reviews
//   → { access, newAgents, reviews }  what the screen shows this person:
//   their access (can_review / sees_all), the new agents they may see,
//   and the reviews RLS hands them (agent_review_can_view: the agent's
//   team leader, the reviewer, HR roles, admins and owners). Scores and
//   notes only: the AI report (insights, ai_coaching) is not selectable
//   here; it opens per review from GET /api/agent-reviews/{id}/report,
//   only for someone who can open that call or chat.
//
// POST /api/agent-reviews  { agentId, kind, targetId, reviewerScore,
//                            notes?, analysis?, pass? }
//   Saves a review, final: there is no edit and no delete, anywhere.
//   agent_review_create (service role, the signed-in person named as
//   the actor) checks every rule again: the caller leads the agent's
//   team, the agent is in their first 30 days, fewer than three
//   reviews, the conversation is theirs from that window; the route first
//   checks the leader's own client (RLS) can open it. The AI report
//   is kept only with the pass the analyse route signed for exactly this
//   person, agent and conversation, so its score is the AI's.
// ============================================================

import { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/ai/admin-client';
import { verifyAnalysis } from '@/lib/agent-reviews/signature';
import { visibleReviewTargets } from '@/lib/agent-reviews/visible';
import {
  REVIEW_NOTES_MAX,
  REVIEW_REFUSALS,
  reviewRefusal,
} from '@/lib/agent-reviews/types';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { UUID } from '@/lib/pbx/calls';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';

const NO_STORE = { 'Cache-Control': 'no-store' };
const REVIEW_COLUMNS =
  'id, agent_id, reviewer_id, kind, call_id, conversation_id, happened_at, ai_score, reviewer_score, reviewer_notes, words_removed_at, created_at';

export async function GET() {
  try {
    const ctx = await requireRole('viewer');
    const [access, agents, reviews] = await Promise.all([
      ctx.supabase.rpc('agent_review_access'),
      ctx.supabase.rpc('agent_review_new_agents'),
      ctx.supabase
        .from('agent_reviews')
        .select(REVIEW_COLUMNS)
        .eq('account_id', ctx.accountId)
        .order('created_at', { ascending: false })
        .limit(300),
    ]);
    const a = (access.data ?? {}) as {
      can_review?: boolean;
      sees_all?: boolean;
    };
    if (access.error || (!a.can_review && !a.sees_all))
      return NextResponse.json(
        { error: 'Agent reviews are for team leaders, HR and admins.' },
        { status: 403 }
      );
    if (agents.error || reviews.error)
      return NextResponse.json(
        { error: 'Agent reviews could not be loaded.' },
        { status: 503 }
      );
    const rows = (reviews.data ?? []) as {
      agent_id: string;
      reviewer_id: string;
    }[];
    const newAgents = (agents.data ?? []) as { user_id: string }[];
    // Names of everyone on screen, through RLS (members read members).
    const ids = [
      ...new Set([
        ...rows.flatMap((r) => [r.agent_id, r.reviewer_id]),
        ...newAgents.map((n) => n.user_id),
      ]),
    ];
    const names: Record<string, string | null> = {};
    if (ids.length) {
      const { data } = await ctx.supabase
        .from('profiles')
        .select('user_id, full_name')
        .eq('account_id', ctx.accountId)
        .in('user_id', ids);
      for (const p of (data ?? []) as {
        user_id: string;
        full_name: string | null;
      }[])
        names[p.user_id] = p.full_name;
    }
    return NextResponse.json(
      {
        access: { can_review: !!a.can_review, sees_all: !!a.sees_all },
        newAgents,
        reviews: rows,
        names,
      },
      { headers: NO_STORE }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('team_leader');
    const limit = checkRateLimit(
      `agent-review:${ctx.userId}`,
      RATE_LIMITS.adminAction
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    const agentId = body?.agentId;
    const kind = body?.kind;
    const targetId = body?.targetId;
    const score = body?.reviewerScore;
    const notes = typeof body?.notes === 'string' ? body.notes.trim() : '';
    if (
      typeof agentId !== 'string' ||
      !UUID.test(agentId) ||
      (kind !== 'call' && kind !== 'chat') ||
      typeof targetId !== 'string' ||
      !UUID.test(targetId)
    )
      return NextResponse.json(
        { error: 'Pick a conversation to review.' },
        { status: 400 }
      );
    if (
      typeof score !== 'number' ||
      !Number.isInteger(score) ||
      score < 1 ||
      score > 10
    )
      return NextResponse.json(
        { error: 'Give a score from 1 to 10.', code: 'bad_score' },
        { status: 400 }
      );
    if (notes.length > REVIEW_NOTES_MAX)
      return NextResponse.json(
        { error: `Notes are at most ${REVIEW_NOTES_MAX} characters.` },
        { status: 400 }
      );

    // A conversation the leader cannot open is not theirs to review.
    const visible = await visibleReviewTargets(ctx.supabase, {
      calls: kind === 'call' ? [targetId] : [],
      chats: kind === 'chat' ? [targetId] : [],
    });
    if (!visible)
      return NextResponse.json(
        { error: 'The review could not be saved.' },
        { status: 503 }
      );
    if (!(kind === 'call' ? visible.calls : visible.chats).has(targetId))
      return NextResponse.json(
        { error: 'not_agents_conversation', code: 'not_agents_conversation' },
        { status: 404 }
      );

    // The AI part only with its pass; a report without one is refused,
    // never saved as if the AI had written it.
    let analysis = null;
    if (body?.analysis != null) {
      analysis = verifyAnalysis(
        {
          userId: ctx.userId,
          accountId: ctx.accountId,
          agentId,
          kind,
          targetId,
        },
        body.analysis,
        body.pass
      );
      if (!analysis)
        return NextResponse.json(
          {
            error: 'The analysis has expired or was changed. Analyse again.',
            code: 'bad_analysis',
          },
          { status: 400 }
        );
    }

    const { data, error } = await supabaseAdmin().rpc('agent_review_create', {
      p_actor: ctx.userId,
      p_account: ctx.accountId,
      p_agent: agentId,
      p_kind: kind,
      p_target: targetId,
      p_reviewer_score: score,
      p_notes: notes,
      p_insights: analysis?.insights ?? null,
      p_ai_coaching: analysis?.coaching ?? null,
      p_ai_score: analysis?.coaching?.score ?? null,
      p_ai_model: null,
    });
    if (error) {
      const code = reviewRefusal(error.message);
      if (code)
        return NextResponse.json(
          { error: code, code },
          { status: REVIEW_REFUSALS[code] }
        );
      console.error('[agent-reviews] create failed:', error.code);
      return NextResponse.json(
        { error: 'The review could not be saved.' },
        { status: 503 }
      );
    }
    return NextResponse.json({ id: data }, { status: 201 });
  } catch (err) {
    return toErrorResponse(err);
  }
}
