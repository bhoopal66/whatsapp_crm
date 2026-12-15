/**
 * The Team notes poster: the ONE module through which an agent's work
 * writes into team chat (phase 3b, docs/agents/agent-work.md). It posts
 * a system message into a deal room's Team notes, its `deal_room` kind
 * chat channel, whose messages a bank guest never reads (team-chat.md),
 * and refuses every other channel: a `team`, `private` or `dm` channel,
 * and a deal room channel of another room or workspace. The guest guard
 * (`lib/agent-work/guest-guard.test.ts`) allows this module, by its exact
 * name, to name the post RPC; no other module a queue handler reaches
 * may.
 *
 * Server-only. `admin` is the service role: the caller has already
 * checked the room's account against the ACTIVE account, and its
 * person's right to manage the room, through their own client. Never
 * throws; never logs text.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

/** The post's `meta.source`: 435's agent_deal_room_summary_since reads it. */
export const TEAM_NOTE_SOURCE = 'deal_room_summary';

/** internal_messages_body_len (087): 1 to 8000 characters. */
export const TEAM_NOTE_BODY_MAX = 8_000;

/**
 * The `upto` 435 reads back as a time (its regex, verbatim): anything
 * else would make it fall back to the post's own time.
 */
export const UPTO_PATTERN =
  /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(\.\d{1,6})?(Z|[+-]\d\d(:?\d\d)?)$/;

export type TeamNoteRefusal =
  'BAD_NOTE' | 'ROOM_NOT_FOUND' | 'NOT_TEAM_NOTES' | 'FAILED';

export type TeamNoteOutcome =
  { ok: true; messageId: string } | { ok: false; code: TeamNoteRefusal };

export interface TeamNoteInput {
  /** The caller's ACTIVE workspace. */
  accountId: string;
  roomId: string;
  /** The room's channel as the caller read it through their own client. */
  channelId: string;
  body: string;
  /** created_at of the newest group message the note covers, as read. */
  upto: string;
}

interface RoomRow {
  id: unknown;
  account_id: unknown;
  channel_id: unknown;
}
interface ChannelRow {
  id: unknown;
  account_id: unknown;
  kind: unknown;
}

const same = (a: unknown, b: string) =>
  typeof a === 'string' && a.toLowerCase() === b.toLowerCase();

/**
 * Why the channel is not this room's Team notes, or null when it is:
 * a `deal_room` kind channel, in the room's workspace, which is the
 * ACTIVE one, and the room's own channel.
 */
export function teamNotesRefusal(
  room: RoomRow | null,
  channel: ChannelRow | null,
  want: { accountId: string; roomId: string; channelId: string }
): 'ROOM_NOT_FOUND' | 'NOT_TEAM_NOTES' | null {
  if (!room || !same(room.id, want.roomId)) return 'ROOM_NOT_FOUND';
  if (!same(room.account_id, want.accountId)) return 'ROOM_NOT_FOUND';
  if (!channel) return 'NOT_TEAM_NOTES';
  if (channel.kind !== 'deal_room') return 'NOT_TEAM_NOTES';
  if (!same(channel.account_id, want.accountId)) return 'NOT_TEAM_NOTES';
  if (!same(channel.id, want.channelId)) return 'NOT_TEAM_NOTES';
  if (!same(room.channel_id, want.channelId)) return 'NOT_TEAM_NOTES';
  return null;
}

export type RoomOpenRefusal =
  'ROOM_CLOSED' | 'CHANNEL_ARCHIVED' | 'CHAT_DISABLED';

/**
 * Why a room's Team notes cannot take a summary now, or null when they
 * can: the room is not `open`, its channel is archived, or the
 * workspace's internal chat is off (087 refuses the post then). Pure;
 * a row not read counts as refusing, so a failed read fails closed.
 */
export function roomOpenRefusal(
  room: { status?: unknown } | null,
  channel: { archived_at?: unknown } | null,
  account: { internal_chat_enabled?: unknown } | null
): RoomOpenRefusal | null {
  if (!room || room.status !== 'open') return 'ROOM_CLOSED';
  if (!channel || channel.archived_at != null) return 'CHANNEL_ARCHIVED';
  if (!account || account.internal_chat_enabled !== true)
    return 'CHAT_DISABLED';
  return null;
}

/**
 * Post `body` into the room's Team notes as a system message
 * (`chat_post_system_message`, 087: no author, no mentions, no bells),
 * with meta `{source: 'deal_room_summary', upto}`. Reads the room and
 * the channel on the service role first and refuses unless the channel
 * is the room's own `deal_room` channel in the active workspace.
 */
export async function postTeamNote(
  admin: SupabaseClient,
  input: TeamNoteInput
): Promise<TeamNoteOutcome> {
  try {
    const body = typeof input.body === 'string' ? input.body.trim() : '';
    if (body === '' || body.length > TEAM_NOTE_BODY_MAX)
      return { ok: false, code: 'BAD_NOTE' };
    if (typeof input.upto !== 'string' || !UPTO_PATTERN.test(input.upto))
      return { ok: false, code: 'BAD_NOTE' };

    const { data: room, error: roomError } = await admin
      .from('deal_rooms')
      .select('id, account_id, channel_id')
      .eq('id', input.roomId)
      .eq('account_id', input.accountId)
      .maybeSingle();
    if (roomError) return { ok: false, code: 'FAILED' };
    const r = room as RoomRow | null;
    // Read the channel the room names, not the one the caller passed:
    // the two must be the same channel.
    const roomChannel =
      r && typeof r.channel_id === 'string' ? r.channel_id : null;
    let c: ChannelRow | null = null;
    if (roomChannel) {
      const { data: channel, error: channelError } = await admin
        .from('chat_channels')
        .select('id, account_id, kind')
        .eq('id', roomChannel)
        .maybeSingle();
      if (channelError) return { ok: false, code: 'FAILED' };
      c = channel as ChannelRow | null;
    }
    const refusal = teamNotesRefusal(r, c, input);
    if (refusal) return { ok: false, code: refusal };

    const { data, error } = await admin.rpc('chat_post_system_message', {
      p_channel: input.channelId,
      p_body: body,
      p_meta: { source: TEAM_NOTE_SOURCE, upto: input.upto },
    });
    if (error || typeof data !== 'string' || data === '')
      return { ok: false, code: 'FAILED' };
    return { ok: true, messageId: data };
  } catch {
    return { ok: false, code: 'FAILED' };
  }
}
