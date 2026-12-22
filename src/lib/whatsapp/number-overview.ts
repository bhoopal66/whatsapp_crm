// ============================================================
// Settings → WhatsApp → Numbers: what the page says about each number.
//
// Pure. The screen reads the rows, asks each gateway how its number is
// doing and reads today's figures; what it then tells an admin (is it
// working, since when, what to do about it, which number takes over) is
// decided here, once, so the list, a number's own page and the sending
// rules cannot say different things.
// ============================================================

import { NUMBER_NEAR_SHARE } from '@/lib/team-activity/risk';
import type { TeamActivityReport } from '@/lib/team-activity/report';

import { isLinkedDeviceNumber } from './channel-management';
import { isLinkedStatus } from './openwa-connect';
import { isNumberDown, standInFor } from './stand-in';

/** One row of `GET /api/whatsapp/channels`. */
export interface NumberRow {
  id: string;
  provider: 'whapi' | 'meta' | 'openwa';
  label: string | null;
  phone_number_id: string;
  waba_id: string | null;
  /** The admins' own words on it, such as which phone it is on (465). */
  note: string | null;
  is_primary: boolean;
  is_personal?: boolean;
  user_id?: string | null;
  /** Kept current by the five-minute check, for a phone number only. */
  status: string;
  registered_at: string | null;
  connected_at?: string | null;
  updated_at?: string | null;
  /** When `status` last changed (464). */
  status_changed_at?: string | null;
  /** Why the last try to have its messages delivered here failed. */
  last_registration_error?: string | null;
  /** Whether customers' files are copied to our own storage. */
  mirror_inbound_media?: boolean | null;
  /** People ticked by hand. */
  member_ids: string[];
  /** Teams allocated to the number. */
  team_ids: string[];
  /** People who have the number through one of those teams. */
  team_member_ids: string[];
  /** Limited by an admin (314). */
  access_restricted?: boolean;
  /** Null when it could not be counted. */
  conversation_count: number | null;
}

// ---- What a gateway answers ----------------------------------------

/** An address a number's messages are delivered to. */
export interface DeliveryAddress {
  url: string;
  /** False for another app's, which receives every message as well. */
  ours: boolean;
}

/** What one number's gateway answered just now. */
export interface NumberCheck {
  /** Null: no answer that says either way, so the stored status stands. */
  linked: boolean | null;
  /** Starting up: the gateway goes through this after each restart. */
  reconnecting?: boolean;
  /** Whapi: its channel shows no QR code now, so a scan cannot bring it back. */
  noScan?: boolean;
  /** Whapi's own word for the state, with the reason it gave: `ERROR (bad proxy)`. */
  word?: string;
  /** Why the gateway refuses the number. `banned`: WhatsApp has blocked it, says Whapi. */
  problem?: 'token' | 'billing' | 'banned';
  /** The phone, which the row of an official number does not hold. */
  phone?: string | null;
  /** The name the gateway shows for the number. */
  profileName?: string | null;
  /** What the gateway said, in its own words. */
  message?: string | null;
  /** Whapi: the addresses its messages go to; empty when not read. */
  deliveredTo?: DeliveryAddress[];
  /** Meta: this CRM is subscribed to the number's messages. */
  subscribed?: boolean;
  /** Meta: GREEN, YELLOW or RED. */
  quality?: string | null;
}

/** No answer at all: the request failed on the way. */
export const NO_ANSWER: NumberCheck = { linked: null };

type Answer = Record<string, unknown> | null | undefined;

const text = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() ? v.trim() : null;

function problemOf(v: unknown): NumberCheck['problem'] {
  return v === 'token' || v === 'billing' || v === 'banned' ? v : undefined;
}

/**
 * OpenWA and Whapi words that say a number is not linked. Every other
 * word but the linked one is a session on its way up, which proves
 * nothing: the five-minute check (`nextHealth`) reads both lists so.
 */
const OPENWA_NOT_LINKED = ['qr_ready', 'failed', 'action_required'];
const WHAPI_NOT_LINKED = ['QR', 'ERROR'];
/** The states in which Whapi shows a QR code; in any other its own support has to get the channel running. */
const WHAPI_SHOWS_QR = ['QR', 'NOT_INIT'];

