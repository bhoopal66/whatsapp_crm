/**
 * Internal chat (migration 087): domain types and row → type mappers.
 * Rows arrive snake_case from PostgREST and realtime payloads; only this
 * file knows the column names. Timestamps stay ISO strings, as elsewhere.
 */

import type { ChannelRule } from './permissions';

export type { ChannelRule };
export type ChannelKind = 'team' | 'private' | 'dm' | 'deal_room';
export type ChannelRole = 'admin' | 'member' | 'guest';
export type AuthorKind = 'user' | 'system';
export type BroadcastKind = 'channel' | 'here';
export type ChatNotificationKind =
  'mention' | 'dm' | 'thread_reply' | 'broadcast';

export interface Channel {
  id: string;
  accountId: string;
  kind: ChannelKind;
  /** NULL for a DM. */
  name: string | null;
  topic: string | null;
  /** A DM's member set as opened (from dm_key, sorted); [] for other kinds. */
  dmMemberIds: string[];
  createdBy: string;
  archivedAt: string | null;
  createdAt: string;
  /** 157: who may post top-level messages; 'everyone' when absent. */
  posting: ChannelRule;
  /** 157: who may reply in threads; 'everyone' when absent. */
  threadReplies: ChannelRule;
  /** 157: who may notify everyone (@channel / @here); 'everyone' when absent. */
  mentionEveryone: ChannelRule;
  /**
   * 159: the lowest account role a team channel is open to
   * ('viewer' | 'agent' | 'team_leader' | 'admin'); null = all staff.
   */
  audienceMinRole: string | null;
  /**
   * 159: teams were chosen for this team channel's audience. Set with no
   * teams left (all deleted), only owners and admins can see it.
   */
  audienceTeamRestricted: boolean;
}

export interface ChannelMember {
  channelId: string;
  userId: string;
  role: ChannelRole;
  joinedAt: string;
  lastReadAt: string | null;
  muted: boolean;
}

/**
 * 160: a posting timeout (chat_channel_restrictions), one row per channel
 * and person. In force while `until` is in the future; lifting sets it to
 * now, so a lifted row stays. RLS shows a row to its person and to those
 * who can manage the channel.
 */
export interface ChannelRestriction {
  channelId: string;
  userId: string;
  until: string;
  reason: string | null;
  setBy: string | null;
  setAt: string;
}

export interface ChannelWithMembership extends Channel {
  /** The caller's own row; null for a team channel they have not joined. */
  membership: ChannelMember | null;
}

/** 156: a voice note is an attachment of kind 'voice' with a duration. */
export type AttachmentKind = 'file' | 'voice';

export interface ChatAttachment {
  id: string;
  messageId: string;
  storagePath: string;
  name: string;
  mime: string;
  bytes: number;
  kind: AttachmentKind;
  /** Voice notes only (1..1200000); null for a file. */
  durationMs: number | null;
}

/** One element of chat_post_message(p_attachments). */
export interface AttachmentInput {
  storage_path: string;
  name: string;
  mime: string;
  bytes: number;
  kind?: AttachmentKind;
  duration_ms?: number;
}

/** 156: where a forwarded message came from (meta.forwarded). */
export interface ForwardedFrom {
  messageId: string;
  authorId: string | null;
  authorKind: AuthorKind;
  createdAt: string;
}

export interface ReactionSummary {
  emoji: string;
  count: number;
  /** Who reacted, in reaction order. */
  userIds: string[];
}

export interface ThreadReplyRef {
  id: string;
  authorId: string | null;
  createdAt: string;
}

export interface ThreadSummary {
  replyCount: number;
  lastReplyAt: string | null;
  /** Up to 3 distinct reply authors, most recent first. */
  authorIds: string[];
  /** The replies counted (deleted ones are not), oldest first. Kept so events apply exactly. */
  replies: ThreadReplyRef[];
}

export interface ChatMessage {
  id: string;
  channelId: string;
  accountId: string;
  threadRootId: string | null;
  authorKind: AuthorKind;
  /** NULL for a system post. */
  authorId: string | null;
  /** '' once deleted, '[erased]' once erased. */
  body: string;
  meta: Record<string, unknown>;
  createdAt: string;
  editedAt: string | null;
  deletedAt: string | null;
  erasedAt: string | null;
  /** 160: who deleted it; null when not deleted (or deleted before 160). */
  deletedBy: string | null;
  /** 156: the message this one quotes; null when it quotes none. */
  replyToId: string | null;
  /** 156: set on a forwarded copy; null otherwise. */
  forwarded: ForwardedFrom | null;
  attachments: ChatAttachment[];
  reactions: ReactionSummary[];
  /** Top-level messages only; null when there are no replies (or not loaded). */
  thread: ThreadSummary | null;
}

