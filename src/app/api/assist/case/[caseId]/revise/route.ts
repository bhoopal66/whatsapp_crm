// ============================================================
// POST /api/assist/case/[caseId]/revise — Edit before Confirm on the
// case page's Assistant.
//
// Body: { pendingId, nonce, tool, args } — the card's pending action and
// the person's edited arguments (a note's body).
//
// The old proposal is denied and the edited one held as a NEW pending
// action (`lib/chat-assist/revise.ts`); answers { pendingId, nonce } for
// the panel to confirm as usual. Nothing runs here.
// ============================================================

import { NextResponse, after } from 'next/server';

import {
  assertSalesAccess,
  getCurrentAccount,
  toErrorResponse,
} from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/ai/admin-client';
import { caseAssistHandlers } from '@/lib/case-assist/handlers';
import {
  caseAssistContext,
  createCaseAssistRouter,
} from '@/lib/case-assist/router';
import {
  isCaseAssistWriteTool,
  parseCaseToolArgs,
} from '@/lib/case-assist/tools';
import { chatAssistGate, chatAssistRefusalBody } from '@/lib/chat-assist/gate';
import { editRunId, reviseHeld } from '@/lib/chat-assist/revise';
import { readChatAssistEnabled } from '@/lib/chat-assist/settings';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NONCE = /^[0-9a-f]{20}$/;

type Params = { params: Promise<{ caseId: string }> };

export async function POST(request: Request, { params }: Params) {
  try {
    const { supabase, accountId, userId, role } = assertSalesAccess(
      await getCurrentAccount()
    );
    const { caseId } = await params;
    if (!UUID.test(caseId))
      return NextResponse.json({ error: 'Case not found' }, { status: 404 });

    const gate = chatAssistGate({
      role,
      enabled: await readChatAssistEnabled(supabase, accountId),
    });
    if (!gate.ok)
      return NextResponse.json(chatAssistRefusalBody(gate.reason), {
        status: 403,
      });

    const body = (await request.json().catch(() => null)) as {
      pendingId?: unknown;
      nonce?: unknown;
      tool?: unknown;
      args?: unknown;
    } | null;
    const { pendingId, nonce, tool } = body ?? {};
    if (typeof pendingId !== 'string' || !UUID.test(pendingId))
      return NextResponse.json({ error: 'Invalid pendingId' }, { status: 400 });
    if (typeof nonce !== 'string' || !NONCE.test(nonce))
      return NextResponse.json({ error: 'Invalid nonce' }, { status: 400 });
    if (!isCaseAssistWriteTool(tool))
      return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
    const args = parseCaseToolArgs(tool, body?.args);
    if (!args || args.caseId !== caseId)
      return NextResponse.json(
        { error: 'Invalid action', code: 'invalid' },
        { status: 400 }
      );

    const admin = supabaseAdmin();
    const assist = createCaseAssistRouter(
      admin,
      caseAssistHandlers({
        accountId,
        userId,
        caseId,
        defer: (fn) => after(fn),
      })
    );
    const out = await reviseHeld(
      admin,
      assist,
      caseAssistContext({
        userId,
        accountId,
        runId: editRunId('case-assist'),
      }),
      { pendingId, nonce, tool, args }
    );
    return out.ok
      ? NextResponse.json({ pendingId: out.pendingId, nonce: out.nonce })
      : NextResponse.json(
          { error: out.code, code: out.code },
          { status: out.status }
        );
  } catch (err) {
    return toErrorResponse(err);
  }
}