function readOpenWA(body: Answer): NumberCheck {
  const word = text(body?.status);
  const phone = text(body?.phone);
  if (!word) return { linked: null, message: text(body?.error) };
  if (isLinkedStatus(word)) return { linked: true, phone };
  if (OPENWA_NOT_LINKED.includes(word)) return { linked: false, phone };
  return { linked: null, reconnecting: true, phone };
}

function readWhapi(body: Answer): NumberCheck {
  const message = text(body?.message);
  const problem =
    body?.needs_reset === true ? 'token' : problemOf(body?.problem);
  if (problem) return { linked: false, problem, message };
  const channel = (body?.channel ?? null) as Answer;
  const said: NumberCheck = {
    linked: null,
    message,
    phone: text(channel?.phone),
    profileName: text(channel?.display_name),
    deliveredTo: ((body?.webhook as Answer)?.hooks ?? []) as DeliveryAddress[],
  };
  if (body?.connected === true) return { ...said, linked: true };
  const word = text(channel?.status);
  // For a channel it cannot run, Whapi often gives no state in time either.
  if (!word) return { ...said, noScan: body?.reason === 'whapi_api_error' };
  const reason = text(channel?.reason);
  said.word = reason ? `${word} (${reason})` : word;
  said.noScan = !WHAPI_SHOWS_QR.includes(word);
  return WHAPI_NOT_LINKED.includes(word)
    ? { ...said, linked: false }
    : { ...said, reconnecting: true };
}

function readMeta(body: Answer): NumberCheck {
  const problem = problemOf(body?.problem);
  if (problem) return { linked: false, problem };
  if (body?.connected !== true || body.problem) return NO_ANSWER;
  return {
    linked: true,
    phone: text(body.display_phone_number),
    profileName: text(body.verified_name),
    subscribed: body.subscribed === true,
    quality: text(body.quality_rating),
  };
}

/** The answer of the provider's own status route (`checkUrl`), read. */
export function readCheck(
  provider: NumberRow['provider'],
  body: Answer
): NumberCheck {
  switch (provider) {
    case 'openwa':
      return readOpenWA(body);
    case 'whapi':
      return readWhapi(body);
    case 'meta':
      return readMeta(body);
    default: {
      const unknown: never = provider;
      return unknown;
    }
  }
}

/** The route that asks a number's gateway how it is doing. */
export function checkUrl(row: Pick<NumberRow, 'id' | 'provider'>): string {
  switch (row.provider) {
    case 'openwa':
      return `/api/whatsapp/config/openwa/${encodeURIComponent(row.id)}/status`;
    case 'whapi':
      return `/api/whatsapp/config?config_id=${encodeURIComponent(row.id)}`;
    case 'meta':
      return '/api/whatsapp/config/meta';
    default: {
      const unknown: never = row.provider;
      return unknown;
    }
  }
}

// ---- Is it working -------------------------------------------------

export type NumberState =
  | 'working'
  /** Linked as far as we know, and its gateway is starting up. */
  | 'reconnecting'
  /** It was linked once and is not now. */
  | 'not_linked'
  /** Whapi does not get its channel started, and has no QR code to scan. */
  | 'stuck'
  /** WhatsApp itself has blocked it, as Whapi reports. */
  | 'banned'
  /** A phone that never linked: the scan was not finished. */
  | 'never_linked'
  /** Its saved token does not work: it has to be entered again. */
  | 'token_lost'
  /** Whapi: the subscription of its channel has ended. */
  | 'unpaid'
  /** It sends, and no message of a customer arrives. */
  | 'not_receiving'
  /** Not answered yet, and nothing stored to go by. */
  | 'checking'
  /** Asked, and no answer. */
  | 'unknown';

/** The states in which a number does not do its work. */
const STOPPED = [
  'not_linked',
  'stuck',
  'banned',
  'never_linked',
  'token_lost',
  'unpaid',
  'not_receiving',
] as const satisfies readonly NumberState[];
type StoppedState = (typeof STOPPED)[number];

export function isStopped(state: NumberState): state is StoppedState {
  return (STOPPED as readonly NumberState[]).includes(state);
}

