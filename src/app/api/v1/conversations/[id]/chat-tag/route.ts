// ============================================================
// PUT /api/v1/conversations/{id}/chat-tag — set or clear a chat's tag
// and sub-tag (scope: conversations:tag).
//
// Body: { chat_tag_id: id | null, chat_sub_tag_id?: id | null,
//         expected_chat_tag_id?: id | null }. A sub-tag left out keeps
// the chat's sub-tag while the main tag is unchanged; null clears it.
// `expected_chat_tag_id` refuses the change (409) when the chat's main
// tag is no longer the one the caller saw.
//
// The write is the inbox header's own (`writeConversationChatTags`,
// compare-and-set), so the 075 guard decides which tags pair up and a
// change does what it does for a person: Jev's stale suggestion is
// cleared, and the workspace's `chat_tag_set` automations run in
// `after()`, awaited there (issue #301). Those automations may message
// the customer, exactly as when an agent tags the chat in the app.
//
// The service role writes, scoped to the key's account; a personal chat
// is not found, as everywhere in the public API.
// ============================================================

import { after } from 'next/server';

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { parseChatTagPut } from '@/lib/api/v1/chat-tags';
import {
  CONVERSATION_COLUMNS,
  loadChatTagLookup,
  serializeConversation,
} from '@/lib/api/v1/conversations';
import { dispatchChatTagSet } from '@/lib/automations/chat-tag-dispatch';
import { clearTagSuggestion } from '@/lib/chat-tags/clear-suggestion';
import { writeConversationChatTags } from '@/lib/chat-tags/server';
import { isUuid } from '@/lib/chat/mentions';
import type { Conversation } from '@/types';

// Automations dispatched in after() may send messages.
export const maxDuration = 60;

type Params = { params: Promise<{ id: string }> };

export async function PUT(request: Request, { params }: Params) {
  try {
    const ctx = await requireApiKey(request, 'conversations:tag');
    const { id } = await params;
    if (!isUuid(id)) return fail('not_found', 'Conversation not found', 404);
    const parsed = parseChatTagPut(await request.json().catch(() => null));
    if (!parsed.ok) return fail('bad_request', parsed.message, 400);
    const { next, expected } = parsed.request;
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
    if (
      expected !== undefined &&
      (current.chat_tag_id ?? null) !== expected &&
      (current.chat_tag_id ?? null) !== next.chat_tag_id
    )
      return fail(
        'conflict',
        "The chat's tag changed since it was read; read it again",
        409
      );

    const result = await writeConversationChatTags(db, {
      accountId: ctx.accountId,
      conversationId: id,
      next,
    });
    if (!result.ok) {
      if (result.reason === 'not_found')
        return fail('not_found', 'Conversation not found', 404);
      if (result.reason === 'invalid')
        return fail(
          'bad_request',
          'Those tags cannot go together on this chat: the tag may have been removed, or the sub-tag belongs to another tag',
          400
        );
      console.error('[api/v1/conversations] chat tag write failed');
      return fail('internal', "Failed to save the chat's tag", 500);
    }

    const { previous, saved } = result;
    if (
      previous.chat_tag_id !== saved.chat_tag_id ||
      previous.chat_sub_tag_id !== saved.chat_sub_tag_id
    ) {
      await clearTagSuggestion(ctx.accountId, result.conversationId);
      after(async () => {
        await dispatchChatTagSet({
          accountId: ctx.accountId,
          contactId: result.contactId,
          conversationId: result.conversationId,
          previous,
          saved,
        });
      });
    }

    const conv = await read();
    if (!conv) return fail('not_found', 'Conversation not found', 404);
    return answer(conv);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
