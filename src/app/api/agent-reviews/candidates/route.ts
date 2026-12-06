// ============================================================
// GET /api/agent-reviews/candidates?agentId= (migration 401)
// A new agent's calls (with a transcript) and chats from their first
// 30 days that their team leader may pick, not yet reviewed, newest
// first. agent_review_candidates decides, as the caller: anyone but the
// agent's team leader is 403. It runs as definer, so the list is then
// narrowed to what the leader's own client (RLS) shows: a call or chat
// they cannot open is not offered. No text, only when and how long.
// ============================================================

import { NextResponse } from 'next/server';

import { visibleReviewTargets } from '@/lib/agent-reviews/visible';
import type { Candidates } from '@/lib/agent-reviews/types';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { UUID } from '@/lib/pbx/calls';

export async function GET(request: Request) {
  try {
    const ctx = await requireRole('team_leader');
    const agentId = new URL(request.url).searchParams.get('agentId') ?? '';
    if (!UUID.test(agentId))
      return NextResponse.json({ error: 'Agent not found' }, { status: 404 });
    const { data, error } = await ctx.supabase.rpc('agent_review_candidates', {
      p_agent: agentId,
    });
    if (error) {
      if (error.message === 'not_team_leader')
        return NextResponse.json(
          {
            error: 'Only the agent’s team leader picks conversations.',
            code: 'not_team_leader',
          },
          { status: 403 }
        );
      if (error.message === 'not_new_agent')
        return NextResponse.json(
          {
            error: 'This agent is past their first 30 days.',
            code: 'not_new_agent',
          },
          { status: 409 }
        );
      return NextResponse.json(
        { error: 'The conversations could not be loaded.' },
        { status: 503 }
      );
    }
    const all = data as Candidates;
    const visible = await visibleReviewTargets(ctx.supabase, {
      calls: all.calls.map((c) => c.id),
      chats: all.chats.map((c) => c.id),
    });
    if (!visible)
      return NextResponse.json(
        { error: 'The conversations could not be loaded.' },
        { status: 503 }
      );
    return NextResponse.json(
      {
        ...all,
        calls: all.calls.filter((c) => visible.calls.has(c.id)),
        chats: all.chats.filter((c) => visible.chats.has(c.id)),
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