/**
 * Linked, going by the gateway's answer, else by the stored status. Null
 * when neither says: nothing keeps an official number's status current,
 * so its stored word is not used.
 */
function linked(
  row: Pick<NumberRow, 'provider' | 'status'>,
  check: NumberCheck | undefined
): boolean | null {
  if (check?.linked != null) return check.linked;
  return isLinkedDeviceNumber(row.provider) ? row.status === 'connected' : null;
}

/** Do its customers' messages arrive here? Only asked of a linked number. */
export function receives(
  row: Pick<NumberRow, 'provider' | 'registered_at'>,
  check: NumberCheck | undefined
): boolean {
  switch (row.provider) {
    case 'whapi': {
      const to = check?.deliveredTo ?? [];
      // An empty list may be one that could not be read, so only a list
      // without our address says something.
      return !!row.registered_at && (to.length === 0 || to.some((a) => a.ours));
    }
    case 'meta':
      return check?.subscribed !== false;
    case 'openwa':
      // Set up together with the session, by the CRM itself.
      return true;
    default: {
      const unknown: never = row.provider;
      return unknown;
    }
  }
}

/** `check` is undefined while the gateway has not answered yet. */
export function numberState(
  row: NumberRow,
  check: NumberCheck | undefined
): NumberState {
  if (check?.problem === 'token') return 'token_lost';
  if (check?.problem === 'billing') return 'unpaid';
  if (check?.problem === 'banned') return 'banned';
  const isLinked = linked(row, check);
  if (isLinked === null) return check ? 'unknown' : 'checking';
  if (!isLinked) {
    if (isLinkedDeviceNumber(row.provider) && !row.connected_at)
      return 'never_linked';
    return check?.noScan ? 'stuck' : 'not_linked';
  }
  if (check?.reconnecting) return 'reconnecting';
  return receives(row, check) ? 'working' : 'not_receiving';
}

/**
 * Since when a phone number is linked, or not. Null when that is not known:
 * the official number, and a gateway that just answered something else than
 * the stored status (the five-minute check has not caught up).
 */
export function statusSince(
  row: NumberRow,
  check: NumberCheck | undefined
): string | null {
  if (!isLinkedDeviceNumber(row.provider)) return null;
  const down = isNumberDown(row);
  if (check?.linked != null && check.linked === down) return null;
  // Before 464 noted a change, the best time known, as its trigger takes it.
  return (
    row.status_changed_at ??
    (down ? null : row.connected_at) ??
    row.updated_at ??
    null
  );
}

/** What puts a stopped number right. */
export type NumberFix =
  /** Scan its QR code, here. */
  | 'scan'
  /** Link the phone again at Whapi, which has its own page for it. */
  | 'whapi'
  /** Renew the channel at Whapi. */
  | 'renew'
  /** Have Whapi's support restart it. */
  | 'support'
  /** Ask WhatsApp to lift its block, on the phone itself. */
  | 'appeal'
  /** Its connection settings: the token, or how its messages arrive. */
  | 'settings';

export function fixFor(
  row: Pick<NumberRow, 'provider'>,
  state: NumberState
): NumberFix | null {
  if (!isStopped(state)) return null;
  if (row.provider === 'openwa') return 'scan';
  if (row.provider === 'meta') return 'settings';
  if (state === 'unpaid') return 'renew';
  if (state === 'stuck') return 'support';
  if (state === 'banned') return 'appeal';
  return state === 'not_linked' || state === 'never_linked'
    ? 'whapi'
    : 'settings';
}

/**
 * The fix whose steps to show after "Check again", null to leave the ones on
 * screen: no answer says nothing, and after a scan the channel starts up for
 * a while, which is no reason to write to Whapi's support.
 */
export function fixAfterCheck(
  row: NumberRow,
  check: NumberCheck
): NumberFix | null {
  return check.linked === false ? fixFor(row, numberState(row, check)) : null;
}

/**
 * What to send to Whapi's support about a channel that does not start, also
 * one they call blocked while WhatsApp opens on its phone. In English on every
 * screen: they read it, not the admin.
 */
