/**
 * The morning brief's WhatsApp message (453): the short version of the
 * brief, to the person's own number. English, like every staff alert.
 * Urgent items in full (with a link to the chat), High items one line
 * each, Regular only counted; the worklist has the whole brief. Pure.
 *
 * The log (`staff_alert_sends.message_text`) never keeps this text, only
 * `briefLogText`'s counts: the message names customers.
 */
import {
  countByPriority,
  type BriefItem,
  type BriefReason,
  type TodayEntry,
} from './types';

/** WhatsApp takes 4,096; a staff phone shows less without "Read more". */
export const BRIEF_MESSAGE_MAX = 3_500;
/** Urgent items written in full; more are listed like High ones. */
export const URGENT_IN_FULL = 5;
/** High items listed; the rest are counted. */
export const HIGH_LISTED = 8;
/** Today's entries listed; the rest are counted. */
export const TODAY_LISTED = 8;

const HOUR_MS = 3_600_000;

function waitedText(iso: string | null, now: number): string {
  if (!iso) return '';
  const h = Math.floor((now - Date.parse(iso)) / HOUR_MS);
  if (!Number.isFinite(h) || h < 1) return 'less than an hour';
  if (h < 48) return `${h} h`;
  return `${Math.floor(h / 24)} days`;
}

/** The rules' own line for an item: what the AI line stands in for. */
export function reasonLine(item: BriefItem, now: number): string {
  if (item.kind === 'task') {
    const days = Math.floor((now - Date.parse(item.dueAt)) / (24 * HOUR_MS));
    return `Reminder "${item.title}" overdue ${days >= 1 ? `${days} ${days === 1 ? 'day' : 'days'}` : 'since earlier today'}`;
  }
  const parts: string[] = [];
  const has = (r: BriefReason) => item.reasons.includes(r);
  if (has('waiting_long') || has('waiting'))
    parts.push(
      `waiting for your reply for ${waitedText(item.waitingSince, now)}`
    );
  if (has('mention_unanswered'))
    parts.push(`${item.mentionedBy ?? 'A colleague'} mentioned you in a note`);
  if (has('unread') && !has('waiting') && !has('waiting_long'))
    parts.push(`${item.unread} unread`);
  if (has('voice_note'))
    parts.push(
      `${item.voiceNotes} voice ${item.voiceNotes === 1 ? 'note' : 'notes'} to listen to`
    );
  if (has('mentioned') && !has('mention_unanswered'))
    parts.push(`${item.mentionedBy ?? 'A colleague'} mentioned you`);
  if (has('quiet'))
    parts.push(
      `no message for ${item.quietDays ?? 0} ${item.quietDays === 1 ? 'day' : 'days'}, a check-in could help`
    );
  if (parts.length === 0) parts.push('new messages yesterday');
  const line = parts.join(', ');
  return line.charAt(0).toUpperCase() + line.slice(1);
}

function who(item: BriefItem): string {
  if (item.kind === 'task') return 'Reminder';
  return item.name ?? 'Customer';
}

function timeIn(zone: string, iso: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(iso));
}

export function briefDateLabel(zone: string, localDate: string): string {
  // Noon UTC of the date: the same calendar day in every zone.
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'UTC',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  }).format(new Date(`${localDate}T12:00:00Z`));
}

export interface BriefMessageInput {
  firstName: string | null;
  localDate: string;
  zone: string;
  now: number;
  items: readonly BriefItem[];
  today: readonly TodayEntry[];
  /** The app's origin, no trailing slash; '' leaves links out. */
  appUrl: string;
  /** 458: reminders the brief moved to today itself. */
  moved?: number;
  /** 458: the numbered drafts block (agent-drafts.ts); '' for none. */
  drafts?: string;
  /**
   * 458: this person approves drafts by their number, so nothing else in
   * their brief is numbered, also on a day without drafts.
   */
  numbersAreDrafts?: boolean;
}

/** WhatsApp's own limit on one text message. */
const WHATSAPP_TEXT_MAX = 4_000;

