/**
 * "Gone quiet" on My worklist (migration 380): the chats where we wrote
 * last and the customer has not answered for RESTART_QUIET_HOURS (48)
 * to QUIET_MAX_DAYS (30). The other half of the waiting customers
 * (`waiting.ts`): a chat is in one list or neither.
 *
 * The rows come from `worklist_quiet_chats` (SECURITY INVOKER: RLS
 * decides), most recently quiet first, and are narrowed with the same
 * filter as the waiting list. A row opens the chat with the Assistant
 * already asked to restart it (`quietChatHref`); a person reads,
 * edits and sends. Nothing here sends. Pure apart from
 * `loadQuietChats`, which never throws.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { RESTART_QUIET_HOURS } from '@/lib/chat-assist/restart';

import { durationParts, type DurationUnit } from './timing';

/** Older chats are Recycle's (251), not a nudge's. */
export const QUIET_MAX_DAYS = 30;
/** The RPC's own cap is 200; the worklist asks for this many. */
export const QUIET_CHATS_LIMIT = 100;

export interface QuietChat {
  conversationId: string;
  contactId: string | null;
  contactName: string | null;
  contactPhone: string | null;
  /** Auth user id of the assignee; null: nobody is assigned. */
  assignedAgentId: string | null;
  /** ISO time of the last message (ours). */
  quietSince: string;
  /** False when only we have written (a campaign nobody answered). */
  customerEverWrote: boolean;
  unassigned: boolean;
}

type Row = Record<string, unknown>;

const str = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() !== '' ? v : null;

/** Defensive parse of the RPC's rows; a malformed row is dropped. */
export function parseQuietChats(raw: unknown): QuietChat[] {
  if (!Array.isArray(raw)) return [];
  const out: QuietChat[] = [];
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue;
    const row = r as Row;
    const id = str(row.conversation_id);
    const since = str(row.quiet_since);
    if (!id || !since || Number.isNaN(Date.parse(since))) continue;
    const assignee = str(row.assigned_agent_id);
    out.push({
      conversationId: id,
      contactId: str(row.contact_id),
      contactName: str(row.contact_name),
      contactPhone: str(row.contact_phone),
      assignedAgentId: assignee,
      quietSince: since,
      customerEverWrote: row.customer_ever_wrote !== false,
      unassigned: row.unassigned === true || assignee === null,
    });
  }
  return out.sort(
    (a, b) =>
      Date.parse(b.quietSince) - Date.parse(a.quietSince) ||
      b.conversationId.localeCompare(a.conversationId)
  );
}

/**
 * The quiet chats the caller can see; null on any error (a database
 * without migration 380 included), so the page keeps its last good rows
 * or hides the section. [] is a good, empty read.
 */
export async function loadQuietChats(
  supabase: SupabaseClient,
  limit: number = QUIET_CHATS_LIMIT
): Promise<QuietChat[] | null> {
  try {
    const { data, error } = await supabase.rpc('worklist_quiet_chats', {
      p_limit: limit,
      p_min_hours: RESTART_QUIET_HOURS,
      p_max_days: QUIET_MAX_DAYS,
    });
    return error ? null : parseQuietChats(data);
  } catch {
    return null;
  }
}

/** Opens the chat and asks the Assistant to draft the restart. */
export function quietChatHref(conversationId: string): string {
  return `/inbox?c=${encodeURIComponent(conversationId)}&assist=restart`;
}

/** How long the chat has been quiet at `now`, in the unit a person says. */
export function quietFor(
  row: QuietChat,
  now: number
): { unit: DurationUnit; n: number } {
  return durationParts(now - Date.parse(row.quietSince));
}
