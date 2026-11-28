import type { ConsentFields } from './call-ui';
import type { SendOrigin } from '@/lib/whatsapp/send-origin';
import { isMissedCall } from './call-status';
import { foldedCallIds } from './missed-call';
import type { SoftphoneState } from './linkus-state';

// The customer page, the Calls page and the chat sidebar's CALLS rows
// (module 015). Pure: the screens read the rows, these decide what they
// say. Wording is returned as message descriptors ({ key, values } in
// the CustomerTimeline catalogue) so en/ko stay in the catalogues; a
// plain string is literal text (a clock, a channel name).

export interface Msg {
  key: string;
  values?: Record<string, string | number>;
}
export type Part = Msg | string;

// ---------- Entries ----------

/** A row of GET /api/pbx/calls, as far as the timeline reads it. */
export interface TimelineCall {
  id: string;
  direction: string;
  status: string;
  startedAt: string;
  answeredAt: string | null;
  ringSeconds: number | null;
  talkSeconds: number | null;
  userId: string | null;
  userName: string | null;
  /** Who an inbound call rang, named (calls.meta.rang_user_ids). */
  rangNames?: string[];
  disposition: string | null;
  notes: string | null;
  recordingState: string;
  /** The audio was deleted under the retention period (093). */
  recordingDeleted?: boolean;
  legalHold?: boolean;
}

export type RecordingView =
  'player' | 'held' | 'erased' | 'pending' | 'notStored' | 'expired';

/** calls.recording_state → what the box shows; none/failed: no box. */
const RECORDING_VIEW: Record<string, RecordingView> = {
  fetched: 'player',
  held: 'held',
  erased: 'erased',
  pending: 'pending',
  not_stored: 'notStored',
};

/**
 * The recording box of a call row. A fetched call whose audio the
 * retention period deleted keeps its notes and state (093 erases the
 * recording row, not the call), so the row's flag decides it.
 */
export function recordingView(
  call: Pick<TimelineCall, 'recordingState' | 'recordingDeleted'>
): RecordingView | undefined {
  const view = RECORDING_VIEW[call.recordingState];
  return view === 'player' && call.recordingDeleted ? 'expired' : view;
}

/** A recording route's 409 `code` (calls.ts recordingRefusalCode). */
const REFUSAL_VIEW: Record<string, RecordingView> = {
  expired: 'expired',
  erased: 'erased',
  not_stored: 'notStored',
};

/**
 * A refusal `code` that means there is no audio any more: deleted under
 * the retention period since the page loaded, erased, or never stored.
 * Null for any other code, where the audio still exists.
 */
export function noAudioView(code: unknown): RecordingView | null {
  return typeof code === 'string' && Object.hasOwn(REFUSAL_VIEW, code)
    ? REFUSAL_VIEW[code]
    : null;
}

/**
 * What the box shows once the server refused a play or an attach the
 * page thought possible: {@link noAudioView}; otherwise held until the
 * notice is confirmed, where the audio still exists (and can be held).
 */
export function refusalView(code: unknown): RecordingView {
  return noAudioView(code) ?? 'held';
}
export interface TimelineMessage {
  id: string;
  senderType: string;
  senderId: string | null;
  senderName: string | null;
  text: string | null;
  contentType: string;
  createdAt: string;
}
export interface TimelineNote {
  id: string;
  text: string;
  authorName: string | null;
  createdAt: string;
}
/** An internal-chat message that shared this customer's chat. */
export interface TimelineInternal {
  id: string;
  channelId: string;
  channelName: string;
  authorName: string | null;
  body: string;
  createdAt: string;
}

export type TimelineEntry =
  | { kind: 'call'; id: string; at: string; call: TimelineCall }
  | { kind: 'whatsapp'; id: string; at: string; message: TimelineMessage }
  | { kind: 'note'; id: string; at: string; note: TimelineNote }
  | { kind: 'internal'; id: string; at: string; post: TimelineInternal };
export type EntryKind = TimelineEntry['kind'];

const time = (at: string) => Date.parse(at);

