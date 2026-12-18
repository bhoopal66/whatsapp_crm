/**
 * The worklist's words for why an item is in the morning brief: message
 * keys of the `MorningBrief` catalogue with their values, in the order the
 * line reads. The WhatsApp text has its own English line (message.ts).
 * Pure.
 */
import type { BriefItem, BriefItemState, MorningBriefRow } from './types';

const HOUR_MS = 3_600_000;

export interface ReasonPart {
  key:
    | 'reasonWaitingNow'
    | 'reasonWaitingHours'
    | 'reasonWaitingDays'
    | 'reasonMention'
    | 'reasonUnread'
    | 'reasonVoice'
    | 'reasonMentioned'
    | 'reasonActive'
    | 'reasonQuiet'
    | 'reasonOverdue'
    | 'reasonOverdueToday';
  values: Record<string, string | number>;
}

export function reasonParts(item: BriefItem, now: number): ReasonPart[] {
  if (item.kind === 'task') {
    const days = Math.floor((now - Date.parse(item.dueAt)) / (24 * HOUR_MS));
    return days >= 1
      ? [{ key: 'reasonOverdue', values: { title: item.title, days } }]
      : [{ key: 'reasonOverdueToday', values: { title: item.title } }];
  }
  const out: ReasonPart[] = [];
  const has = (r: BriefItem['reasons'][number]) => item.reasons.includes(r);
  const waiting = has('waiting_long') || has('waiting');
  if (waiting) {
    const h = item.waitingSince
      ? Math.floor((now - Date.parse(item.waitingSince)) / HOUR_MS)
      : 0;
    if (!Number.isFinite(h) || h < 1)
      out.push({ key: 'reasonWaitingNow', values: {} });
    else if (h < 48)
      out.push({ key: 'reasonWaitingHours', values: { hours: h } });
    else
      out.push({
        key: 'reasonWaitingDays',
        values: { days: Math.floor(h / 24) },
      });
  }
  const who = item.mentionedBy ?? '';
  if (has('mention_unanswered'))
    out.push({ key: 'reasonMention', values: { name: who } });
  if (has('unread') && !waiting)
    out.push({ key: 'reasonUnread', values: { count: item.unread } });
  if (has('voice_note'))
    out.push({ key: 'reasonVoice', values: { count: item.voiceNotes } });
  if (has('mentioned') && !has('mention_unanswered'))
    out.push({ key: 'reasonMentioned', values: { name: who } });
  if (has('quiet'))
    out.push({ key: 'reasonQuiet', values: { days: item.quietDays ?? 0 } });
  if (out.length === 0) out.push({ key: 'reasonActive', values: {} });
  return out;
}

/** The person has dealt with it, or put it off: either way, not next. */
export function isHandled(
  row: Pick<MorningBriefRow, 'item_states'>,
  itemId: string
): boolean {
  const s: BriefItemState | undefined = row.item_states[itemId]?.state;
  return s === 'done' || s === 'later';
}

/** Where "Go through one by one" starts: the first item not handled yet. */
export function firstOpenIndex(
  row: Pick<MorningBriefRow, 'items' | 'item_states'>
): number {
  const i = row.items.findIndex((item) => !isHandled(row, item.id));
  return i === -1 ? 0 : i;
}

/** The next item not handled yet after `from`, wrapping; -1 when none. */
export function nextOpenIndex(
  row: Pick<MorningBriefRow, 'items' | 'item_states'>,
  from: number
): number {
  const n = row.items.length;
  for (let k = 1; k <= n; k++) {
    const i = (from + k) % n;
    if (!isHandled(row, row.items[i].id)) return i;
  }
  return -1;
}

/** The task a `task:<uuid>` item names, or null. */
export function taskIdOf(itemId: string): string | null {
  const m = /^task:([0-9a-f-]{36})$/.exec(itemId);
  return m ? m[1] : null;
}

/**
 * Where "Move" starts: tomorrow at 09:00 on the person's own clock, as
 * `YYYY-MM-DDTHH:mm` for a datetime-local field.
 */
export function moveDefault(now: Date): string {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T09:00`;
}

/**
 * Whether the walk-through may ask the AI for a draft at all, by hand or
 * by itself: a chat with a customer who did not opt out, never a personal
 * chat (the person's own number is never sent to a model).
 */
export function canDraftItem(item: BriefItem): boolean {
  return (
    item.kind === 'chat' &&
    !!item.conversationId &&
    !item.optedOut &&
    !item.personal
  );
}

/**
 * The walk-through drafts a reply by itself for a customer still waiting
 * or with unread messages, or a check-in for a chat gone quiet (bhoopal,
 * 2026-12-18): the agent checks and
 * sends it. Never for a personal chat or a customer who opted out.
 */
export function draftsOnOpen(item: BriefItem): boolean {
  return (
    canDraftItem(item) &&
    item.kind === 'chat' &&
    item.reasons.some(
      (r) =>
        r === 'waiting_long' ||
        r === 'waiting' ||
        r === 'unread' ||
        r === 'quiet'
    )
  );
}