/** 156 chat_typing row: who is typing where, as of `at`. */
export interface TypingRow {
  channelId: string;
  accountId: string;
  userId: string;
  /** NULL: the channel's main timeline. */
  threadRootId: string | null;
  at: string;
  /** 156: a stop marks the row instead of deleting it; a stopped row is nobody typing. */
  stopped: boolean;
}

/** 156 chat_voice_plays row: someone played a voice note. */
export interface VoicePlay {
  messageId: string;
  userId: string;
  playedAt: string;
}

/** 156 chat_channel_files row: an attachment with its message context. */
export interface ChannelFile extends ChatAttachment {
  createdAt: string;
  authorId: string | null;
  threadRootId: string | null;
}

export interface MessagePage {
  /** Oldest first. */
  messages: ChatMessage[];
  /** More older messages exist. */
  hasMore: boolean;
}

export interface Pin {
  channelId: string;
  messageId: string;
  pinnedBy: string;
  pinnedAt: string;
  message: ChatMessage | null;
}

/** One earlier version of a message (internal_message_edits, 087). */
export interface MessageEdit {
  id: string;
  messageId: string;
  /** The body as it stood before this edit. */
  previousBody: string;
  editedAt: string;
  editedBy: string;
}

export interface ChatTagRef {
  name: string;
  color: string;
}

/** shared_conversations.snapshot, frozen at share time (087). */
export interface SharedSnapshot {
  contactName: string | null;
  /** Masked: '+971 XXXXXXX12'. */
  phone: string | null;
  company: string | null;
  chatTag: ChatTagRef | null;
  owner: string | null;
  lastMessages: {
    senderType: string;
    contentText: string | null;
    createdAt: string;
  }[];
  takenAt: string | null;
  /**
   * The customer was erased (406): the copy holds only `taken_at`, and
   * the card shows that alone.
   */
  erased: boolean;
}

export interface SharedCard {
  messageId: string;
  /** Null, like every snapshot field, unless the caller may open the conversation. */
  conversationId: string | null;
  snapshot: SharedSnapshot;
  /**
   * The caller may open the conversation now (087 re-checks the inbox
   * at read time). Otherwise the database sends no snapshot, id or live
   * fields, only that a card is there.
   */
  canOpen: boolean;
  chatTag: ChatTagRef | null;
  status: string | null;
  lastMessageAt: string | null;
}

export interface ChatPerson {
  userId: string;
  fullName: string | null;
  avatarUrl: string | null;
  /** The account role (owner … viewer, bank_guest). */
  role: string;
  bankCode: string | null;
  presenceStatus: string | null;
  lastSeenAt: string | null;
  /**
   * Deactivated here (277): listed so that what they wrote keeps its
   * name, never offered in a picker. Someone removed from the workspace
   * is not listed at all.
   */
  deactivated: boolean;
  /**
   * Somebody the viewer may see (449). False for a colleague known by
   * name only, from a shared private channel, deal room or DM, or from
   * what they wrote: never offered in a picker.
   */
  listed: boolean;
}

export interface UnreadCount {
  channelId: string;
  unread: number;
  mentions: number;
  /** Muted by the caller (091): its unread stays out of the workspace badge. */
  muted: boolean;
}

export interface WorkspaceBadge {
  accountId: string;
  unread: number;
  mentions: number;
}

export interface SearchHit {
  messageId: string;
  channelId: string;
  threadRootId: string | null;
  authorId: string | null;
  body: string;
  createdAt: string;
  rank: number;
}

export interface ChatNotification {
  id: string;
  userId: string;
  accountId: string;
  messageId: string;
  kind: ChatNotificationKind;
  createdAt: string;
  readAt: string | null;
}

// ---------- mappers ----------

type Row = Record<string, unknown>;
const str = (v: unknown): string =>
  typeof v === 'string' ? v : String(v ?? '');
const opt = (v: unknown): string | null => (v == null ? null : str(v));
const num = (v: unknown): number =>
  typeof v === 'number' ? v : Number(v ?? 0);
const obj = (v: unknown): Row =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : {};

/** A 157 channel rule; anything but 'admins' (an older database) is 'everyone'. */
const channelRule = (v: unknown): ChannelRule =>
  v === 'admins' ? 'admins' : 'everyone';