/** The four sources as one list, newest first; an undated row is dropped. */
export function mergeTimeline(src: {
  calls?: TimelineCall[];
  messages?: TimelineMessage[];
  notes?: TimelineNote[];
  internal?: TimelineInternal[];
}): TimelineEntry[] {
  const out: TimelineEntry[] = [
    ...(src.calls ?? []).map(
      (call) =>
        ({ kind: 'call', id: call.id, at: call.startedAt, call }) as const
    ),
    ...(src.messages ?? []).map(
      (message) =>
        ({
          kind: 'whatsapp',
          id: message.id,
          at: message.createdAt,
          message,
        }) as const
    ),
    ...(src.notes ?? []).map(
      (note) =>
        ({ kind: 'note', id: note.id, at: note.createdAt, note }) as const
    ),
    ...(src.internal ?? []).map(
      (post) =>
        ({ kind: 'internal', id: post.id, at: post.createdAt, post }) as const
    ),
  ];
  return out
    .filter((e) => Number.isFinite(time(e.at)))
    .sort(
      (a, b) =>
        time(b.at) - time(a.at) ||
        (a.kind + a.id < b.kind + b.id
          ? -1
          : a.kind + a.id > b.kind + b.id
            ? 1
            : 0)
    );
}

export const TIMELINE_FILTERS = ['all', 'calls', 'whatsapp', 'notes'] as const;
export type TimelineFilter = (typeof TIMELINE_FILTERS)[number];

/** Notes are the staff-only kinds: contact notes and internal-chat posts. */
const FILTER_KINDS: Record<TimelineFilter, readonly EntryKind[] | null> = {
  all: null,
  calls: ['call'],
  whatsapp: ['whatsapp'],
  notes: ['note', 'internal'],
};

export function isTimelineFilter(v: string | null): v is TimelineFilter {
  return (TIMELINE_FILTERS as readonly string[]).includes(v ?? '');
}

export function filterTimeline(
  entries: TimelineEntry[],
  filter: TimelineFilter
): TimelineEntry[] {
  const kinds = FILTER_KINDS[filter];
  return kinds ? entries.filter((e) => kinds.includes(e.kind)) : entries;
}

// ---------- Days and clocks ----------

/** 'YYYY-MM-DD' of an instant in a time zone. */
export function dayKey(at: string | number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(at));
}

/** The calendar day before 'YYYY-MM-DD' (no zone: no DST to trip on). */
export function previousDay(key: string): string {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}

export interface DayGroup<T> {
  key: string;
  label: 'today' | 'yesterday' | 'date';
  items: T[];
}

/** Consecutive runs of one day, in the input's order (newest first). */
export function groupByDay<T>(
  items: T[],
  atOf: (item: T) => string,
  now: number,
  timeZone: string
): DayGroup<T>[] {
  const today = dayKey(now, timeZone);
  const yesterday = previousDay(today);
  const groups: DayGroup<T>[] = [];
  for (const item of items) {
    const key = dayKey(atOf(item), timeZone);
    const last = groups[groups.length - 1];
    if (last && last.key === key) last.items.push(item);
    else
      groups.push({
        key,
        label:
          key === today ? 'today' : key === yesterday ? 'yesterday' : 'date',
        items: [item],
      });
  }
  return groups;
}

/** '11:40': 24-hour wall clock in the zone. */
export function clock(at: string | number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(at));
}

