// ============================================================
// POST /api/assist/case/[caseId]/run — run ONE suggested case action
// the person has already confirmed.
//
// Body: { pendingId, tool, args } — exactly what the card carried.
//
// The panel first confirms through POST /api/assist/pending/[id] (the
// HumanOrigin is minted from the session there). Here the same tool and
// arguments go back through 019a's guarded router with the pending id:
// the guard consumes the pending action only if it is confirmed, the
// caller's own, in the active workspace, unexpired, unused, and its
// arguments hash to what was confirmed; only then does the handler run,
// as the caller, through the case route's own store call. Anything else
// is refused and runs nothing.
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
  runConfirmedCaseAction,
} from '@/lib/case-assist/router';
import {
  isCaseAssistWriteTool,
  parseCaseToolArgs,
} from '@/lib/case-assist/tools';
import { chatAssistGate, chatAssistRefusalBody } from '@/lib/chat-assist/gate';
import { readChatAssistEnabled } from '@/lib/chat-assist/settings';

// A stage move can end work in after().
export const maxDuration = 60;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTION_ERRORS = new Set([
  'bad_args',
  'not_found',
  'refused',
  'changed',
  'failed',
]);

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
      tool?: unknown;
      args?: unknown;
    } | null;
    const pendingId = body?.pendingId;
    const tool = body?.tool;
    if (typeof pendingId !== 'string' || !UUID.test(pendingId))
      return NextResponse.json({ error: 'Invalid pendingId' }, { status: 400 });
    if (!isCaseAssistWriteTool(tool))
      return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
    const args = parseCaseToolArgs(tool, body?.args);
    if (!args || args.caseId !== caseId)
      return NextResponse.json({ error: 'Invalid action' }, { status: 400 });

    const assist = createCaseAssistRouter(
      supabaseAdmin(),
      caseAssistHandlers({
        accountId,
        userId,
        caseId,
        defer: (fn) => after(fn),
      })
    );
    const res = await runConfirmedCaseAction(
      assist,
      caseAssistContext({ userId, accountId }),
      { tool, args, pendingId }
    );
    switch (res.status) {
      case 'ok':
        return NextResponse.json({ ok: true, result: res.result });
      case 'denied':
        // NOT_CONFIRMED, HASH_MISMATCH, EXPIRED, NOT_PENDING, …: nothing ran.
        return NextResponse.json(
          { error: res.reason, code: res.reason },
          { status: res.reason === 'RATE_LIMITED' ? 429 : 409 }
        );
      case 'needs_confirmation':
        return NextResponse.json(
          { error: 'NOT_CONFIRMED', code: 'NOT_CONFIRMED' },
          { status: 409 }
        );
      case 'error': {
        const code = ACTION_ERRORS.has(res.message) ? res.message : 'failed';
        return NextResponse.json(
          { error: code, code },
          {
            status: code === 'failed' ? 500 : code === 'not_found' ? 404 : 409,
          }
        );
      }
    }
  } catch (err) {
    return toErrorResponse(err);
  }
}
