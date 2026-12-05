// ============================================================
// Chat tags in the public API (migration 075, docs/chat-tags.md):
// the workspace's tags as a tree for GET /api/v1/chat-tags, and the
// body of PUT /api/v1/conversations/{id}/chat-tag, read without I/O.
//
// The write follows the inbox header's rules
// (lib/chat-tags/server.ts `resolveChatTagsWrite`): a sub-tag left out
// keeps the chat's sub-tag while the main tag is unchanged and is
// cleared when it changes; null clears it; a null main tag clears both.
// ============================================================

import { buildChatTagTree } from '@/lib/chat-tags/tree';
import type { ChatTagsWrite } from '@/lib/chat-tags/server';
import type { ChatTag } from '@/types';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const CHAT_TAG_LIST_COLUMNS =
  'id, account_id, parent_id, name, color, sub_tag_title, ai_hint, position, created_at, updated_at';

export interface ApiChatSubTag {
  id: string;
  name: string;
  color: string;
}

export interface ApiChatTagWithSubs {
  id: string;
  name: string;
  color: string;
  /** When the tag applies, as the admin described it (or null). */
  hint: string | null;
  /** The caption of its sub-tags, e.g. "Bank" (or null). */
  sub_tag_title: string | null;
  sub_tags: ApiChatSubTag[];
}

/** The workspace's main tags in display order, each with its sub-tags. */
export function apiChatTagTree(rows: readonly ChatTag[]): ApiChatTagWithSubs[] {
  return buildChatTagTree(rows).mains.map((main) => ({
    id: main.id,
    name: main.name,
    color: main.color,
    hint: main.ai_hint?.trim() || null,
    sub_tag_title: main.sub_tag_title?.trim() || null,
    sub_tags: main.subs.map((s) => ({
      id: s.id,
      name: s.name,
      color: s.color,
    })),
  }));
}

const FIELDS = [
  'chat_tag_id',
  'chat_sub_tag_id',
  'expected_chat_tag_id',
] as const;

export interface ChatTagPut {
  next: ChatTagsWrite;
  /**
   * The main tag the caller saw (null = untagged). Given, the write is
   * refused (409) when the chat's main tag is no longer that.
   */
  expected?: string | null;
}

export type ParsedChatTagPut =
  { ok: true; request: ChatTagPut } | { ok: false; message: string };

const isTagId = (v: unknown): v is string | null =>
  v === null || (typeof v === 'string' && UUID.test(v));

export function parseChatTagPut(body: unknown): ParsedChatTagPut {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return { ok: false, message: 'The body must be a JSON object' };
  const b = body as Record<string, unknown>;
  const unknown = Object.keys(b).filter(
    (k) => !(FIELDS as readonly string[]).includes(k)
  );
  if (unknown.length)
    return { ok: false, message: `Unknown field '${unknown[0]}'` };

  if (!('chat_tag_id' in b) || !isTagId(b.chat_tag_id))
    return {
      ok: false,
      message: "'chat_tag_id' is required: a chat tag id, or null to clear",
    };
  const next: ChatTagsWrite = { chat_tag_id: b.chat_tag_id };
  if ('chat_sub_tag_id' in b) {
    if (!isTagId(b.chat_sub_tag_id))
      return {
        ok: false,
        message: "'chat_sub_tag_id' must be a sub-tag id or null",
      };
    if (b.chat_sub_tag_id !== null && b.chat_tag_id === null)
      return { ok: false, message: 'A sub-tag needs a main tag' };
    next.chat_sub_tag_id = b.chat_sub_tag_id;
  }
  const request: ChatTagPut = { next };
  if ('expected_chat_tag_id' in b) {
    if (!isTagId(b.expected_chat_tag_id))
      return {
        ok: false,
        message: "'expected_chat_tag_id' must be a chat tag id or null",
      };
    request.expected = b.expected_chat_tag_id;
  }
  return { ok: true, request };
}
