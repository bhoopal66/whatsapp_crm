// ============================================================
// POST /api/agent-work/proposals/[id]/run — run an approved proposal
// again ("Run again" on /agent-work).
//
// For a proposal its decider approved whose run the gate refused before
// anything ran (rate limit, pending cap, a lost confirm): the claim was
// given back, so it is 'approved' again. Only `runApprovedProposal`:
// it reads the proposal through the caller's client (RLS), refuses
// unless it is 'approved', decided by the caller and in their active
// workspace, claims it once and runs it through the assistant safety
// gate as the caller. No body. docs/agents/agent-work.md.
// ============================================================

import { NextResponse, after } from 'next/server';

import { supabaseAdmin } from '@/lib/ai/admin-client';
import {
  assertSalesAccess,
  getCurrentAccount,
  toErrorResponse,
} from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import {
  runApprovedProposal,
  type RunRefusal,
} from '@/lib/agent-work/proposals';

// A stage move can end work in after().
export const maxDuration = 60;

type Params = { params: Promise<{ id: string }> };

/** Refusals that answer as an error; GATE_REFUSED comes back as a run. */
const REFUSALS: Partial<Record<RunRefusal, { status: number; error: string }>> =
  {
    NOT_FOUND: { status: 404, error: 'Proposal not found' },
    NOT_DECIDER: {
      status: 403,
      error: 'Only the person who approved it can run it',
    },
    NOT_APPROVED: { status: 409, error: 'This proposal is not waiting to run' },
    NOT_EXECUTABLE: { status: 409, error: 'This action cannot run here' },
    TRUST_SUGGEST: {
      status: 409,
      error: 'This tool is set to suggest; make the change by hand',
    },
    UNAVAILABLE: { status: 503, error: 'It could not be run. Try again.' },
  };

export async function POST(_request: Request, { params }: Params) {
  try {
    // A sales area: a restricted department is refused (192).
    const { supabase, accountId, userId, role } = assertSalesAccess(
      await getCurrentAccount()
    );
    if (!hasMinRole(role, 'agent'))
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    const { id } = await params;

    const run = await runApprovedProposal({
      userClient: supabase,
      admin: supabaseAdmin(),
      userId,
      accountId,
      proposalId: id,
      defer: (fn) => after(fn),
    });
    if (run.status === 'refused') {
      const refusal = REFUSALS[run.code];
      if (refusal)
        return NextResponse.json(
          { error: refusal.error, code: run.code },
          { status: refusal.status }
        );
    }
    return NextResponse.json({ run });
  } catch (err) {
    return toErrorResponse(err);
  }
}
