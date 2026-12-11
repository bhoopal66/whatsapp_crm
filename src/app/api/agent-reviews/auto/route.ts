// ============================================================
// Automatic AI reviews of new agents' calls (migration 413).
//
// GET /api/agent-reviews/auto
//   → { overview, blocked, provider }
//   agent_call_review_overview, as the caller, decides who sees whose
//   scores: null for someone who sees nobody's. What is still missing
//   before a review can run (blocked) and whose AI gets the text
//   (provider) go only to someone who can switch it, an owner or admin.
//   The setup holds the decrypted AI key: nothing of it but those two
//   leaves the server. When it cannot be read, the scores still go out.
//   Before 413 is applied the function is missing: nothing to show.
//
// PUT /api/agent-reviews/auto  { enabled }  → { enabled }
//   Owner or admin; agent_call_review_set_enabled checks it again.
// ============================================================

import { NextResponse } from 'next/server';

import { readAutoReviewSetup } from '@/lib/agent-reviews/auto-setup';
import type { AutoReviewOverview } from '@/lib/agent-reviews/auto-types';
import type { AutoReviewAnswer } from '@/lib/agent-reviews/auto-view';
import { supabaseAdmin } from '@/lib/ai/admin-client';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';

const NO_STORE = { 'Cache-Control': 'no-store' };

const answer = (body: object, status = 200) =>
  NextResponse.json(body, { status, headers: NO_STORE });

export async function GET() {
  try {
    const ctx = await requireRole('viewer');
    const { data, error } = await ctx.supabase.rpc(
      'agent_call_review_overview'
    );
    if (error && error.code !== 'PGRST202') {
      console.error('[agent-reviews] auto overview failed:', error.code);
      return answer(
        { error: 'Automatic call reviews could not be loaded.' },
        503
      );
    }
    const overview = error ? null : (data as AutoReviewOverview | null);
    const body: AutoReviewAnswer = { overview, blocked: null, provider: null };
    if (overview?.can_manage) {
      try {
        const setup = await readAutoReviewSetup(supabaseAdmin(), ctx.accountId);
        body.blocked = setup.blocked;
        body.provider = setup.ai?.provider ?? null;
      } catch {
        // Nothing of the error is logged: it may come from reading the key.
        console.error('[agent-reviews] auto setup could not be read');
      }
    }
    return answer(body);
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const limit = checkRateLimit(
      `agent-review-auto:${ctx.userId}`,
      RATE_LIMITS.adminAction
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as {
      enabled?: unknown;
    } | null;
    if (typeof body?.enabled !== 'boolean')
      return answer({ error: 'enabled must be true or false' }, 400);
    const { data, error } = await ctx.supabase.rpc(
      'agent_call_review_set_enabled',
      { p_enabled: body.enabled }
    );
    if (error?.code === '42501')
      return answer(
        {
          error:
            'Only a superadmin or admin can switch automatic call reviews.',
        },
        403
      );
    if (error) {
      console.error('[agent-reviews] auto switch failed:', error.code);
      return answer({ error: 'The change could not be saved.' }, 503);
    }
    return answer({ enabled: data as boolean });
  } catch (err) {
    return toErrorResponse(err);
  }
}