/** '6:18' for the player; '0:00' for nothing. */
export function playerClock(seconds: number | null | undefined): string {
  const s = Math.max(0, Math.floor(seconds ?? 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/**
 * A recording's play link is signed for 300 s (the recording route). One
 * older than this is re-signed before Play rather than left to fail.
 */
export const RECORDING_LINK_FRESH_MS = 270_000;

/** Whether Play must ask for a new link: none yet, or one near expiry. */
export function needsRecordingLink(
  signedAt: number | null,
  now: number
): boolean {
  return signedAt === null || now - signedAt >= RECORDING_LINK_FRESH_MS;
}

/** The player's speed menu, in order. */
export const RECORDING_SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2] as const;

export type RecordingSpeed = (typeof RECORDING_SPEEDS)[number];

/** A menu value back to a speed; anything else is null. */
export function recordingSpeed(value: unknown): RecordingSpeed | null {
  const n = Number(value);
  return (RECORDING_SPEEDS as readonly number[]).includes(n)
    ? (n as RecordingSpeed)
    : null;
}

/** The back / forward buttons' jump. */
export const RECORDING_SKIP_SECONDS = 10;

/** An arrow key's step on the seek bar. */
export const RECORDING_KEY_STEP_SECONDS = 5;

/** A position in seconds held to [0, total]; unusable numbers read 0. */
export function recordingTime(seconds: number, total: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Number.isFinite(total) && total > 0 ? Math.min(seconds, total) : 0;
}

/** Where back / forward `delta` seconds from `current` lands. */
export function skipTarget(
  current: number,
  delta: number,
  total: number
): number {
  return recordingTime(current + delta, total);
}

/** Where a press at `fraction` (0..1) of the seek bar lands. */
export function seekTargetFromFraction(
  fraction: number,
  total: number
): number {
  return recordingTime(fraction * total, total);
}

/** Where a key on the seek bar lands; null: not a seek key. */
export function seekKeyTarget(
  key: string,
  current: number,
  total: number
): number | null {
  const step = RECORDING_KEY_STEP_SECONDS;
  switch (key) {
    case 'ArrowRight':
    case 'ArrowUp':
      return skipTarget(current, step, total);
    case 'ArrowLeft':
    case 'ArrowDown':
      return skipTarget(current, -step, total);
    case 'Home':
      return 0;
    case 'End':
      return recordingTime(total, total);
    default:
      return null;
  }
}

/**
 * What a seek (the bar, a key, back / forward) does with the audio:
 * - `pending`: only remember the position; the next Play (or the new
 *   source already on its way) starts there. Before the first Play, or
 *   paused on a stale link: nothing needs bytes now, so nothing is signed.
 * - `resign`: playing on a stale link, so the bytes at the new position
 *   would come from an expired link: sign a new one first, then go there.
 * - `direct`: set the position on the element.
 */
export type RecordingSeekStep = 'pending' | 'resign' | 'direct';

export function recordingSeekStep(s: {
  signedAt: number | null;
  now: number;
  playing: boolean;
  /** A new source is loading and takes the position when it can. */
  restoring: boolean;
}): RecordingSeekStep {
  if (s.restoring) return 'pending';
  if (!needsRecordingLink(s.signedAt, s.now)) return 'direct';
  return s.playing ? 'resign' : 'pending';
}

/**
 * What an `error` event on the audio does:
 * - `ignore`: a press is loading the audio; its own failure path reports.
 * - `drop`: paused; forget the link, the next press signs a new one.
 * - `resign`: playing: sign a new link and go on from the last position.
 *   A stale link (a long recording outliving its 300 s link) always gets
 *   one: the new one is fresh, so this happens at most once per window.
 *   A fresh link that fails gets one retry per press.
 * - `fail`: a fresh link failed again after that retry: say so.
 */
export type RecordingErrorStep = 'ignore' | 'drop' | 'resign' | 'fail';

export function recordingErrorStep(s: {
  loading: boolean;
  playing: boolean;
  /** The failing link is past the fresh window (or there is none). */
  stale: boolean;
  /** A re-sign after an error already happened since the last press. */
  retried: boolean;
}): RecordingErrorStep {
  if (s.loading) return 'ignore';
  if (!s.playing) return 'drop';
  return s.stale || !s.retried ? 'resign' : 'fail';
}

/**
 * Sets both rates: a new `src` reloads the element, which resets
 * `playbackRate` to `defaultPlaybackRate`, so a link re-signed mid-listen
 * would otherwise drop the recording back to 1x.
 */
export function applyRecordingSpeed(
  el: Pick<HTMLMediaElement, 'playbackRate' | 'defaultPlaybackRate'>,
  speed: RecordingSpeed
): void {
  el.defaultPlaybackRate = speed;
  el.playbackRate = speed;
}

/** '24 s', '6 min 18 s', '6 min'. */
export function duration(seconds: number | null | undefined): Msg {
  const s = Math.max(0, Math.round(seconds ?? 0));
  const min = Math.floor(s / 60);
  const sec = s % 60;
  if (min === 0) return { key: 'durationSec', values: { sec } };
  if (sec === 0) return { key: 'durationMin', values: { min } };
  return { key: 'durationMinSec', values: { min, sec } };
}

/** 'Sara and Faisal' in the locale's own conjunction. */
export function joinNames(names: string[], locale: string): string {
  return new Intl.ListFormat(locale, {
    style: 'long',
    type: 'conjunction',
  }).format(names);
}

// ---------- Headings ----------

export interface Heading {
  label: Part;
  details: Part[];
}

export type CallTone = 'missed' | 'ok';

export function callTone(call: TimelineCall): CallTone {
  return isMissedCall(call) ? 'missed' : 'ok';
}

/** 'rang Sara and Faisal for 24 s' (whoever is known of it). */
export function rangPart(
  names: string[],
  ringSeconds: number | null,
  locale: string
): Msg | null {
  const who = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
  const seconds = ringSeconds == null ? null : Math.max(0, ringSeconds);
  if (who.length && seconds != null)
    return {
      key: 'rangFor',
      values: { names: joinNames(who, locale), seconds },
    };
  if (who.length)
    return { key: 'rangNames', values: { names: joinNames(who, locale) } };
  if (seconds != null) return { key: 'rangSeconds', values: { seconds } };
  return null;
}

const DISPOSITION_KEYS: Record<string, string> = {
  interested: 'disposition.interested',
  docs_requested: 'disposition.docsRequested',
  call_back: 'disposition.callBack',
  not_eligible: 'disposition.notEligible',
  wrong_number: 'disposition.wrongNumber',
};
const STATUS_KEYS: Record<string, string> = {
  ringing: 'status.ringing',
  in_progress: 'status.inProgress',
  answered: 'status.answered',
  no_answer: 'status.noAnswer',
  busy: 'status.busy',
  voicemail: 'status.voicemail',
  abandoned: 'status.abandoned',
  failed: 'status.failed',
};

export function callHeading(
  call: TimelineCall,
  ctx: { timeZone: string; locale: string; rang?: string[] }
): Heading {
  const at = clock(call.startedAt, ctx.timeZone);
  const name = call.userName?.trim() || null;
  const disposition = call.disposition && DISPOSITION_KEYS[call.disposition];
  if (callTone(call) === 'missed') {
    // A call from before the ring list was kept names its one person.
    const rang = rangPart(
      ctx.rang?.length ? ctx.rang : name ? [name] : [],
      call.ringSeconds,
      ctx.locale
    );
    // Passed on and missed at the end, as the reports count it; what was
    // said before that is still shown.
    const spoke: Part[] = call.answeredAt
      ? [
          duration(call.talkSeconds),
          ...(disposition ? [{ key: disposition }] : []),
        ]
      : [];
    return {
      label: { key: 'missedCall' },
      details: [{ key: 'incoming' }, at, ...(rang ? [rang] : []), ...spoke],
    };
  }
  const answered = call.status === 'answered' || !!call.answeredAt;
  const tail: Part[] = [
    at,
    answered
      ? duration(call.talkSeconds)
      : { key: STATUS_KEYS[call.status] ?? call.status },
    ...(disposition ? [{ key: disposition }] : []),
  ];
  let label: Msg;
  if (call.direction === 'inbound')
    label = answered
      ? name
        ? { key: 'incomingAnsweredBy', values: { name } }
        : { key: 'incomingAnswered' }
      : { key: 'incomingCall' };
  else if (call.direction === 'outbound')
    label = name
      ? { key: 'outgoingBy', values: { name } }
      : { key: 'outgoingCall' };
  else label = { key: 'internalCall' };
  return { label, details: tail };
}

export function entryHeading(
  entry: TimelineEntry,
  ctx: {
    timeZone: string;
    locale: string;
    contactName?: string | null;
    rang?: string[];
  }
): Heading {
  const at = clock(entry.at, ctx.timeZone);
  switch (entry.kind) {
    case 'call':
      return callHeading(entry.call, ctx);
    case 'whatsapp': {
      const m = entry.message;
      const who =
        m.senderType === 'customer'
          ? ctx.contactName?.trim() || null
          : m.senderType === 'bot'
            ? null
            : m.senderName?.trim() || null;
      const from: Msg =
        m.senderType === 'bot'
          ? { key: 'fromBot' }
          : who
            ? { key: 'from', values: { name: who } }
            : m.senderType === 'customer'
              ? { key: 'fromCustomer' }
              : { key: 'fromTeam' };
      return { label: { key: 'whatsapp' }, details: [at, from] };
    }
    case 'note':
      return {
        label: { key: 'note' },
        details: [
          at,
          ...(entry.note.authorName ? [entry.note.authorName] : []),
        ],
      };
    case 'internal':
      return {
        label: `#${entry.post.channelName}`,
        details: [
          at,
          ...(entry.post.authorName ? [entry.post.authorName] : []),
          { key: 'internal' },
        ],
      };
  }
}

// ---------- Missed-call tasks ----------

export interface TimelineTask {
  id: string;
  kind: string;
  title: string;
  status: string;
  due_at: string | null;
  assigned_to: string | null;
  source_ref: string | null;
  meta: Record<string, unknown> | null;
}

/**
 * The task the PBX opened for this missed call (source_ref call:<id>),
 * or the open one a repeat call from the same caller folded into
 * (meta.call_ids).
 */
export function missedTaskFor<T extends TimelineTask>(
  callId: string,
  tasks: T[]
): T | null {
  return (
    tasks.find(
      (t) =>
        t.kind === 'missed_call' &&
        (t.meta?.call_id === callId ||
          t.source_ref === `call:${callId}` ||
          foldedCallIds(t.meta).includes(callId))
    ) ?? null
  );
}

/** 'Task for Sara: call back by 12:10'. */
export function taskStrip(
  task: Pick<TimelineTask, 'due_at'>,
  assigneeName: string | null,
  timeZone: string
): Msg {
  const name = assigneeName?.trim() || null;
  const due =
    task.due_at && Number.isFinite(time(task.due_at))
      ? clock(task.due_at, timeZone)
      : null;
  if (name && due) return { key: 'taskFor', values: { name, time: due } };
  if (name) return { key: 'taskForNoDue', values: { name } };
  if (due) return { key: 'taskDue', values: { time: due } };
  return { key: 'taskNoDue' };
}

/** "Call back Khalid — due 12:10" in Open tasks. */
export function openTaskLine(
  task: Pick<TimelineTask, 'title' | 'due_at'>,
  timeZone: string
): Msg {
  return task.due_at && Number.isFinite(time(task.due_at))
    ? {
        key: 'openTaskDue',
        values: { title: task.title, time: clock(task.due_at, timeZone) },
      }
    : { key: 'openTask', values: { title: task.title } };
}

/** Open missed-call tasks assigned to this person (the sidebar's pill). */
export function openMissedTasks(
  tasks: Pick<TimelineTask, 'kind' | 'status' | 'assigned_to'>[],
  userId: string | null
): number {
  if (!userId) return 0;
  return tasks.filter(
    (t) =>
      t.kind === 'missed_call' &&
      t.status === 'open' &&
      t.assigned_to === userId
  ).length;
}

// ---------- Right column ----------

export interface MonthTotals {
  total: number;
  answered: number;
  missed: number;
  talkSeconds: number;
}

/** '5 calls · 3 answered · 2 missed' and 'Talk time 17 min'. */
export function monthSummaryParts(s: MonthTotals): { counts: Msg; talk: Msg } {
  return {
    counts: {
      key: 'monthCounts',
      values: { total: s.total, answered: s.answered, missed: s.missed },
    },
    talk: {
      key: 'talkTime',
      values: { minutes: Math.round(Math.max(0, s.talkSeconds) / 60) },
    },
  };
}

export type TeamRole = 'ownerRm' | 'assignee' | 'recent';

/** Owner RM, then the chat's assignee, then the recent callers/senders. */
export function teamOnCustomer(input: {
  ownerId: string | null;
  assigneeId: string | null;
  recent: (string | null)[];
  max?: number;
}): { userId: string; role: TeamRole }[] {
  const out: { userId: string; role: TeamRole }[] = [];
  const add = (userId: string | null, role: TeamRole) => {
    if (userId && !out.some((p) => p.userId === userId))
      out.push({ userId, role });
  };
  add(input.ownerId, 'ownerRm');
  add(input.assigneeId, 'assignee');
  for (const id of input.recent) add(id, 'recent');
  return out.slice(0, input.max ?? 6);
}

/** People who called or wrote to the customer, newest first. */
export function recentPeople(entries: TimelineEntry[]): string[] {
  const ids: string[] = [];
  for (const e of entries) {
    const id =
      e.kind === 'call'
        ? e.call.userId
        : e.kind === 'whatsapp' && e.message.senderType === 'agent'
          ? e.message.senderId
          : null;
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** '+971 XXXXXXX12', as chat_mask_phone (087) masks a shared card. */
export function maskPhone(phone: string | null | undefined): string {
  const d = (phone ?? '').replace(/\D/g, '');
  if (!d) return '';
  if (d.length < 7) return 'X'.repeat(Math.max(d.length - 2, 0)) + d.slice(-2);
  const two = [
    '20',
    '27',
    '30',
    '31',
    '32',
    '33',
    '34',
    '36',
    '39',
    '40',
    '41',
    '43',
    '44',
    '45',
    '46',
    '47',
    '48',
    '49',
    '51',
    '52',
    '53',
    '54',
    '55',
    '56',
    '57',
    '58',
    '60',
    '61',
    '62',
    '63',
    '64',
    '65',
    '66',
    '81',
    '82',
    '84',
    '86',
    '90',
    '91',
    '92',
    '93',
    '94',
    '95',
    '98',
  ];
  const cc = ['1', '7'].includes(d[0])
    ? d[0]
    : two.includes(d.slice(0, 2))
      ? d.slice(0, 2)
      : d.slice(0, 3);
  return `+${cc} ${'X'.repeat(d.length - cc.length - 2)}${d.slice(-2)}`;
}

// ---------- Calls page and sidebar ----------

export const MISSED_WINDOW_DAYS = 7;

/** ISO start of the missed-calls window. */
export function missedWindowStart(now: number, days = MISSED_WINDOW_DAYS) {
  return new Date(now - days * 86_400_000).toISOString();
}

export function splitCallLog<T extends { startedAt: string }>(
  calls: T[],
  now: number,
  timeZone: string
): { today: T[]; older: T[] } {
  const today = dayKey(now, timeZone);
  const out = { today: [] as T[], older: [] as T[] };
  for (const c of calls)
    (dayKey(c.startedAt, timeZone) === today ? out.today : out.older).push(c);
  return out;
}

/** The start of today in the zone, as an instant (for ?from=). */
export function startOfDay(now: number, timeZone: string): string {
  const key = dayKey(now, timeZone);
  // Walk back from now to the first instant whose day is still today.
  let lo = now - 26 * 3_600_000;
  let hi = now;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (dayKey(mid, timeZone) === key) hi = mid;
    else lo = mid;
  }
  return new Date(hi).toISOString();
}

export interface MyPhone {
  extension: string | null;
  softphoneEnabled?: boolean;
  softphoneAvailable?: boolean;
}

export type CallsLineKind =
  'softphone' | 'softphoneConnecting' | 'softphoneError' | 'desk';

/**
 * Staff only, and only with an extension of their own or a PBX in the
 * workspace. The status line needs an extension, and says "ready" only
 * once the browser softphone has actually registered (`softphone` is
 * the provider's live status); a softphone that never started is the
 * desk phone.
 */
export function callsSidebar(input: {
  isBankGuest: boolean;
  me: MyPhone | null;
  workspaceHasPbx: boolean;
  softphone: SoftphoneState['status'];
}): {
  visible: boolean;
  line: { kind: CallsLineKind; extension: string } | null;
} {
  const ext = input.me?.extension ?? null;
  if (input.isBankGuest || (!ext && !input.workspaceHasPbx))
    return { visible: false, line: null };
  if (!ext) return { visible: true, line: null };
  const soft = !!(input.me?.softphoneEnabled && input.me?.softphoneAvailable);
  const kind: CallsLineKind = !soft
    ? 'desk'
    : input.softphone === 'ready'
      ? 'softphone'
      : input.softphone === 'error'
        ? 'softphoneError'
        : input.softphone === 'off'
          ? 'desk'
          : 'softphoneConnecting';
  return { visible: true, line: { kind, extension: ext } };
}

// ---------- Missed-call WhatsApp draft ----------

export type MissedDraft =
  { kind: 'off' } | { kind: 'offer' } | { kind: 'blocked'; reason: Msg };

/**
 * A missed call's "Draft WhatsApp" (module 015): only while the
 * workspace turned the draft on (pbx_settings.missed_call_whatsapp_draft,
 * off by default), and never for a customer marked do-not-contact or
 * opted out (086's register), where the strip says why instead. The
 * draft opens in the chat's composer for a person to send; nothing
 * sends it by itself. The PBX processor's task hint follows the same.
 */
export function missedDraftOffer(
  draftOn: boolean,
  contact: Pick<
    ConsentFields,
    'do_not_contact_at' | 'do_not_contact_reason' | 'opted_out_at'
  >
): MissedDraft {
  if (!draftOn) return { kind: 'off' };
  if (contact.do_not_contact_at) {
    const reason = contact.do_not_contact_reason?.trim();
    return {
      kind: 'blocked',
      reason: reason
        ? { key: 'draftDoNotContactWhy', values: { reason } }
        : { key: 'draftDoNotContact' },
    };
  }
  if (contact.opted_out_at)
    return { kind: 'blocked', reason: { key: 'draftOptedOut' } };
  return { kind: 'offer' };
}

/** "Hi Khalid, sorry we missed your call …" (the name when known). */
export function missedDraftText(name: string | null | undefined): Msg {
  const n = name?.trim();
  return n
    ? { key: 'missedDraftNamed', values: { name: n } }
    : { key: 'missedDraft' };
}

/** The inbox composer's one-shot prefill ("Draft WhatsApp"); never sent. */
export const COMPOSER_PREFILL_PREFIX = 'wacrm:composer-prefill:';
/**
 * Dispatched on window (detail: the conversation id) once a prefill is
 * left, so a composer already open on that chat takes it too.
 */
export const COMPOSER_PREFILL_EVENT = 'wacrm:composer-prefill';

/** A prefill joins the box: typed words are never replaced. */
export function withPrefill(current: string, prefill: string): string {
  if (!current.trim()) return prefill;
  if (current.includes(prefill)) return current;
  return `${current.trimEnd()}\n\n${prefill}`;
}

/**
 * The composer's text and where it came from. `origin` marks text that
 * began as the missed-call draft: its send carries the origin, and the
 * server re-checks the consent register for it. Edits keep the mark (an
 * edited draft is still the draft); sending or emptying the box drops it.
 */
export interface ComposerBox {
  text: string;
  origin: SendOrigin | null;
}

export const EMPTY_COMPOSER_BOX: ComposerBox = { text: '', origin: null };

/** Any edit of the box: the mark lasts while the box holds text. */
export function editBox(box: ComposerBox, text: string): ComposerBox {
  return { text, origin: text.trim() ? box.origin : null };
}

/** A prefill joins the box (withPrefill) and marks it. */
export function placeDraft(
  box: ComposerBox,
  prefill: string,
  origin: SendOrigin
): ComposerBox {
  return { text: withPrefill(box.text, prefill), origin };
}

/**
 * An AI draft lands only over the text it was asked about (anything
 * typed since wins). Written from typed text it is an edit of that text,
 * so a missed-call draft keeps its mark (and Undo, an edit too, keeps
 * it); written into an empty box it starts unmarked.
 */
export function aiDraftBox(
  box: ComposerBox,
  requested: string,
  draft: string
): ComposerBox {
  if (box.text !== requested) return box;
  return requested.trim() ? editBox(box, draft) : { text: draft, origin: null };
}

/**
 * A failed send's words come back with the origin they were sent with,
 * into an empty box only: anything typed since wins.
 */
export function restoreBox(
  box: ComposerBox,
  text: string,
  origin: SendOrigin | null
): ComposerBox {
  return box.text.trim() ? box : { text, origin };
}

export function takeComposerPrefill(
  storage: Pick<Storage, 'getItem' | 'removeItem'> | null,
  conversationId: string
): string | null {
  if (!storage) return null;
  try {
    const key = COMPOSER_PREFILL_PREFIX + conversationId;
    const text = storage.getItem(key);
    if (text !== null) storage.removeItem(key);
    return text || null;
  } catch {
    return null;
  }
}

/**
 * Leave the one-shot prefill for that chat's composer. False when the
 * tab has no storage (private mode, blocked site data): the caller
 * still navigates, and the composer simply opens empty.
 */
export function putComposerPrefill(
  storage: Pick<Storage, 'setItem'> | null,
  conversationId: string,
  text: string
): boolean {
  if (!storage || !text) return false;
  try {
    storage.setItem(COMPOSER_PREFILL_PREFIX + conversationId, text);
    return true;
  } catch {
    return false;
  }
}

/** The tab's sessionStorage, or null (no window, or storage refused). */
export function sessionStore(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

// ---------- Customer page ----------

/** The customer page when the contact is known, else their chat. */
export function customerHref(input: {
  contactId: string | null | undefined;
  conversationId: string | null | undefined;
}): string {
  if (input.contactId) return `/contacts/${input.contactId}`;
  if (input.conversationId) return `/inbox?c=${input.conversationId}`;
  return '/contacts';
}

/** 'KA' for the header tile: the first letters of the first two words. */
export function initials(text: string | null | undefined): string {
  const words = (text ?? '').trim().split(/\s+/).filter(Boolean);
  return words
    .slice(0, 2)
    .map((w) => Array.from(w)[0]?.toUpperCase() ?? '')
    .join('');
}

/** The timeline's paged sources; the internal shares come in one read. */
export const TIMELINE_SOURCES = [
  'calls',
  'messages',
  'notes',
  'internal',
] as const;
export type TimelineSource = (typeof TIMELINE_SOURCES)[number];

const SOURCE_KIND: Record<TimelineSource, EntryKind> = {
  calls: 'call',
  messages: 'whatsapp',
  notes: 'note',
  internal: 'internal',
};

/** How far each source is read: its oldest row, and whether more exist. */
export type TimelinePaging = Partial<
  Record<TimelineSource, { oldest: string | null; more: boolean }>
>;

const feeds = (source: TimelineSource, filter: TimelineFilter) => {
  const kinds = FILTER_KINDS[filter];
  return !kinds || kinds.includes(SOURCE_KIND[source]);
};

/**
 * The instant down to which the filter's sources are all read. Each
 * source pages on its own, so below the newest of the cut-offs of the
 * sources with more rows, one of them may still be missing entries:
 * showing those would put a later page's rows out of order. Null when
 * every source is read to its end.
 */
export function timelineHorizon(
  paging: TimelinePaging,
  filter: TimelineFilter
): number | null {
  let horizon: number | null = null;
  for (const source of TIMELINE_SOURCES) {
    const p = paging[source];
    if (!p?.more || !p.oldest || !feeds(source, filter)) continue;
    const at = time(p.oldest);
    if (Number.isFinite(at) && (horizon === null || at > horizon)) horizon = at;
  }
  return horizon;
}

/** The sources to read further: the ones holding the horizon. */
export function sourcesToPage(
  paging: TimelinePaging,
  filter: TimelineFilter
): TimelineSource[] {
  const horizon = timelineHorizon(paging, filter);
  if (horizon === null) return [];
  return TIMELINE_SOURCES.filter((source) => {
    const p = paging[source];
    return (
      !!p?.more &&
      !!p.oldest &&
      feeds(source, filter) &&
      time(p.oldest) === horizon
    );
  });
}

/** Entries every source is read far enough to place (see the horizon). */
export function withinHorizon(
  entries: TimelineEntry[],
  horizon: number | null
): TimelineEntry[] {
  return horizon === null
    ? entries
    : entries.filter((e) => time(e.at) >= horizon);
}
