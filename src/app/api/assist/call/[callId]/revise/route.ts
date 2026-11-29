// ============================================================
// POST /api/assist/call/[callId]/revise — Edit before Confirm on a
// suggested follow-up task (its title only: `EDITABLE_FIELDS`).
//
// Body: { pendingId, nonce, tool, args }. The old proposal is denied and
// the edited one held as a NEW pending action (`lib/chat-assist/
// revise.ts`); answers { pendingId, nonce } for the panel to confirm as
// usual. Nothing runs here.
// ============================================================

import { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/ai/admin-client';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { callAssistHandlers } from '@/lib/call-assist/handlers';
import {
  callAssistContext,
  createCallAssistRouter,
} from '@/lib/call-assist/router';
import {
  isCallAssistWriteTool,
  parseCallToolArgs,
} from '@/lib/call-assist/tools';
import { chatAssistGate, chatAssistRefusalBody } from '@/lib/chat-assist/gate';
import { editRunId, reviseHeld } from '@/lib/chat-assist/revise';
import { readChatAssistEnabled } from '@/lib/chat-assist/settings';
import { pbxServiceDb } from '@/lib/pbx/admin';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NONCE = /^[0-9a-f]{20}$/;

type Params = { params: Promise<{ callId: string }> };

export async function POST(request: Request, { params }: Params) {
  try {
    const { supabase, accountId, userId, role } = await requireRole('viewer');
    const { callId } = await params;
    if (!UUID.test(callId))
      return NextResponse.json({ error: 'Call not found' }, { status: 404 });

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
    if (!isCallAssistWriteTool(tool))
      return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
    const args = parseCallToolArgs(tool, body?.args);
    if (!args || args.callId !== callId)
      return NextResponse.json(
        { error: 'Invalid action', code: 'invalid' },
        { status: 400 }
      );

    const admin = supabaseAdmin();
    const assist = createCallAssistRouter(
      admin,
      callAssistHandlers({
        rls: supabase,
        service: pbxServiceDb(),
        accountId,
        userId,
        callId,
      })
    );
    const out = await reviseHeld(
      admin,
      assist,
      callAssistContext({
        userId,
        accountId,
        runId: editRunId('call-assist'),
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
