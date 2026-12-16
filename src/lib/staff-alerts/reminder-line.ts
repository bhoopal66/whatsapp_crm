/**
 * The line a To submit summary leaves in the history of each chat it
 * named (442): in the customer's own chat a `conversation_events` row, in
 * the case's WhatsApp group what `to_submit_reminders` answers. Staff
 * only, nothing of it goes to the customer. Pure.
 */
import type { ConversationEvent } from '@/types';

export interface ToSubmitReminder {
  /** When that day's first summary went out. */
  at: string;
  /** Since when the case has been in To submit. */
  since: string;
  /** Who got it, by name; null for someone who is gone. */
  people: (string | null)[];
  /** The case's bank, where one chat may belong to several cases. */
  bank?: string | null;
}

/** A customer's chat: the reminder in its event. */
export function reminderOfEvent(
  event: Pick<ConversationEvent, 'created_at' | 'details'>,
  nameOf: (userId: string) => string | null
): ToSubmitReminder {
  const { since, bank, people } = event.details ?? {};
  return {
    at: event.created_at,
    since: typeof since === 'string' ? since : event.created_at,
    bank: typeof bank === 'string' ? bank : null,
    people: Array.isArray(people) ? people.map((id) => nameOf(String(id))) : [],
  };
}

/**
 * Of the reminders with nothing between them only each case's newest
 * stays, with how many days came before it: a chat nobody wrote in for a
 * month would otherwise be thirty of them.
 */
export function foldReminders<T>(
  items: readonly T[],
  /** The case a reminder is about, null for anything else. */
  caseOf: (item: T) => string | null
): Array<{ item: T; earlier: number }> {
  const out: Array<{ item: T; earlier: number }> = [];
  const newest = new Map<string, { item: T; earlier: number }>();
  for (const item of [...items].reverse()) {
    const id = caseOf(item);
    const newer = id === null ? undefined : newest.get(id);
    if (newer) {
      newer.earlier += 1;
      continue;
    }
    const entry = { item, earlier: 0 };
    if (id === null) newest.clear();
    else newest.set(id, entry);
    out.push(entry);
  }
  return out.reverse();
}

export interface ReminderItem {
  reminder: ToSubmitReminder;
  earlier: number;
  created_at: string;
}

/**
 * A group's messages (oldest first, their order kept) with its reminders
 * between them. While older messages are not loaded, a reminder from
 * before the oldest one shown waits for them.
 */
export function withReminders<M extends { created_at: string }>(
  messages: readonly M[],
  reminders: readonly ToSubmitReminder[],
  hasOlder: boolean
): Array<M | ReminderItem> {
  const time = (at: string) => new Date(at).getTime();
  const from =
    hasOlder && messages.length ? time(messages[0].created_at) : -Infinity;
  const lines: ReminderItem[] = reminders
    .filter((r) => time(r.at) >= from)
    .map((reminder) => ({ reminder, earlier: 0, created_at: reminder.at }))
    .sort((a, b) => time(a.created_at) - time(b.created_at));
  const all: Array<M | ReminderItem> = [];
  let n = 0;
  for (const m of messages) {
    while (n < lines.length && time(lines[n].created_at) < time(m.created_at))
      all.push(lines[n++]);
    all.push(m);
  }
  all.push(...lines.slice(n));
  return foldReminders(all, (item) => (isReminder(item) ? 'case' : null)).map(
    ({ item, earlier }) => (isReminder(item) ? { ...item, earlier } : item)
  );
}

export function isReminder(item: object): item is ReminderItem {
  return 'reminder' in item;
}