export function supportMessage(
  row: Pick<NumberRow, 'phone_number_id'>,
  check: NumberCheck | undefined,
  since: string | null
): string {
  const time = since
    ? new Date(since).toLocaleString('en-GB', {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: 'UTC',
      })
    : null;
  return [
    `Hello, my channel ${row.phone_number_id} does not start.`,
    check?.word ? `Its status is ${check.word}.` : '',
    check?.problem === 'banned'
      ? 'You report it as banned, but WhatsApp opens as usual on its phone.'
      : '',
    time ? `It has been down since ${time} UTC.` : '',
    'Please restart it and check its proxy.',
    'Do I have to scan the QR code again after that?',
  ]
    .filter(Boolean)
    .join(' ');
}

// ---- "Is it working?" on a number's own page ------------------------

export interface CheckLine {
  about: 'linked' | 'receives' | 'other_app' | 'quality';
  /** `open`: no answer that says either way. */
  result: 'good' | 'warn' | 'bad' | 'open';
}

function qualityResult(rating: string | null | undefined): CheckLine['result'] {
  switch (rating?.toUpperCase()) {
    case 'GREEN':
      return 'good';
    case 'YELLOW':
    case 'RED':
      return 'warn';
    default:
      return 'open';
  }
}

/**
 * One line per thing that goes wrong on its own: a linked number may still
 * not receive, and another app may read along on one that does both. What
 * nobody looked at has no line, so a number is never called fine for it.
 */
export function checkLines(
  row: NumberRow,
  check: NumberCheck | undefined
): CheckLine[] {
  const state = numberState(row, check);
  if (state !== 'working' && state !== 'not_receiving') {
    return [{ about: 'linked', result: isStopped(state) ? 'bad' : 'open' }];
  }
  const lines: CheckLine[] = [{ about: 'linked', result: 'good' }];
  // The CRM sets up an OpenWA session's delivery itself: nothing to check.
  if (row.provider !== 'openwa') {
    lines.push({
      about: 'receives',
      result: state === 'working' ? 'good' : 'bad',
    });
  }
  const to = check?.deliveredTo ?? [];
  if (to.length > 0) {
    lines.push({
      about: 'other_app',
      result: to.some((a) => !a.ours) ? 'warn' : 'good',
    });
  }
  if (row.provider === 'meta') {
    lines.push({ about: 'quality', result: qualityResult(check?.quality) });
  }
  return lines;
}

/** The first other app a number's messages also go to, without the path. */
export function otherAppOf(check: NumberCheck | undefined): string | null {
  const other = check?.deliveredTo?.find((a) => !a.ours);
  return other ? hostOf(other.url) : null;
}

// ---- What goes out on it -------------------------------------------

/** The jobs of `whatsapp_routes`, in the order the screens list them. */
export const JOBS = [
  'inbox',
  'broadcast',
  'automation',
  'flow',
  'api',
  'ai_reply',
] as const;
export type Job = (typeof JOBS)[number];

/** One row of `GET /api/whatsapp/routes`. */
export interface JobRow {
  surface: string;
  /** Null: the default number's. */
  config_id: string | null;
  effective_config_id: string | null;
}

/**
 * The jobs a number does: the ones chosen for it, and for the default
 * number every job without a number of its own. The phones in `shared` do
 * those jobs in turn. The AI answers on every number in `aiNumbers`, else on
 * one.
 */
export function jobsOf(
  numberId: string,
  routes: readonly JobRow[],
  shared: readonly string[] | null = null,
  aiNumbers: readonly string[] | null = null
): Job[] {
  const takesPart = shared?.includes(numberId) ?? false;
  return JOBS.filter((job) => {
    if (job === 'ai_reply' && aiNumbers) return aiNumbers.includes(numberId);
    return routes.some(
      (r) =>
        r.surface === job &&
        (r.effective_config_id === numberId ||
          (takesPart && r.config_id === null && job !== 'ai_reply'))
    );
  });
}

/**
 * The number that does every job without a number of its own. With none
 * marked as the default the server falls back on one (primaryChannel), and
 * such a job names it.
 */
