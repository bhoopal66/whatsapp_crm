// ============================================================
// GET /api/v1/conversations — list conversations (scope: conversations:read)
//
// Keyset-paginated (newest first). Filters: `?status=` (open/pending/
// closed), `?contact_id=`, `?assigned_to=` (a user id, or `none`),
// `?chat_tag_id=` (a tag id, or `none`), `?chat_sub_tag_id=`,
// `?last_message_since=` (an ISO time with a zone) and `?unread=true`. Each conversation embeds its contact and
// names its chat tag and sub-tag.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { okList, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import {
  parseListParams,
  keysetFilter,
  buildPage,
} from '@/lib/api/v1/pagination';
import {
  CONVERSATION_COLUMNS,
  loadChatTagLookup,
  serializeConversation,
} from '@/lib/api/v1/conversations';
import { isUuid } from '@/lib/chat/mentions';
import { parseConversationFilters } from '@/lib/api/v1/list-filters';
import type { Conversation } from '@/types';

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'conversations:read');
    const { limit, cursor } = parseListParams(request);
    const url = new URL(request.url);
    const status = url.searchParams.get('status');
    const contactId = url.searchParams.get('contact_id');
    if (contactId && !isUuid(contactId))
      return fail('bad_request', "'contact_id' must be a uuid", 400);
    const parsed = parseConversationFilters(url.searchParams);
    if (!parsed.ok) return fail('bad_request', parsed.message, 400);
    const f = parsed.filters;

    let query = ctx.supabase
      .from('conversations')
      .select(CONVERSATION_COLUMNS)
      .eq('account_id', ctx.accountId)
      // Chats on staff members' personal numbers are never public.
      .is('personal_owner_id', null);

    if (status) query = query.eq('status', status);
    if (contactId) query = query.eq('contact_id', contactId);
    if (f.assigned_to === 'none') query = query.is('assigned_agent_id', null);
    else if (f.assigned_to)
      query = query.eq('assigned_agent_id', f.assigned_to);
    if (f.chat_tag_id === 'none') query = query.is('chat_tag_id', null);
    else if (f.chat_tag_id) query = query.eq('chat_tag_id', f.chat_tag_id);
    if (f.chat_sub_tag_id)
      query = query.eq('chat_sub_tag_id', f.chat_sub_tag_id);
    if (f.last_message_since)
      query = query.gte('last_message_at', f.last_message_since);
    if (f.unread === true) query = query.gt('unread_count', 0);
    if (f.unread === false) query = query.eq('unread_count', 0);

    query = query
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(limit + 1);

    const kf = keysetFilter(cursor);
    if (kf) query = query.or(kf);

    const { data, error } = await query;
    if (error) {
      console.error('[api/v1/conversations] list error:', error);
      return fail('internal', 'Failed to list conversations', 500);
    }

    const { items, nextCursor } = buildPage(
      (data ?? []) as Conversation[],
      limit
    );
    const chatTags = await loadChatTagLookup(
      ctx.supabase,
      ctx.accountId,
      items
    );
    return okList(
      items.map((r) => serializeConversation(r, chatTags)),
      nextCursor
    );
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
