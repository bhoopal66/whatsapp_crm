// ============================================================
// POST /api/agent-work/proposals/[id]/decide — approve or reject.
//
// Body: { approve: boolean }. The decision is agent_proposal_decide's
// (428: the assignee, an owner/admin, or a team leader who reads the
// case; never approve on a 'suggest' tool). An approval then runs the
// proposal at once, as the approver, through the assistant safety gate
// (`runApprovedProposal`: claimed once, held, confirmed with a
// HumanOrigin from this session, consumed, run by the case Assistant's
// own handler). The run's outcome comes back with the decision; a run
// the gate refused leaves the proposal approved, for its decider to run
// again (POST …/run) until it expires. Agent and up, as the list.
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
  decideProposal,
  runApprovedProposal,
  type DecideRefusal,
} from '@/lib/agent-work/proposals';

// A stage move can end work in after().
export const maxDuration = 60;

type Params = { params: Promise<{ id: string }> };

const REFUSALS: Record<DecideRefusal, { status: number; error: string }> = {
  AGENT_PROPOSAL_INVALID: { status: 400, error: 'Invalid decision' },
  AGENT_PROPOSAL_NOT_ALLOWED: {
    status: 403,
    error: 'You cannot decide this proposal',
  },
  AGENT_PROPOSAL_DECIDED: {
    status: 409,
    error: 'This proposal has already been decided',
  },
  AGENT_PROPOSAL_EXPIRED: { status: 409, error: 'This proposal has expired' },
  AGENT_TRUST_SUGGEST: {
    status: 409,
    error: 'This tool only suggests; make the change by hand',
  },
  FAILED: { status: 500, error: 'The decision could not be saved' },
};

export async function POST(request: Request, { params }: Params) {
  try {
    // A sales area: a restricted department is refused (192).
    const { supabase, accountId, userId, role } = assertSalesAccess(
      await getCurrentAccount()
    );
    // As the list: agent and up (428 decides who may decide).
    if (!hasMinRole(role, 'agent'))
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    const { id } = await params;
    const body = (await request.json().catch(() => null)) as {
      approve?: unknown;
    } | null;
    if (typeof body?.approve !== 'boolean')
      return NextResponse.json(
        {
          error: 'approve must be true or false',
          code: 'AGENT_PROPOSAL_INVALID',
        },
        { status: 400 }
      );

    const decided = await decideProposal(supabase, id, body.approve);
    if (!decided.ok) {
      const r = REFUSALS[decided.code];
      return NextResponse.json(
        { error: r.error, code: decided.code },
        { status: r.status }
      );
    }
    if (decided.status === 'rejected')
      return NextResponse.json({ status: 'rejected' });

    const run = await runApprovedProposal({
      userClient: supabase,
      admin: supabaseAdmin(),
      userId,
      accountId,
      proposalId: id,
      defer: (fn) => after(fn),
    });
    return NextResponse.json({ status: 'approved', run });
  } catch (err) {
    return toErrorResponse(err);
  }
}
