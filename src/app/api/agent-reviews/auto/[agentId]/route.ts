// ============================================================
// GET /api/agent-reviews/auto/{agentId} → { calls } (migration 413)
// One new agent's automatically reviewed calls, newest first: when, how
// long, the state and the score. agent_call_review_calls decides, as the
// caller, who may ask (403 otherwise, the agent included) and leaves out
// the id of a call this person cannot open.
// ============================================================

import { NextResponse } from 'next/server';

import type { AutoReviewCall } from '@/lib/agent-reviews/auto-types';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { UUID } from '@/lib/pbx/calls';

const NO_STORE = { 'Cache-Control': 'no-store' };

const answer = (body: object, status = 200) =>
  NextResponse.json(body, { status, headers: NO_STORE });

export async function GET(
  _request: Request,
  context: { params: Promise<{ agentId: string }> }
) {
  try {
    const ctx = await requireRole('viewer');
    const { agentId } = await context.params;
    if (!UUID.test(agentId)) return answer({ error: 'Agent not found' }, 404);
    const { data, error } = await ctx.supabase.rpc('agent_call_review_calls', {
      p_agent: agentId,
    });
    if (error?.code === '42501')
      return answer({ error: "You can't see this agent's reviews." }, 403);
    if (error) {
      console.error('[agent-reviews] auto calls failed:', error.code);
      return answer({ error: 'The calls could not be loaded.' }, 503);
    }
    return answer({ calls: data as AutoReviewCall[] });
  } catch (err) {
    return toErrorResponse(err);
  }
}