export function toChannel(r: Row): Channel {
  const dmKey = opt(r.dm_key);
  return {
    id: str(r.id),
    accountId: str(r.account_id),
    kind: str(r.kind) as ChannelKind,
    name: opt(r.name),
    topic: opt(r.topic),
    dmMemberIds: dmKey ? dmKey.split(',').filter(Boolean) : [],
    createdBy: str(r.created_by),
    archivedAt: opt(r.archived_at),
    createdAt: str(r.created_at),
    posting: channelRule(r.posting),
    threadReplies: channelRule(r.thread_replies),
    mentionEveryone: channelRule(r.mention_everyone),
    audienceMinRole: opt(r.audience_min_role),
    audienceTeamRestricted: r.audience_team_restricted === true,
  };
}

export function toChannelMember(r: Row): ChannelMember {
  return {
    channelId: str(r.channel_id),
    userId: str(r.user_id),
    role: str(r.role) as ChannelRole,
    joinedAt: str(r.joined_at),
    lastReadAt: opt(r.last_read_at),
    muted: r.muted === true,
  };
}

export function toChannelRestriction(r: Row): ChannelRestriction {
  return {
    channelId: str(r.channel_id),
    userId: str(r.user_id),
    until: str(r.until),
    reason: opt(r.reason),
    setBy: opt(r.set_by),
    setAt: str(r.set_at),
  };
}

function toForwarded(meta: Row): ForwardedFrom | null {
  const f = obj(meta.forwarded);
  if (typeof f.message_id !== 'string' || typeof f.created_at !== 'string')
    return null;
  return {
    messageId: f.message_id,
    authorId: typeof f.author_id === 'string' ? f.author_id : null,
    authorKind: f.author_kind === 'system' ? 'system' : 'user',
    createdAt: f.created_at,
  };
}

export function toChatMessage(r: Row): ChatMessage {
  const meta = obj(r.meta);
  return {
    id: str(r.id),
    channelId: str(r.channel_id),
    accountId: str(r.account_id),
    threadRootId: opt(r.thread_root_id),
    authorKind: r.author_kind === 'system' ? 'system' : 'user',
    authorId: opt(r.author_id),
    body: str(r.body),
    meta,
    createdAt: str(r.created_at),
    editedAt: opt(r.edited_at),
    deletedAt: opt(r.deleted_at),
    erasedAt: opt(r.erased_at),
    deletedBy: opt(r.deleted_by),
    replyToId: opt(r.reply_to_id),
    forwarded: toForwarded(meta),
    attachments: [],
    reactions: [],
    thread: null,
  };
}

export function toAttachment(r: Row): ChatAttachment {
  return {
    id: str(r.id),
    messageId: str(r.message_id),
    storagePath: str(r.storage_path),
    name: str(r.name),
    mime: str(r.mime),
    bytes: num(r.bytes),
    kind: r.kind === 'voice' ? 'voice' : 'file',
    durationMs: r.duration_ms == null ? null : num(r.duration_ms),
  };
}

export const toTypingRow = (r: Row): TypingRow => ({
  channelId: str(r.channel_id),
  accountId: str(r.account_id),
  userId: str(r.user_id),
  threadRootId: opt(r.thread_root_id),
  at: str(r.at),
  stopped: r.stopped === true,
});

export const toVoicePlay = (r: Row): VoicePlay => ({
  messageId: str(r.message_id),
  userId: str(r.user_id),
  playedAt: str(r.played_at),
});

export const toChannelFile = (r: Row): ChannelFile => ({
  // chat_channel_files names the attachment id `id`.
  ...toAttachment(r),
  createdAt: str(r.created_at),
  authorId: opt(r.author_id),
  threadRootId: opt(r.thread_root_id),
});

/**
 * A call card (103), read live from the call. Every field but
 * `messageId`, `canOpen` and `erased` is null unless the caller may see
 * the call now; an erased call has `erased` and no details at all.
 */
export interface SharedCallCard {
  messageId: string;
  canOpen: boolean;
  erased: boolean;
  callId: string | null;
  direction: 'inbound' | 'outbound' | 'internal' | null;
  status: string | null;
  startedAt: string | null;
  talkSeconds: number | null;
  outcome: string | null;
  /** An excerpt (280 characters at most). */
  notes: string | null;
  agentName: string | null;
  contactId: string | null;
  contactName: string | null;
  /** Masked: '+971 XXXXXXX12'. */
  phone: string | null;
}

const DIRECTIONS = ['inbound', 'outbound', 'internal'] as const;

export function toSharedCallCard(r: Row): SharedCallCard {
  const d = DIRECTIONS.find((x) => x === r.direction) ?? null;
  return {
    messageId: str(r.message_id),
    canOpen: r.can_open === true,
    erased: r.erased === true,
    callId: opt(r.call_id),
    direction: d,
    status: opt(r.status),
    startedAt: opt(r.started_at),
    talkSeconds: typeof r.talk_seconds === 'number' ? r.talk_seconds : null,
    outcome: opt(r.outcome),
    notes: opt(r.notes),
    agentName: opt(r.agent_name),
    contactId: opt(r.contact_id),
    contactName: opt(r.contact_name),
    phone: opt(r.phone),
  };
}

