/**
 * The morning brief (migration 453): one brief per person and workspace
 * day of the chats that are theirs, sorted Urgent / High / Regular, with
 * today's meetings and reminders. The rules decide the priority; the AI
 * only writes each chat's summary and next step.
 *
 * These shapes are what `morning_briefs.items` / `.today` hold and what
 * `morning_brief_chats` (453) hands out. Change the SQL with them.
 */

export const BRIEF_PRIORITIES = ['urgent', 'high', 'regular'] as const;
export type BriefPriority = (typeof BRIEF_PRIORITIES)[number];

/** The rules' numbers (docs/morning-brief.md states them for people). */
export const BRIEF_RULES = {
  /** The brief covers what happened in this many hours before it. */
  windowHours: 24,
  /** A customer waiting at least this long for a reply is Urgent. */
  urgentWaitHours: 4,
  /** An unanswered mention at least this old is Urgent; younger, High. */
  urgentMentionHours: 4,
  /** A reminder overdue at least this many days is Urgent; less, High. */
  urgentOverdueDays: 2,
  /** An own chat with no message for this many days gets a check-in draft. */
  quietDays: 3,
  /** Chats the AI summarises, most urgent first; the rest get the rules' line. */
  maxAiItems: 15,
  /** Messages of each chat the AI reads, newest first. */
  aiMessagesPerChat: 30,
  /** Items a brief keeps. */
  maxItems: 80,
} as const;

/** 453's state of an item a person worked through. */
export const BRIEF_ITEM_STATES = [
  'done',
  'later',
  'drafted',
  'opened',
] as const;
export type BriefItemState = (typeof BRIEF_ITEM_STATES)[number];

/** Why an item is in the brief, and why at its priority. */
export const BRIEF_REASONS = [
  'waiting_long',
  'waiting',
  'mention_unanswered',
  'unread',
  'voice_note',
  'reminder_overdue',
  'mentioned',
  'quiet',
  'active',
] as const;
export type BriefReason = (typeof BRIEF_REASONS)[number];

/** One chat as `morning_brief_chats` (453) hands it out. Facts, no text. */
export interface BriefChatFacts {
  conversation_id: string;
  contact_id: string;
  contact_name: string | null;
  /** Assigned to the person. */
  assigned: boolean;
  /** The customer is under the person's name (contacts.user_id). */
  owner: boolean;
  /** On a staff member's own WhatsApp (191). */
  personal: boolean;
  opted_out: boolean;
  status: string;
  unread: number;
  /** 237's customer_waiting_since: the customer waits for a reply. */
  waiting_since: string | null;
  last_message_at: string | null;
  /** The chat tag's name. */
  tag: string | null;
  /** Customer messages in the window. */
  customer_messages: number;
  /** Of those, voice notes. */
  voice_notes: number;
  last_staff_at: string | null;
  /** The newest note in the window that mentioned the person. */
  mentioned_at: string | null;
  mentioned_by: string | null;
  /** That note's id: the walk-through opens the chat at it. */
  mention_note_id: string | null;
  /** Somebody of the business wrote in the chat after that mention. */
  answered_mention: boolean;
}

/** An open reminder (task) of the person that is overdue. */
export interface BriefTaskFacts {
  id: string;
  title: string;
  due_at: string;
  conversation_id: string | null;
  contact_id: string | null;
}

interface BriefItemBase {
  /** `chat:<uuid>` or `task:<uuid>`: what 453's item_set takes. */
  id: string;
  priority: BriefPriority;
  /** The first is the one the line leads with. */
  reasons: BriefReason[];
  /** For ordering inside a priority: higher first. */
  score: number;
  conversationId: string | null;
  contactId: string | null;
  /** The customer's name, null when the chat has none. */
  name: string | null;
  /** What the AI read in the chat, one sentence; null without AI. */
  summary: string | null;
  /** The AI's next step; null without AI. */
  next: string | null;
}

export interface BriefChatItem extends BriefItemBase {
  kind: 'chat';
  waitingSince: string | null;
  unread: number;
  voiceNotes: number;
  mentionedBy: string | null;
  mentionedAt: string | null;
  /** The note that mentioned the person, for the chat link. */
  mentionNoteId: string | null;
  /** Days since the last message, for a quiet chat; else null. */
  quietDays: number | null;
  tag: string | null;
  /** Assigned, owner, mentioned: why the chat is the person's. */
  why: ('assigned' | 'owner' | 'mentioned')[];
  personal: boolean;
  optedOut: boolean;
}

export interface BriefTaskItem extends BriefItemBase {
  kind: 'task';
  title: string;
  dueAt: string;
}

export type BriefItem = BriefChatItem | BriefTaskItem;

/** A meeting, calendar event or reminder of today, in time order. */
export interface TodayEntry {
  /** `event:<uuid>`, `meeting:<uuid>` or `task:<uuid>`. */
  id: string;
  kind: 'event' | 'meeting' | 'task';
  title: string;
  /** ISO instant; for an all-day entry the day's start. */
  start: string;
  allDay: boolean;
  location: string | null;
}

/** What the build hands to storage and to the message. */
export interface BuiltBrief {
  items: BriefItem[];
  today: TodayEntry[];
  contactIds: string[];
  aiUsed: boolean;
}

/** A `morning_briefs` row as the worklist reads it. */
export interface MorningBriefRow {
  id: string;
  local_date: string;
  built_at: string;
  items: BriefItem[];
  today: TodayEntry[];
  ai_used: boolean;
  item_states: Record<string, { state: BriefItemState; at: string }>;
}

export function countByPriority(
  items: readonly Pick<BriefItem, 'priority'>[]
): Record<BriefPriority, number> {
  const out: Record<BriefPriority, number> = { urgent: 0, high: 0, regular: 0 };
  for (const i of items) out[i.priority] += 1;
  return out;
}
