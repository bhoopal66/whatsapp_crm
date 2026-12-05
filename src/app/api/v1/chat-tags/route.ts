// ============================================================
// GET /api/v1/chat-tags — the workspace's chat tags (migration 075):
// main tags in display order, each with its hint ("when does this tag
// apply", as the admin wrote it), its sub-tag caption and its sub-tags.
// Scope conversations:read, the scope that already shows a chat's tags.
// Admins define tags in Settings → Chat tags; the API only reads them.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { CHAT_TAG_LIST_COLUMNS, apiChatTagTree } from '@/lib/api/v1/chat-tags';
import type { ChatTag } from '@/types';

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'conversations:read');
    const { data, error } = await ctx.supabase
      .from('chat_tags')
      .select(CHAT_TAG_LIST_COLUMNS)
      .eq('account_id', ctx.accountId);
    if (error) {
      console.error('[api/v1/chat-tags] list error:', error.code);
      return fail('internal', 'Failed to list chat tags', 500);
    }
    return ok(apiChatTagTree((data ?? []) as ChatTag[]));
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