/**
 * A shared WhatsApp history card (401), read live from the customer's
 * stored history. Every field but `messageId` and `hidden` is null when
 * `hidden`: the reader may only learn that a card is there.
 */
export interface SharedWaHistoryCard {
  messageId: string;
  hidden: boolean;
  importId: string | null;
  contactId: string | null;
  contactName: string | null;
  messageCount: number | null;
  mediaCount: number | null;
  firstSentAt: string | null;
  lastSentAt: string | null;
  importedAt: string | null;
}

const count = (v: unknown): number | null =>
  typeof v === 'number' ? v : typeof v === 'string' && v ? Number(v) : null;

export function toSharedWaHistoryCard(r: Row): SharedWaHistoryCard {
  return {
    messageId: str(r.message_id),
    // Anything but an explicit false is hidden: fail closed.
    hidden: r.hidden !== false,
    importId: opt(r.import_id),
    contactId: opt(r.contact_id),
    contactName: opt(r.contact_name),
    messageCount: count(r.message_count),
    mediaCount: count(r.media_count),
    firstSentAt: opt(r.first_sent_at),
    lastSentAt: opt(r.last_sent_at),
    importedAt: opt(r.imported_at),
  };
}

function toTagRef(v: unknown): ChatTagRef | null {
  const t = obj(v);
  return typeof t.name === 'string'
    ? { name: t.name, color: str(t.color) }
    : null;
}

export function toSharedCard(r: Row): SharedCard {
  const s = obj(r.snapshot);
  return {
    messageId: str(r.message_id),
    conversationId: opt(r.conversation_id),
    snapshot: {
      contactName: opt(s.contact_name),
      phone: opt(s.phone),
      company: opt(s.company),
      chatTag: toTagRef(s.chat_tag),
      owner: opt(s.owner),
      lastMessages: (Array.isArray(s.last_messages) ? s.last_messages : []).map(
        (m: unknown) => {
          const x = obj(m);
          return {
            senderType: str(x.sender_type),
            contentText: opt(x.content_text),
            createdAt: str(x.created_at),
          };
        }
      ),
      takenAt: opt(s.taken_at),
      erased: s.erased === true,
    },
    canOpen: r.can_open === true,
    chatTag: toTagRef(r.chat_tag),
    status: opt(r.status),
    lastMessageAt: opt(r.last_message_at),
  };
}

export function toChatPerson(r: Row): ChatPerson {
  return {
    userId: str(r.user_id),
    fullName: opt(r.full_name),
    avatarUrl: opt(r.avatar_url),
    role: str(r.role),
    bankCode: opt(r.bank_code),
    presenceStatus: opt(r.presence_status),
    lastSeenAt: opt(r.last_seen_at),
    // Absent from a database without 277, which lists nobody deactivated.
    deactivated: r.deactivated === true,
    // Absent from a database without 449, which lists everybody.
    listed: r.listed !== false,
  };
}

export const toUnreadCount = (r: Row): UnreadCount => ({
  channelId: str(r.channel_id),
  unread: num(r.unread),
  mentions: num(r.mentions),
  muted: r.muted === true,
});

export const toMessageEdit = (r: Row): MessageEdit => ({
  id: str(r.id),
  messageId: str(r.message_id),
  previousBody: str(r.previous_body),
  editedAt: str(r.edited_at),
  editedBy: str(r.edited_by),
});

export const toWorkspaceBadge = (r: Row): WorkspaceBadge => ({
  accountId: str(r.account_id),
  unread: num(r.unread),
  mentions: num(r.mentions),
});

export const toSearchHit = (r: Row): SearchHit => ({
  messageId: str(r.message_id),
  channelId: str(r.channel_id),
  threadRootId: opt(r.thread_root_id),
  authorId: opt(r.author_id),
  body: str(r.body),
  createdAt: str(r.created_at),
  rank: num(r.rank),
});

export const toChatNotification = (r: Row): ChatNotification => ({
  id: str(r.id),
  userId: str(r.user_id),
  accountId: str(r.account_id),
  messageId: str(r.message_id),
  kind: str(r.kind) as ChatNotificationKind,
  createdAt: str(r.created_at),
  readAt: opt(r.read_at),
});

export function toPin(r: Row): Pin {
  return {
    channelId: str(r.channel_id),
    messageId: str(r.message_id),
    pinnedBy: str(r.pinned_by),
    pinnedAt: str(r.pinned_at),
    message: r.message ? toChatMessage(obj(r.message)) : null,
  };
}
