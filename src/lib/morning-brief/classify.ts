/**
 * The morning brief's rules (453): which priority each chat and overdue
 * reminder gets, and in what order. Pure: the facts come from
 * `morning_brief_chats` and the person's open tasks, and nothing here
 * reads a message's text. The AI never moves an item between priorities.
 *
 * Urgent  a customer waiting for a reply for urgentWaitHours or more, a
 *         colleague's mention unanswered for urgentMentionHours or more,
 *         or a reminder overdue urgentOverdueDays or more.
 * High    a customer waiting for less, unread messages, an unanswered
 *         mention that is younger, a voice note from the customer, or a
 *         reminder overdue for less.
 * Regular every other chat of theirs with a message in the window, and a
 *         mention somebody has answered.
 */
import {
  BRIEF_RULES,
  type BriefChatFacts,
  type BriefChatItem,
  type BriefItem,
  type BriefPriority,
  type BriefReason,
  type BriefTaskFacts,
  type BriefTaskItem,
} from './types';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const PRIORITY_ORDER: Record<BriefPriority, number> = {
  urgent: 0,
  high: 1,
  regular: 2,
};

const hoursSince = (iso: string | null, now: number): number => {
  if (!iso) return 0;
  const at = Date.parse(iso);
  return Number.isFinite(at) ? Math.max(0, (now - at) / HOUR_MS) : 0;
};

export function classifyChat(
  f: BriefChatFacts,
  now: number,
  rules = BRIEF_RULES
): BriefChatItem {
  const reasons: BriefReason[] = [];
  let priority: BriefPriority = 'regular';
  const raise = (to: BriefPriority) => {
    if (PRIORITY_ORDER[to] < PRIORITY_ORDER[priority]) priority = to;
  };

  const waited = f.waiting_since ? hoursSince(f.waiting_since, now) : null;
  const mentionOpen = f.mentioned_at !== null && !f.answered_mention;
  const mentionAge = mentionOpen ? hoursSince(f.mentioned_at, now) : 0;

  if (waited !== null && waited >= rules.urgentWaitHours) {
    reasons.push('waiting_long');
    raise('urgent');
  }
  if (mentionOpen && mentionAge >= rules.urgentMentionHours) {
    reasons.push('mention_unanswered');
    raise('urgent');
  }
  if (waited !== null && waited < rules.urgentWaitHours) {
    reasons.push('waiting');
    raise('high');
  }
  if (mentionOpen && mentionAge < rules.urgentMentionHours) {
    reasons.push('mention_unanswered');
    raise('high');
  }
  if (f.unread > 0) {
    reasons.push('unread');
    raise('high');
  }
  if (f.voice_notes > 0 && waited !== null) {
    reasons.push('voice_note');
    raise('high');
  }
  if (f.mentioned_at !== null && !mentionOpen) reasons.push('mentioned');
  // An own chat gone quiet (bhoopal, 2026-12-18): a check-in draft.
  const quietFor = f.last_message_at
    ? Math.floor(hoursSince(f.last_message_at, now) / 24)
    : null;
  const quiet =
    reasons.length === 0 &&
    (f.assigned || f.owner) &&
    quietFor !== null &&
    quietFor >= rules.quietDays;
  if (quiet) reasons.push('quiet');
  if (reasons.length === 0) reasons.push('active');

  const why: BriefChatItem['why'] = [];
  if (f.assigned) why.push('assigned');
  if (f.owner) why.push('owner');
  if (f.mentioned_at !== null) why.push('mentioned');

  // Inside a priority: the longest wait first, then unread, then the
  // newest activity.
  const score =
    (waited ?? 0) * 10 +
    mentionAge * 5 +
    Math.min(f.unread, 20) +
    (f.last_message_at
      ? Math.max(0, 1 - hoursSince(f.last_message_at, now) / 48)
      : 0);

  return {
    kind: 'chat',
    id: `chat:${f.conversation_id}`,
    priority,
    reasons,
    score,
    conversationId: f.conversation_id,
    contactId: f.contact_id,
    name: f.contact_name,
    summary: null,
    next: null,
    waitingSince: f.waiting_since,
    unread: f.unread,
    voiceNotes: f.voice_notes,
    mentionedBy: f.mentioned_at !== null ? f.mentioned_by : null,
    mentionedAt: f.mentioned_at,
    mentionNoteId: f.mentioned_at !== null ? f.mention_note_id : null,
    quietDays: quiet ? quietFor : null,
    tag: f.tag,
    why,
    personal: f.personal,
    optedOut: f.opted_out,
  };
}

export function classifyTask(
  t: BriefTaskFacts,
  now: number,
  rules = BRIEF_RULES
): BriefTaskItem | null {
  const due = Date.parse(t.due_at);
  if (!Number.isFinite(due) || due >= now) return null;
  const days = (now - due) / DAY_MS;
  return {
    kind: 'task',
    id: `task:${t.id}`,
    priority: days >= rules.urgentOverdueDays ? 'urgent' : 'high',
    reasons: ['reminder_overdue'],
    score: days * 10,
    conversationId: t.conversation_id,
    contactId: t.contact_id,
    name: null,
    summary: null,
    next: null,
    title: t.title,
    dueAt: t.due_at,
  };
}

/** Urgent first, then High, then Regular; inside each, by score. */
export function sortBrief<T extends BriefItem>(items: T[]): T[] {
  return [...items].sort(
    (a, b) =>
      PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] ||
      b.score - a.score ||
      a.id.localeCompare(b.id)
  );
}

/**
 * Every item of the brief, sorted and capped. A reminder whose chat is
 * itself in the brief stays a separate item: it is its own thing to do.
 */
export function classifyBrief(
  input: {
    chats: readonly BriefChatFacts[];
    tasks: readonly BriefTaskFacts[];
    now: number;
  },
  rules = BRIEF_RULES
): BriefItem[] {
  const items: BriefItem[] = input.chats.map((c) =>
    classifyChat(c, input.now, rules)
  );
  for (const t of input.tasks) {
    const item = classifyTask(t, input.now, rules);
    if (item) items.push(item);
  }
  return sortBrief(items).slice(0, rules.maxItems);
}
