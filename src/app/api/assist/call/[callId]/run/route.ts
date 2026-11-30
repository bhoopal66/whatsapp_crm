// ============================================================
// POST /api/assist/call/[callId]/run — create ONE suggested follow-up
// task the person has already confirmed.
//
// Body: { pendingId, tool, args } — exactly what the card carried. The
// panel first confirms through POST /api/assist/pending/[id]; here the
// same tool and arguments go back through 019a's guarded router with the
// pending id, which consumes it only if confirmed, the caller's own,
// unexpired, unused and hashing to what was confirmed. Anything else is
// refused and creates nothing.
// ============================================================

import { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/ai/admin-client';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { callAssistHandlers } from '@/lib/call-assist/handlers';
import {
  callAssistContext,
  createCallAssistRouter,
  runConfirmedCallAction,
} from '@/lib/call-assist/router';
import {
  isCallAssistWriteTool,
  parseCallToolArgs,
} from '@/lib/call-assist/tools';
import { chatAssistGate, chatAssistRefusalBody } from '@/lib/chat-assist/gate';
import { readChatAssistEnabled } from '@/lib/chat-assist/settings';
import { pbxServiceDb } from '@/lib/pbx/admin';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTION_ERRORS = new Set(['bad_args', 'not_found', 'refused', 'failed']);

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
      tool?: unknown;
      args?: unknown;
    } | null;
    const pendingId = body?.pendingId;
    const tool = body?.tool;
    if (typeof pendingId !== 'string' || !UUID.test(pendingId))
      return NextResponse.json({ error: 'Invalid pendingId' }, { status: 400 });
    if (!isCallAssistWriteTool(tool))
      return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
    const args = parseCallToolArgs(tool, body?.args);
    if (!args || args.callId !== callId)
      return NextResponse.json({ error: 'Invalid action' }, { status: 400 });

    const assist = createCallAssistRouter(
      supabaseAdmin(),
      callAssistHandlers({
        rls: supabase,
        service: pbxServiceDb(),
        accountId,
        userId,
        callId,
      })
    );
    const res = await runConfirmedCallAction(
      assist,
      callAssistContext({ userId, accountId }),
      { tool, args, pendingId }
    );
    switch (res.status) {
      case 'ok':
        return NextResponse.json({ ok: true, result: res.result });
      case 'denied':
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