export function briefMessage(input: BriefMessageInput): string {
  const { items, now, appUrl } = input;
  const n = countByPriority(items);
  const hello = input.firstName
    ? `Good morning ${input.firstName}`
    : 'Good morning';
  const out: string[] = [
    `*${hello}, here is your brief for ${briefDateLabel(input.zone, input.localDate)}*`,
    items.length === 0
      ? 'Nothing is waiting on you from the last 24 hours.'
      : `${items.length} ${items.length === 1 ? 'thing needs' : 'things need'} you today: ${n.urgent} urgent, ${n.high} high, ${n.regular} regular.`,
  ];
  const moved = input.moved ?? 0;
  if (moved > 0)
    out.push(
      `I moved ${moved} ${moved === 1 ? 'reminder' : 'reminders'} that ${moved === 1 ? 'was' : 'were'} 2 days or more late to today.`
    );

  if (input.today.length > 0) {
    out.push('', '*TODAY*');
    for (const e of input.today.slice(0, TODAY_LISTED)) {
      const at = e.allDay ? 'All day' : timeIn(input.zone, e.start);
      const what = e.kind === 'task' ? `Reminder: ${e.title}` : e.title;
      out.push(`${at} ${what}${e.location ? ` (${e.location})` : ''}`);
    }
    if (input.today.length > TODAY_LISTED)
      out.push(`and ${input.today.length - TODAY_LISTED} more`);
  }

  // Where a "1" approves a draft, a number may only mean one (approve.ts).
  let k = 0;
  const mark = () => {
    k += 1;
    return input.drafts || input.numbersAreDrafts ? '•' : `${k}.`;
  };
  const urgent = items.filter((i) => i.priority === 'urgent');
  const high = items.filter((i) => i.priority === 'high');
  if (urgent.length > 0) {
    out.push('', '*URGENT*');
    for (const item of urgent.slice(0, URGENT_IN_FULL)) {
      out.push(`${mark()} ${who(item)}`);
      out.push(item.summary ?? reasonLine(item, now));
      if (item.summary) out.push(reasonLine(item, now));
      if (item.next) out.push(`→ ${item.next}`);
      if (appUrl && item.conversationId)
        out.push(`${appUrl}/inbox?c=${item.conversationId}`);
    }
  }
  const listed = [...urgent.slice(URGENT_IN_FULL), ...high];
  if (listed.length > 0) {
    out.push(
      '',
      urgent.length > URGENT_IN_FULL
        ? '*MORE URGENT AND HIGH PRIORITY*'
        : '*HIGH PRIORITY*'
    );
    for (const item of listed.slice(0, HIGH_LISTED)) {
      out.push(
        `${mark()} ${who(item)} · ${item.next ?? reasonLine(item, now)}`
      );
    }
    if (listed.length > HIGH_LISTED)
      out.push(`and ${listed.length - HIGH_LISTED} more`);
  }
  if (n.regular > 0) out.push('', `*REGULAR*: ${n.regular} more in your brief`);
  if (appUrl) out.push('', `Full brief: ${appUrl}/worklist`);

  const drafts = input.drafts ?? '';
  if (!drafts) return fit(out, BRIEF_MESSAGE_MAX);
  // The drafts go whole: the person approves exactly what they read.
  const room = Math.min(
    BRIEF_MESSAGE_MAX,
    WHATSAPP_TEXT_MAX - drafts.length - 2
  );
  return `${fit(out, room)}\n\n${drafts}`;
}

/** Drops whole lines from the end of the lists until it fits. */
function fit(lines: string[], max: number): string {
  let text = lines.join('\n');
  if (text.length <= max) return text;
  const tail = lines.slice(-2);
  const body = lines.slice(0, -2);
  while (body.length > 2) {
    body.pop();
    text = [...body, '…', ...tail].join('\n');
    if (text.length <= max) return text;
  }
  return text.slice(0, max);
}

/** What the send log keeps: counts and the number, never a name. */
export function briefLogText(
  items: readonly BriefItem[],
  today: readonly TodayEntry[],
  from: string
): string {
  const n = countByPriority(items);
  return `Morning brief: ${n.urgent} urgent, ${n.high} high, ${n.regular} regular, ${today.length} today${from ? `; from ${from}` : ''}`;
}
