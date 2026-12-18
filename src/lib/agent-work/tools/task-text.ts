/**
 * What phase 4a's tasks say and when they are due, as pure functions
 * (no I/O). The words come from what the handler read through the
 * approver's own client at run time; a proposal stores none of them.
 * Times are in DEFAULT_TIME_ZONE, the app's (next-intl's) zone.
 */
import { DEFAULT_TIME_ZONE } from '@/lib/pbx/call-status';
import { localDate, parseDay } from '@/lib/pbx/call-report';
import { zoneOffsetMs } from '@/lib/team-activity/range';
import { charLength, truncateChars } from '@/lib/tasks/text';
import { TASK_TITLE_MAX } from '@/lib/tasks/types';

/** Text as one line: every run of white space (line breaks too) is one space. */
export function oneLine(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

/** `text` within `max` characters, ending in … when it was cut. */
function clip(text: string, max: number): string {
  return charLength(text) > max
    ? `${truncateChars(text, max - 1).trimEnd()}…`
    : text;
}

/** The instant the wall clock reads y-m-d hh:00 in `timeZone` (DST-safe). */
function zonedAt(
  y: number,
  m: number,
  d: number,
  hour: number,
  timeZone: string
): Date {
  const local = Date.UTC(y, m - 1, d, hour);
  const guess = local - zoneOffsetMs(local, timeZone);
  return new Date(local - zoneOffsetMs(guess, timeZone));
}

/** The calendar day (YYYY-MM-DD) of `iso` in `timeZone`, or null for a bad time. */
export function dayOf(
  iso: string,
  timeZone: string = DEFAULT_TIME_ZONE
): string | null {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  const { y, m, d } = localDate(new Date(t), timeZone);
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${pad(y, 4)}-${pad(m)}-${pad(d)}`;
}

/** A meeting action item's task title: its text, one line, within the tasks title limit. */
export function meetingTaskTitle(task: string): string | null {
  const line = oneLine(task);
  return line === '' ? null : clip(line, TASK_TITLE_MAX);
}

/**
 * A meeting action item's due time: the end of its day in `timeZone`
 * (one second before the next midnight) when `due` is an exact
 * YYYY-MM-DD date that exists; anything else ("next week", "Friday",
 * a date and a time) is left out, never guessed.
 */
export function meetingTaskDue(
  due: string | null | undefined,
  timeZone: string = DEFAULT_TIME_ZONE
): string | null {
  if (typeof due !== 'string') return null;
  const day = parseDay(due.trim());
  if (!day) return null;
  const next = zonedAt(day.y, day.m, day.d + 1, 0, timeZone);
  return new Date(next.getTime() - 1000).toISOString();
}

/**
 * "Flow <name> failed <n> times since <date>, last at step <node key>",
 * within the tasks title limit: the name gives way first, the step goes
 * when there is none.
 */
export function flowFailureTitle(f: {
  name: string;
  failed: number;
  since: string;
  lastStep: string | null;
  timeZone?: string;
}): string {
  const day = dayOf(f.since, f.timeZone) ?? f.since;
  const times = f.failed === 1 ? '1 time' : `${f.failed} times`;
  const step = f.lastStep ? oneLine(f.lastStep) : '';
  const tail = `failed ${times} since ${day}${step ? `, last at step ${clip(step, 80)}` : ''}`;
  const room = TASK_TITLE_MAX - charLength(`Flow  ${tail}`);
  const name = clip(oneLine(f.name) || 'without a name', Math.max(room, 1));
  return truncateChars(`Flow ${name} ${tail}`, TASK_TITLE_MAX);
}

/** A flow failure task's due time: the next day at 09:00 in `timeZone`. */
export function flowFailureDue(
  now: Date,
  timeZone: string = DEFAULT_TIME_ZONE
): string {
  const { y, m, d } = localDate(now, timeZone);
  return zonedAt(y, m, d + 1, 9, timeZone).toISOString();
}
