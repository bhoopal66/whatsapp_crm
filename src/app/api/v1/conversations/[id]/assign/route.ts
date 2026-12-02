// ============================================================
// POST /api/v1/conversations/{id}/assign — hand a chat to a person, or
// release it (scope: conversations:assign).
//
// This is an explicit assignment by the caller, like the inbox's Assign
// menu; assignment_rotate_assign (236) stays the only AUTOMATIC
// assigner. The write is the inbox's own (`assigned_agent_id`), so the
// app's triggers do what they do for a person: the assignee's bell,
// human_engaged_at (the AI bot stands down), the contact's owner follows
// its chat (169), the inbox department.
//
// The service role skips enforce_conversation_assignment (042/044), so
// the checks a person faces for the destination are made here: an
// active member of this workspace who works chats. A personal chat is
// not found, as everywhere in the public API.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { CHAT_HOLDER_ROLES, parseAssign } from '@/lib/api/v1/assign';
import {
  CONVERSATION_COLUMNS,
  loadChatTagLookup,
  serializeConversation,
} from '@/lib/api/v1/conversations';
import { isUuid } from '@/lib/chat/mentions';
import type { Conversation } from '@/types';

type Params = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Params) {
  try {
    const ctx = await requireApiKey(request, 'conversations:assign');
    const { id } = await params;
    if (!isUuid(id)) return fail('not_found', 'Conversation not found', 404);
    const parsed = parseAssign(await request.json().catch(() => null));
    if (!parsed.ok) return fail('bad_request', parsed.message, 400);
    const { assignedTo, expected } = parsed.request;
    const db = ctx.supabase;

    const read = async () => {
      const { data, error } = await db
        .from('conversations')
        .select(CONVERSATION_COLUMNS)
        .eq('id', id)
        .eq('account_id', ctx.accountId)
        .is('personal_owner_id', null)
        .maybeSingle();
      if (error) throw error;
      return data as Conversation | null;
    };
    const answer = async (conv: Conversation) =>
      ok(
        serializeConversation(
          conv,
          await loadChatTagLookup(db, ctx.accountId, [conv])
        )
      );

    const current = await read();
    if (!current) return fail('not_found', 'Conversation not found', 404);

    if (assignedTo) {
      const { data, error } = await db
        .from('profiles')
        .select('user_id')
        .eq('account_id', ctx.accountId)
        .eq('user_id', assignedTo)
        .in('account_role', [...CHAT_HOLDER_ROLES])
        .is('deactivated_at', null)
        .maybeSingle();
      if (error) throw error;
      if (!data)
        return fail(
          'bad_request',
          "'assigned_to' must be an active agent, team leader, admin or owner of this workspace",
          400
        );
    }

    const now = current.assigned_agent_id ?? null;
    if (expected !== undefined && now !== expected)
      return now === assignedTo
        ? answer(current) // somebody already did exactly this
        : fail(
            'conflict',
            'The chat was reassigned since it was read; read it again',
            409
          );
    if (now === assignedTo) return answer(current);

    let update = db
      .from('conversations')
      .update({ assigned_agent_id: assignedTo })
      .eq('id', id)
      .eq('account_id', ctx.accountId)
      .is('personal_owner_id', null);
    // Compare-and-set on what was just read, so two callers never both win.
    update =
      now === null
        ? update.is('assigned_agent_id', null)
        : update.eq('assigned_agent_id', now);
    const { data: written, error } = await update.select('id');
    if (error) {
      console.error('[api/v1/conversations] assign error:', error.code);
      return fail('internal', 'Failed to assign the conversation', 500);
    }
    const after = await read();
    if (!after) return fail('not_found', 'Conversation not found', 404);
    if (!written || written.length === 0) {
      if ((after.assigned_agent_id ?? null) === assignedTo)
        return answer(after);
      return fail(
        'conflict',
        'The chat was reassigned since it was read; read it again',
        409
      );
    }
    return answer(after);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
