// ============================================================
// POST /api/assist/chat/[conversationId]/revise — Edit before Confirm.
//
// Body: { pendingId, nonce, tool, args } — the card's pending action and
// the person's edited arguments (a note's body, a task's title).
//
// The old proposal is denied and the edited one held as a NEW pending
// action (`lib/chat-assist/revise.ts`); answers { pendingId, nonce } for
// the panel to confirm as usual. Nothing runs here.
// ============================================================

import { NextResponse, after } from 'next/server';

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/ai/admin-client';
import {
  CHAT_ASSIST_PERSONAL_CHAT,
  chatAssistGate,
  chatAssistRefusalBody,
} from '@/lib/chat-assist/gate';
import { chatAssistHandlers } from '@/lib/chat-assist/handlers';
import { editRunId, reviseHeld } from '@/lib/chat-assist/revise';
import {
  chatAssistContext,
  createChatAssistRouter,
} from '@/lib/chat-assist/router';
import { readChatAssistEnabled } from '@/lib/chat-assist/settings';
import { isChatAssistWriteTool, parseToolArgs } from '@/lib/chat-assist/tools';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NONCE = /^[0-9a-f]{20}$/;

type Params = { params: Promise<{ conversationId: string }> };

export async function POST(request: Request, { params }: Params) {
  try {
    const { supabase, accountId, userId, role } = await getCurrentAccount();
    const { conversationId } = await params;
    if (!UUID.test(conversationId))
      return NextResponse.json({ error: 'Invalid chat id' }, { status: 400 });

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
    if (!isChatAssistWriteTool(tool))
      return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
    const args = parseToolArgs(tool, body?.args);
    if (!args || args.conversationId !== conversationId)
      return NextResponse.json(
        { error: 'Invalid action', code: 'invalid' },
        { status: 400 }
      );

    // RLS: a chat the caller cannot see is not found; a personal chat is
    // refused before the held proposal is touched.
    const { data: conversation, error: convErr } = await supabase
      .from('conversations')
      .select('id, personal_owner_id')
      .eq('id', conversationId)
      .maybeSingle();
    if (convErr) {
      console.error(
        '[assist/chat/revise] conversation lookup failed:',
        convErr.code
      );
      return NextResponse.json(
        { error: 'Failed to load the chat' },
        { status: 500 }
      );
    }
    if (!conversation)
      return NextResponse.json({ error: 'Chat not found' }, { status: 404 });
    if (
      (conversation as { personal_owner_id: string | null })
        .personal_owner_id !== null
    )
      return NextResponse.json(CHAT_ASSIST_PERSONAL_CHAT, { status: 409 });

    const admin = supabaseAdmin();
    const assist = createChatAssistRouter(
      admin,
      chatAssistHandlers({
        rls: supabase,
        accountId,
        userId,
        conversationId,
        defer: (fn) => after(fn),
      })
    );
    const out = await reviseHeld(
      admin,
      assist,
      chatAssistContext({
        userId,
        accountId,
        runId: editRunId('chat-assist'),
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