export function usualNumber(
  rows: readonly NumberRow[],
  routes: readonly JobRow[]
): NumberRow | null {
  const fallback = routes.find((r) => r.config_id === null);
  return (
    rows.find((r) => r.is_primary) ??
    rows.find((r) => r.id === fallback?.effective_config_id) ??
    rows[0] ??
    null
  );
}

/**
 * The number new work goes out from while this one is not linked, picked as
 * the server picks it (stand-in.ts). A candidate has to be up by the stored
 * status, which the server goes by, and by its gateway's answer. Nobody
 * takes over the AI's own number (resolveChannelForSurface).
 */
export function takesOver(
  row: NumberRow,
  rows: readonly NumberRow[],
  checks: Readonly<Record<string, NumberCheck | undefined>>,
  job: Job | null = null
): NumberRow | null {
  if (job === 'ai_reply') return null;
  const now = rows.map((r) => ({
    ...r,
    status: linked(r, checks[r.id]) === false ? 'disconnected' : r.status,
  }));
  const found = standInFor(row, now);
  return found ? (rows.find((r) => r.id === found.id) ?? null) : null;
}

// ---- Today ----------------------------------------------------------

export interface NumberToday {
  received: number;
  sent: number;
  failed: number;
  /** Chats started from it today, by everybody. */
  newChats: number;
  /** How many it may start; null for the official number. */
  limit: number | null;
  /** A new number, on the lower limit of its first days. */
  warmingUp: boolean;
}

/** Null: no figures, because the report did not load or does not list it. */
export function todayOf(
  report: TeamActivityReport | null,
  numberId: string
): NumberToday | null {
  const n = report?.numbers.find((x) => x.channelId === numberId);
  if (!n) return null;
  return {
    received: n.received,
    sent: n.messagesSent,
    failed: n.failed,
    newChats: n.numberTodayStarted,
    limit: n.effectiveDailyLimit,
    warmingUp: n.warmingUp,
  };
}

export type LimitLevel = 'fine' | 'near' | 'reached';

/** The same two marks Team activity uses. */
export function limitLevel(
  today: Pick<NumberToday, 'newChats' | 'limit'>
): LimitLevel {
  const { newChats, limit } = today;
  if (limit === null) return 'fine';
  if (newChats >= limit) return 'reached';
  return newChats >= Math.ceil(limit * NUMBER_NEAR_SHARE) ? 'near' : 'fine';
}

export type TodayTotals = Pick<
  NumberToday,
  'received' | 'sent' | 'failed' | 'newChats'
>;

/** The figures of the numbers on screen, added up. */
export function todayTotals(
  report: TeamActivityReport | null,
  numbers: readonly Pick<NumberRow, 'id'>[]
): TodayTotals | null {
  if (!report) return null;
  const total: TodayTotals = { received: 0, sent: 0, failed: 0, newChats: 0 };
  for (const { id } of numbers) {
    const today = todayOf(report, id);
    if (!today) continue;
    total.received += today.received;
    total.sent += today.sent;
    total.failed += today.failed;
    total.newChats += today.newChats;
  }
  return total;
}

/** Whether staff are stopped at the limit, or only told about it. */
export function limitHolds(report: TeamActivityReport | null): boolean {
  return !!report?.limits.blockOverLimit && report.limits.enforceDailyNumber;
}

// ---- What needs an admin --------------------------------------------

export type ProblemKind =
  | StoppedState
  | 'limit_reached'
  | 'limit_near'
  /** Another app receives every message of the number too. */
  | 'other_app'
  /** Meta rates the number's quality low, and may limit it. */
  | 'quality_low';

export interface NumberProblem {
  kind: ProblemKind;
  number: NumberRow;
  /** It does not do its work, against something to keep an eye on. */
  stopped: boolean;
  since: string | null;
  fix: NumberFix | null;
  /** Where new work goes until it is back; null: nowhere. */
  standIn: NumberRow | null;
  /** It shares new work with other phones, which go on without it. */
  shares: boolean;
  today: NumberToday | null;
  /** other_app: where the messages also go, without the path. */
  address: string | null;
}

export interface HubInput {
  /** Company numbers only: a person's own is that person's to put right. */
  numbers: readonly NumberRow[];
  checks: Readonly<Record<string, NumberCheck | undefined>>;
  report: TeamActivityReport | null;
  /** The phones that share new work (`GET /api/whatsapp/routes`). */
  shared: readonly string[] | null;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** The first thing wrong with a number that works, if any. */
function watchKind(
  check: NumberCheck | undefined,
  today: NumberToday | null
): Exclude<ProblemKind, StoppedState> | null {
  if (check?.deliveredTo?.some((a) => !a.ours)) return 'other_app';
  if (check?.quality?.toUpperCase() === 'RED') return 'quality_low';
  const level = today ? limitLevel(today) : 'fine';
  if (level === 'reached') return 'limit_reached';
  return level === 'near' ? 'limit_near' : null;
}

/**
 * Everything an admin should look at, the numbers that stopped first and
 * among those the default one. One entry per number: a number that is not
 * linked is not also close to its limit.
 */
export function problemsOf(input: HubInput): NumberProblem[] {
  const { numbers, checks, report, shared } = input;
  const found: NumberProblem[] = [];
  for (const number of numbers) {
    const check = checks[number.id];
    const state = numberState(number, check);
    const today = todayOf(report, number.id);
    const stopped = isStopped(state);
    const kind = stopped ? state : watchKind(check, today);
    if (!kind) continue;
    found.push({
      kind,
      number,
      stopped,
      since:
        state === 'not_linked' || state === 'stuck' || state === 'banned'
          ? statusSince(number, check)
          : null,
      fix: fixFor(number, state),
      // A number that sends does its own work.
      standIn:
        stopped && state !== 'not_receiving'
          ? takesOver(number, numbers, checks)
          : null,
      shares: shared?.includes(number.id) ?? false,
      today,
      address: kind === 'other_app' ? otherAppOf(check) : null,
    });
  }
  const rank = (p: NumberProblem) =>
    (p.stopped ? 0 : 4) +
    (p.number.is_primary ? 0 : 1) +
    (p.kind === 'limit_near' ? 2 : 0);
  // Equal ones stay in the order of the list (sort is stable).
  return found.sort((a, b) => rank(a) - rank(b));
}

/**
 * Nothing goes out from it, so its own chats wait and new ones need
 * another number. One that was never linked has no chats that could wait.
 */
export function standsStill(problem: NumberProblem): boolean {
  const { stopped, kind } = problem;
  return stopped && kind !== 'not_receiving' && kind !== 'never_linked';
}

export interface NumbersSummary {
  total: number;
  stopped: number;
  /** Its gateway answered: on its way up. */
  starting: number;
  /** No answer yet, or no clear one. */
  open: number;
}

export function summaryOf(
  numbers: readonly NumberRow[],
  checks: Readonly<Record<string, NumberCheck | undefined>>
): NumbersSummary {
  const states = numbers.map((n) => numberState(n, checks[n.id]));
  const working = states.filter((s) => s === 'working').length;
  const stopped = states.filter(isStopped).length;
  const starting = states.filter((s) => s === 'reconnecting').length;
  return {
    total: states.length,
    stopped,
    starting,
    open: states.length - working - stopped - starting,
  };
}

// ---- How the lists read ---------------------------------------------

/** The phone of a number, digits with a plus; null when it is not known. */
export function numberPhone(
  row: Pick<NumberRow, 'provider' | 'waba_id'>,
  check?: NumberCheck
): string | null {
  // An official number's `waba_id` is an account id, not a phone.
  const raw = isLinkedDeviceNumber(row.provider)
    ? row.waba_id || check?.phone
    : check?.phone;
  const digits = (raw ?? '').replace(/\D/g, '');
  return digits ? `+${digits}` : null;
}

/** Company numbers with the default first, and the personal ones apart. */
export function splitNumbers(rows: readonly NumberRow[]): {
  company: NumberRow[];
  personal: NumberRow[];
} {
  const company = rows.filter((r) => !r.is_personal);
  return {
    company: [
      ...company.filter((r) => r.is_primary),
      ...company.filter((r) => !r.is_primary),
    ],
    personal: rows.filter((r) => r.is_personal === true),
  };
}
