import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

import { closeSystemTasks, createSystemTask } from '@/lib/tasks/system';
import { phonesMatch } from '@/lib/contacts/phone-match';

import {
  ANSWERED_STATUSES,
  answeredExtensions,
  insideLeg,
  internalPeerExtension,
  isConference,
  legOf,
  legsOf,
  longestAnsweredRecording,
  mergeCallLegs,
  withLeg,
  type CallLeg,
  type MergedCall,
} from './call-legs';
import { settleCallbackCall } from './callbacks';
import { DEFAULT_TIME_ZONE } from './calls';
import { LATE_AFTER_MS, isAllBye, precedesBye, withBye } from './event-retry';
import { foldedCallIds, missedCallNote, missedCallOwner } from './missed-call';
import { sendCallServiceDetails } from './service-details-store';
import { clock, missedDraftOffer } from './timeline';
import { digitsOnly } from './extensions';
import {
  contactPhoneCandidates,
  normalizeRemoteNumber,
  type RemoteNumber,
} from './phone';
import { withoutStaleMarkers } from './stale-markers';
import type { CallMember } from './yeastar/api';
import {
  isMissedCall,
  parseYeastarEvent,
  remoteParty,
  ringingExtensions,
  type CallDirection,
  type CallEndEvent,
  type CallStateEvent,
  type YeastarEvent,
} from './yeastar/events';

/**
 * The phone system's event processor: one Yeastar event (webhook or
 * WebSocket gateway) into the call, screen-pop, presence and task rows.
 * `db` is the service role, so every read and write names its account.
 *
 * Idempotency is the pbx_events_raw insert: a payload already stored
 * (same connection, same stable-JSON hash) is a duplicate and nothing
 * runs. Below it, writes are keyed on the PBX's call id and the task on
 * `call:<calls.id>`, so a re-sent event under another hash still lands
 * once. Never throws for a bad event: the error is stamped on its raw
 * row, which is where an admin looks.
 *
 * Tenancy: an inbound call belongs to the workspace its dialled number
 * (DID) routes to, else (no route: "unrouted", logged and kept on the
 * row) to the connection's own; any other call to its extension's
 * workspace, else the connection's. A call keeps the workspace of its
 * first event (calls.account_id cannot change). Customers are matched
 * only among that workspace's contacts.
 */

type Row = Record<string, unknown>;
type CallStatus =
  | 'ringing'
  | 'in_progress'
  | 'answered'
  | 'no_answer'
  | 'busy'
  | 'voicemail'
  | 'abandoned'
  | 'failed';

const LIVE: CallStatus[] = ['ringing', 'in_progress'];
const TASK_HOLDERS = ['owner', 'admin', 'team_leader', 'agent'];
/**
 * Tries at folding a repeat missed call into the open task before it
 * opens its own; also at a call end's compare-and-set on the calls row.
 */
const FOLD_ATTEMPTS = 3;
const CALL_COLUMNS =
  'id, account_id, direction, status, extension, user_id, peer_user_id, contact_id, conversation_id, remote_number, did_number, started_at, answered_at, recording_state, recording_file, meta, updated_at';

export interface IngestInput {
  db: SupabaseClient;
  connectionId: string;
  /** One event frame: an object, or the JSON text of one. */
  payload: unknown;
  receivedAt?: Date | string;
  /**
   * The path that carried the frame, stamped as the connection's
   * `last_event_via` (migration 104) for Settings → Phone system. The
   * retry sweep passes none: re-running an old frame says nothing about
   * which path is live now.
   */
  via?: PbxEventPath;
  /**
   * A past call imported from the CDR (scripts/pbx-import-cdr.ts), not a
   * live event: only a call end is applied, and it writes the calls row
   * as a live end would but opens or folds no task, rings no bell,
   * settles no call-back and leaves the screen pop and the connection's
   * event clock alone. An answered one that ended under an hour ago
   * still closes the customer's missed-call tasks. See `onCallEnd`.
   */
  historical?: boolean;
  /**
   * Leaves the connection's clock and status alone: a call found in the
   * CDR (reconcile-calls.ts) did not come over the event link, and
   * stamping it would hide the silence alert during the very outage.
   */
  keepClock?: boolean;
}

/** How events reach the app: Yeastar's push, or the WebSocket gateway. */
export type PbxEventPath = 'webhook' | 'gateway';

export interface IngestResult {
  duplicate: boolean;
  kind?: YeastarEvent['kind'];
  error?: string;
}

const isRecord = (v: unknown): v is Row =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (isRecord(v)) {
    return `{${Object.keys(v)
      .filter((k) => v[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(v[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

function tryJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/** The frame as stored: parsed when it is JSON text. */
function frameOf(payload: unknown): unknown {
  if (typeof payload !== 'string') return payload;
  const parsed = tryJson(payload);
  return parsed.ok ? parsed.value : payload;
}

/**
 * The dedupe key: sha256 over the connection and the frame's stable
 * JSON, a string `msg` read as JSON, so key order and the docs' two
 * `msg` forms hash alike.
 */
export function pbxEventHash(connectionId: string, payload: unknown): string {
  let frame = frameOf(payload);
  if (isRecord(frame) && typeof frame.msg === 'string') {
    const msg = tryJson(frame.msg);
    if (msg.ok) frame = { ...frame, msg: msg.value };
  }
  return crypto
    .createHash('sha256')
    .update(`${connectionId}\n${stableJson(frame)}`)
    .digest('hex');
}

const message = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

function fail(op: string, error: { message: string }): never {
  throw new Error(`${op} failed: ${error.message}`);
}

const unique = <T>(xs: (T | null | undefined)[]): T[] => [
  ...new Set(xs.filter((x): x is T => x !== null && x !== undefined)),
];

/** What storing one frame came to; `event` is there to process. */
export type StoreResult =
  | { stored: true; event: StoredEventInput }
  | { stored: false; duplicate: true }
  /**
   * Not stored. `refused`: the database will never take this frame (its
   * content, or its connection is gone), so a resend cannot help.
   */
  | { stored: false; duplicate: false; refused: boolean; error: string };

/** SQLSTATE classes 22 (data) and 23 (constraint): the frame itself. */
const REFUSED_SQLSTATE = /^2[23]/;

/**
 * The raw row of one frame: the dedupe, and what a retry reads back.
 * Never throws.
 */
export async function storePbxEvent(input: IngestInput): Promise<StoreResult> {
  const { db, connectionId } = input;
  const receivedAt = new Date(input.receivedAt ?? Date.now()).toISOString();
  const frame = frameOf(input.payload);
  const rawType = isRecord(frame) ? Number(frame.type) : NaN;
  let failed: { message: string; code?: string } | null = null;
  let rawId: unknown;
  try {
    const { data, error } = await db
      .from('pbx_events_raw')
      .upsert(
        {
          connection_id: connectionId,
          event_type:
            Number.isInteger(rawType) && rawType >= 0 && rawType < 2 ** 31
              ? rawType
              : null,
          payload: frame ?? null,
          hash: pbxEventHash(connectionId, input.payload),
          received_at: receivedAt,
        },
        { onConflict: 'hash', ignoreDuplicates: true }
      )
      .select('id');
    failed = error;
    rawId = (data as { id: unknown }[] | null)?.[0]?.id;
  } catch (err) {
    failed = { message: message(err) };
  }
  if (failed) {
    console.error(`[pbx] ${connectionId}: event not stored: ${failed.message}`);
    return {
      stored: false,
      duplicate: false,
      refused: REFUSED_SQLSTATE.test(failed.code ?? ''),
      error: `event not stored: ${failed.message}`,
    };
  }
  if (rawId === undefined) return { stored: false, duplicate: true };
  return {
    stored: true,
    event: {
      db,
      connectionId,
      rawId,
      frame,
      receivedAt,
      via: input.via,
      historical: input.historical,
      keepClock: input.keepClock,
    },
  };
}

/** Frames of one POST written at the same time, in the order sent. */
export const STORE_CONCURRENCY = 10;

async function inBatches<T, R>(
  items: T[],
  run: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += STORE_CONCURRENCY) {
    const batch = items.slice(i, i + STORE_CONCURRENCY);
    out.push(...(await Promise.all(batch.map((item, j) => run(item, i + j)))));
  }
  return out;
}

/** The wait before the second try at frames the first one lost. */
export const STORE_RETRY_MS = 150;

/**
 * Stores every frame of one webhook POST, before it is answered. A frame
 * that failed is tried once more; `lost` counts those still not stored
 * that a resend could save, and the caller then answers 503. `events`
 * (in the order sent) must be processed either way: the resend of a
 * frame stored here is a duplicate, and runs nothing.
 *
 * The second try of an insert whose answer was lost finds its own row:
 * a duplicate here, which the retry sweep processes.
 */
export async function storePbxEvents(
  inputs: IngestInput[],
  sleep: (ms: number) => Promise<void> = (ms) =>
    new Promise((r) => setTimeout(r, ms))
): Promise<{ events: StoredEventInput[]; lost: number }> {
  const again = (r: StoreResult) =>
    !r.stored && !r.duplicate && r.refused === false;
  let results = await inBatches(inputs, storePbxEvent);
  if (results.some(again)) {
    await sleep(STORE_RETRY_MS);
    results = await inBatches(results, async (r, i) =>
      again(r) ? storePbxEvent(inputs[i]) : r
    );
  }
  return {
    events: results.flatMap((r) => (r.stored ? [r.event] : [])),
    lost: results.filter(again).length,
  };
}

export async function ingestPbxEvent(
  input: IngestInput
): Promise<IngestResult> {
  const r = await storePbxEvent(input);
  if (r.stored) return processStoredPbxEvent(r.event);
  return r.duplicate
    ? { duplicate: true }
    : { duplicate: false, error: r.error };
}

export interface StoredEventInput {
  db: SupabaseClient;
  connectionId: string;
  /** pbx_events_raw.id of the stored frame. */
  rawId: unknown;
  /** The frame as stored (pbx_events_raw.payload). */
  frame: unknown;
  receivedAt: string;
  via?: PbxEventPath;
  historical?: boolean;
  /** IngestInput.keepClock. */
  keepClock?: boolean;
  /**
   * A retry too late to act on (event-retry.ts): a call end writes the
   * calls row and clears its screen pop, an all-hung-up frame clears the
   * pop, and nothing else runs: no call-back, task or bell, nor the
   * connection's clock. Unlike `historical`, a failure keeps the row.
   */
  late?: boolean;
}

/**
 * Runs a frame already stored in pbx_events_raw and stamps the outcome
 * on its row. `ingestPbxEvent` calls it after the insert; the retry
 * sweep (housekeeping.ts) calls it for a row that failed or was
 * interrupted, because a second ingest of the same frame would be
 * skipped as a duplicate.
 */
export async function processStoredPbxEvent(
  input: StoredEventInput
): Promise<IngestResult> {
  const { db, connectionId, rawId, frame, receivedAt, via } = input;
  const historical = input.historical === true;
  const late = input.late === true;
  let kind: YeastarEvent['kind'] | undefined;
  let failure: string | null = null;
  let conn: { account_id: string; status: string } | null = null;
  try {
    const read = await db
      .from('pbx_connections')
      .select('account_id, status')
      .eq('id', connectionId)
      .maybeSingle();
    if (read.error) fail('pbx_connections read', read.error);
    conn = read.data as { account_id: string; status: string } | null;
    if (!conn) throw new Error('connection not found');
    const parsed =
      typeof frame === 'string' || isRecord(frame)
        ? parseYeastarEvent(frame as string | object)
        : ({ ok: false, error: 'frame is not a JSON object' } as const);
    if (!parsed.ok) failure = parsed.error;
    else {
      kind = parsed.event.kind;
      const ctx: Ctx = {
        db,
        connectionId,
        connectionAccountId: conn.account_id,
        receivedAt,
        historical,
        late,
      };
      await dispatch(ctx, parsed.event);
    }
  } catch (err) {
    failure = message(err);
  }

  // A failed historical frame must never reach the retry sweep, which
  // runs it without the flag, as a live end: a task and a bell for a call
  // hours old. It is removed, so a rerun of the import tries it again;
  // should that fail, it is stamped processed (error kept) instead.
  let dropped = false;
  if (failure && historical) {
    const drop = await db.from('pbx_events_raw').delete().eq('id', rawId);
    dropped = !drop.error;
    if (drop.error) {
      console.error(
        `[pbx] event ${rawId}: historical frame not removed: ${drop.error.message}`
      );
    }
  }
  const stamp = dropped
    ? { error: null }
    : await db
        .from('pbx_events_raw')
        .update(
          failure && !historical
            ? { error: failure.slice(0, 2000) }
            : {
                processed_at: new Date().toISOString(),
                error: failure ? failure.slice(0, 2000) : null,
              }
        )
        .eq('id', rawId);
  if (stamp.error) {
    console.error(`[pbx] event ${rawId}: stamp failed: ${stamp.error.message}`);
  }
  if (failure)
    console.warn(`[pbx] event ${rawId} on ${connectionId}: ${failure}`);
  // A historical frame says nothing about the link now (nor does the
  // retry sweep's, which passes no `via`): the clock and status stay.
  if (conn && !historical && !late && !input.keepClock) {
    // A delivery proves the push works; a refused API login stays shown.
    // An older stamp (a retry, a late delivery) leaves the clock and its
    // path as they are (104's pbx_connections_event_clock trigger).
    const touch = await db
      .from('pbx_connections')
      .update({
        last_event_at: receivedAt,
        ...(via ? { last_event_via: via } : {}),
        ...(conn.status === 'auth_failed' ? {} : { status: 'connected' }),
      })
      .eq('id', connectionId);
    if (touch.error) {
      console.error(
        `[pbx] ${connectionId}: last_event_at: ${touch.error.message}`
      );
    }
  }
  return { duplicate: false, kind, ...(failure ? { error: failure } : {}) };
}

interface Ctx {
  db: SupabaseClient;
  connectionId: string;
  connectionAccountId: string;
  receivedAt: string;
  /** IngestInput.historical: a past call end, without live side effects. */
  historical?: boolean;
  /** StoredEventInput.late: a retry that only records what ended. */
  late?: boolean;
}

async function dispatch(ctx: Ctx, event: YeastarEvent): Promise<void> {
  // Past presence, ringing or registration would overwrite the present.
  if (ctx.historical && event.kind !== 'call_end') return;
  if (
    ctx.late &&
    event.kind !== 'call_end' &&
    !(event.kind === 'call_state' && isAllBye(event))
  ) {
    return;
  }
  switch (event.kind) {
    case 'call_state':
      return onCallState(ctx, event);
    case 'call_end':
      return onCallEnd(ctx, event);
    case 'presence':
      return writePresence(ctx, event.extension, { presence: event.presence });
    case 'extension_call_state':
      return writePresence(ctx, event.extension, { call_state: event.status });
    case 'registration': {
      const { error } = await ctx.db
        .from('pbx_extensions')
        .update({
          registration_state: event.status,
          client_kind: event.status === 'registered' ? event.client : null,
        })
        .eq('connection_id', ctx.connectionId)
        .eq('extension', event.extension);
      if (error) fail('pbx_extensions update', error);
      return;
    }
    default:
      return; // webhook_test, unknown: stored, nothing to do
  }
}

interface ExtensionRow {
  extension: string;
  account_id: string;
  user_id: string | null;
  presence_monitor: boolean;
}

async function extensionsOf(
  ctx: Pick<Ctx, 'db' | 'connectionId'>,
  numbers: (string | null | undefined)[]
): Promise<Map<string, ExtensionRow>> {
  const wanted = unique(numbers);
  if (wanted.length === 0) return new Map();
  const { data, error } = await ctx.db
    .from('pbx_extensions')
    .select('extension, account_id, user_id, presence_monitor')
    .eq('connection_id', ctx.connectionId)
    .in('extension', wanted);
  if (error) fail('pbx_extensions read', error);
  return new Map(((data ?? []) as ExtensionRow[]).map((e) => [e.extension, e]));
}

/**
 * The one writer of pbx_presence: the PBX's events, and a person setting
 * their own status (PUT /api/pbx/me/presence) so open screens move before
 * the PBX's event arrives. An extension whose presence_monitor is off
 * keeps no row (migration 101 deletes it too).
 */
export async function writePresence(
  ctx: Pick<Ctx, 'db' | 'connectionId' | 'connectionAccountId'>,
  extension: string,
  patch: { presence?: string; call_state?: string }
): Promise<void> {
  const ext = (await extensionsOf(ctx, [extension])).get(extension);
  const key = { connection_id: ctx.connectionId, extension };
  if (ext?.presence_monitor === false) {
    // The team should not see this person's status: keep none.
    const { error } = await ctx.db
      .from('pbx_presence')
      .delete()
      .eq('connection_id', ctx.connectionId)
      .eq('extension', extension);
    if (error) fail('pbx_presence delete', error);
    return;
  }
  const { error } = await ctx.db.from('pbx_presence').upsert(
    {
      ...key,
      account_id: ext?.account_id ?? ctx.connectionAccountId,
      user_id: ext?.user_id ?? null,
      ...patch,
    },
    { onConflict: 'connection_id,extension' }
  );
  if (error) fail('pbx_presence upsert', error);
}

interface Workspace {
  accountId: string;
  didNumber: string | null;
  unrouted: boolean;
}

async function resolveWorkspace(
  ctx: Ctx,
  direction: CallDirection,
  didRaw: string | null | undefined,
  extensionAccounts: (string | undefined)[]
): Promise<Workspace> {
  const did = didRaw ? digitsOnly(didRaw) || null : null;
  if (direction === 'inbound' && did) {
    const { data, error } = await ctx.db
      .from('pbx_did_routes')
      .select('did_number, account_id')
      .eq('connection_id', ctx.connectionId);
    if (error) fail('pbx_did_routes read', error);
    const routes = (data ?? []) as { did_number: string; account_id: string }[];
    const intl = normalizeRemoteNumber(did)?.number;
    const route =
      routes.find((r) => r.did_number === did) ??
      routes.find((r) => normalizeRemoteNumber(r.did_number)?.number === intl);
    if (route) {
      return {
        accountId: route.account_id,
        didNumber: route.did_number,
        unrouted: false,
      };
    }
    console.warn(
      `[pbx] ${ctx.connectionId}: inbound call to unrouted number ${did}; filed under the connection's own workspace`
    );
    return {
      accountId: ctx.connectionAccountId,
      didNumber: did,
      unrouted: true,
    };
  }
  return {
    accountId: extensionAccounts.find(Boolean) ?? ctx.connectionAccountId,
    didNumber: did,
    unrouted: false,
  };
}

interface ContactMatch {
  contactId: string | null;
  name: string | null;
  conversationId: string | null;
  candidates: string[];
}
const NO_MATCH: ContactMatch = {
  contactId: null,
  name: null,
  conversationId: null,
  candidates: [],
};

/** Contacts of `accountId` only: a number is never matched across workspaces. */
async function matchContact(
  ctx: Ctx,
  accountId: string,
  remote: RemoteNumber | null
): Promise<ContactMatch> {
  if (!remote || remote.internal) return NO_MATCH;
  const exact = await ctx.db
    .from('contacts')
    .select('id, name, phone')
    .eq('account_id', accountId)
    .in('phone_normalized', contactPhoneCandidates(remote.number))
    .limit(10);
  if (exact.error) fail('contacts read', exact.error);
  // The candidates insert and drop a 0 after one, two and three digits,
  // so some are another line ("+49 30…" without its 0): the same test
  // the loose match takes.
  let found = (
    (exact.data ?? []) as { id: string; name: string | null; phone: string }[]
  ).filter((c) => phonesMatch(c.phone, remote.number));
  if (found.length === 0 && remote.number.length >= 8) {
    const loose = await ctx.db
      .from('contacts')
      .select('id, name, phone')
      .eq('account_id', accountId)
      .like('phone_normalized', `%${remote.number.slice(-8)}`)
      .limit(10);
    if (loose.error) fail('contacts read', loose.error);
    found = ((loose.data ?? []) as typeof found).filter((c) =>
      phonesMatch(c.phone, remote.number)
    );
  }
  if (found.length !== 1) {
    return { ...NO_MATCH, candidates: found.map((c) => c.id) };
  }
  const conv = await ctx.db
    .from('conversations')
    .select('id')
    .eq('account_id', accountId)
    .eq('contact_id', found[0].id)
    .is('personal_owner_id', null)
    .order('created_at', { ascending: false })
    .limit(1);
  if (conv.error) fail('conversations read', conv.error);
  return {
    contactId: found[0].id,
    name: found[0].name,
    conversationId: ((conv.data ?? []) as { id: string }[])[0]?.id ?? null,
    candidates: [],
  };
}

async function readCall(ctx: Ctx, callId: string): Promise<Row | null> {
  const { data, error } = await ctx.db
    .from('calls')
    .select(CALL_COLUMNS)
    .eq('connection_id', ctx.connectionId)
    .eq('pbx_call_id', callId)
    .maybeSingle();
  if (error) fail('calls read', error);
  return (data as Row | null) ?? null;
}

/** `frameAt`: only the row of that frame, not one written since. */
async function deleteLive(
  ctx: Ctx,
  callId: string,
  frameAt?: string
): Promise<void> {
  const del = ctx.db
    .from('call_live')
    .delete()
    .eq('connection_id', ctx.connectionId)
    .eq('pbx_call_id', callId);
  const { error } = await (frameAt ? del.eq('updated_at', frameAt) : del);
  if (error) fail('call_live delete', error);
}

function directionOf(members: CallMember[]): CallDirection {
  if (members.some((m) => m.kind === 'inbound')) return 'inbound';
  if (members.some((m) => m.kind === 'outbound')) return 'outbound';
  return 'internal';
}

function callMeta(
  existing: Row | null,
  ws: Workspace,
  match: ContactMatch
): Row {
  const meta: Row = isRecord(existing?.meta) ? { ...existing.meta } : {};
  if (match.candidates.length > 1) meta.contact_candidates = match.candidates;
  else if (match.contactId) delete meta.contact_candidates;
  if (ws.unrouted) meta.unrouted = true;
  return meta;
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/**
 * Who an inbound call rang, first rung first (calls.meta.rang_user_ids):
 * the customer page's "rang Sara and Faisal". call_live holds only the
 * frame in hand and is gone once a frame says BYE, so each frame adds
 * to the row's list and the end keeps it.
 */
function rangOf(meta: unknown): string[] {
  return isRecord(meta) && Array.isArray(meta.rang_user_ids)
    ? meta.rang_user_ids.filter((u): u is string => typeof u === 'string')
    : [];
}
const withRang = (meta: Row, rang: string[]): Row =>
  rang.length ? { ...meta, rang_user_ids: rang } : meta;

/**
 * Everyone who spoke to the customer, first first
 * (calls.meta.answered_user_ids, 294): after a transfer calls.user_id
 * names one of them, and each may write the call's note. A row an older
 * build wrote has no list: its user_id is an answerer once answered_at
 * is set. Never beside a list: a frame's user_id may be a colleague who
 * was only consulted.
 */
function answeredOf(existing: Row | null): string[] {
  const listed = answeredIn(existing?.meta);
  if (listed.length) return listed;
  return unique([
    existing?.answered_at && LIVE.includes(existing.status as CallStatus)
      ? str(existing.user_id)
      : null,
  ]);
}
function answeredIn(meta: unknown): string[] {
  return isRecord(meta) && Array.isArray(meta.answered_user_ids)
    ? meta.answered_user_ids.filter((u): u is string => typeof u === 'string')
    : [];
}
const withAnswered = (meta: Row, answered: string[]): Row =>
  answered.length ? { ...meta, answered_user_ids: answered } : meta;

/**
 * Every party hung up: remembered on the calls row until its 30012, so a
 * slower earlier frame does not put the screen pop back (precedesBye).
 * Before the delete, for a frame being handled meanwhile to see it. Best
 * effort: the delete is the point, and runs whatever happens here.
 */
async function stampBye(ctx: Ctx, ev: CallStateEvent): Promise<void> {
  try {
    for (let attempt = 0; attempt < FOLD_ATTEMPTS; attempt++) {
      const row = await readCall(ctx, ev.callId);
      if (!row || !LIVE.includes(row.status as CallStatus)) return;
      const { data, error } = await ctx.db
        .from('calls')
        .update({ meta: withBye(row.meta, ev, ctx.receivedAt) })
        .eq('id', String(row.id))
        .eq('updated_at', row.updated_at)
        .in('status', LIVE)
        .select('id');
      if (error) fail('calls update', error);
      if (((data ?? []) as unknown[]).length) return;
    }
  } catch (err) {
    console.error(
      `[pbx] call ${ev.callId}: hang-up not remembered: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/** 30011: the screen pop (call_live) and a non-final calls row. */
async function onCallState(ctx: Ctx, ev: CallStateEvent): Promise<void> {
  if (ev.members.length === 0) return;
  if (isAllBye(ev)) {
    await stampBye(ctx, ev);
    return deleteLive(ctx, ev.callId);
  }
  const existing = await readCall(ctx, ev.callId);
  // Ended already (a late or re-sent frame): never reopen it.
  if (existing && !LIVE.includes(existing.status as CallStatus)) return;

  const extNumbers = unique(
    ev.members.map((m) => (m.kind === 'extension' ? m.number : null))
  );
  const exts = await extensionsOf(ctx, extNumbers);
  const ringing = ringingExtensions(ev);
  const answered = ev.members
    .filter(
      (m) =>
        m.kind === 'extension' &&
        m.number &&
        ANSWERED_STATUSES.has(m.status.toUpperCase())
    )
    .map((m) => m.number as string);
  const direction =
    (str(existing?.direction) as CallDirection | null) ??
    directionOf(ev.members);
  const ourExt =
    answered[0] ?? (direction === 'inbound' ? undefined : extNumbers[0]);
  const peerExt =
    direction === 'internal' ? extNumbers.find((n) => n !== ourExt) : undefined;
  const didRaw = ev.members.find((m) => m.kind === 'inbound')?.to;
  const ws: Workspace = existing
    ? {
        accountId: String(existing.account_id),
        didNumber: str(existing.did_number),
        unrouted: false,
      }
    : await resolveWorkspace(
        ctx,
        direction,
        didRaw,
        [...answered, ...ringing, ...extNumbers].map(
          (n) => exts.get(n)?.account_id
        )
      );
  const rawRemote = direction === 'internal' ? null : remoteParty(ev);
  const remote = normalizeRemoteNumber(rawRemote);
  const match: ContactMatch =
    direction === 'internal'
      ? NO_MATCH
      : existing
        ? {
            ...NO_MATCH,
            contactId: str(existing.contact_id),
            conversationId: str(existing.conversation_id),
            // Linked since the first frame: the choice is made.
            candidates:
              !existing.contact_id &&
              isRecord(existing.meta) &&
              Array.isArray(existing.meta.contact_candidates)
                ? (existing.meta.contact_candidates as string[])
                : [],
          }
        : await matchContact(ctx, ws.accountId, remote);

  // The person holding the customer is still on the call, whichever side
  // the PBX marks HOLD (theirs, or the trunk's with theirs ANSWERED).
  const held = answered.length
    ? []
    : ev.members
        .filter(
          (m) =>
            m.kind === 'extension' &&
            m.number &&
            m.status.toUpperCase() === 'HOLD'
        )
        .map((m) => m.number as string);
  const answeredBy =
    unique([...answered, ...held].map((n) => exts.get(n)?.user_id))[0] ?? null;
  const ringingUsers = unique(ringing.map((n) => exts.get(n)?.user_id));
  // One of our people alone with the customer. Two on the call (one on
  // hold counts) is a consultation or a transfer, which a frame cannot
  // tell apart: the next frame, or the legs at the end, says who stayed.
  const onCall = unique(
    ev.members.map((m) =>
      m.kind === 'extension' &&
      m.number &&
      (ANSWERED_STATUSES.has(m.status.toUpperCase()) ||
        m.status.toUpperCase() === 'HOLD')
        ? exts.get(m.number)?.user_id
        : null
    )
  );
  const answeredUsers =
    direction === 'internal' || onCall.length > 1
      ? []
      : unique(answered.map((n) => exts.get(n)?.user_id));
  const live = {
    connection_id: ctx.connectionId,
    pbx_call_id: ev.callId,
    account_id: ws.accountId,
    contact_id: match.contactId,
    remote_number: remote?.number ?? null,
    did_number: ws.didNumber,
    ringing_user_ids: ringingUsers,
    answered_by: answeredBy,
    // Several matching contacts ride on the customer's leg for a person to pick.
    members: ev.members.map((m) =>
      match.candidates.length > 1 &&
      m.kind !== 'extension' &&
      (m.from === rawRemote || m.to === rawRemote)
        ? { ...m, contactCandidates: match.candidates }
        : m
    ),
    state: answered.length
      ? 'answered'
      : // A colleague rung while the customer is held still gets the card
        // (myRingingCall) and 094's ring clock.
        ringing.length
        ? 'ringing'
        : held.length
          ? 'answered'
          : 'in_progress',
    updated_at: ctx.receivedAt,
  };
  // A late frame from before the hang-up: the people it rang and reached
  // are still written below, but no screen pop.
  if (!precedesBye(existing?.meta, ev, ctx.receivedAt)) {
    const liveWrite = await ctx.db
      .from('call_live')
      .upsert(live, { onConflict: 'connection_id,pbx_call_id' });
    if (liveWrite.error) fail('call_live upsert', liveWrite.error);
  }
  // The end may have landed since the read above, its own delete before
  // this upsert: the row just written would be a ghost nothing removes.
  // An end landing after this read deletes the row itself.
  const now = await readCall(ctx, ev.callId);
  if (now && !LIVE.includes(now.status as CallStatus)) {
    return deleteLive(ctx, ev.callId);
  }
  // Likewise an all-BYE frame since that read, but only this frame's own
  // row: a new leg's may be there by now. Nothing else is written: the
  // row read above has no bye_at, and its meta would drop it again.
  if (
    precedesBye(now?.meta, ev, ctx.receivedAt) &&
    !precedesBye(existing?.meta, ev, ctx.receivedAt)
  ) {
    return deleteLive(ctx, ev.callId, ctx.receivedAt);
  }

  const status: CallStatus =
    answered.length || existing?.status === 'in_progress'
      ? 'in_progress'
      : 'ringing';
  const party = ourExt
    ? { extension: ourExt, user_id: exts.get(ourExt)?.user_id ?? null }
    : {};
  const peer = peerExt
    ? { peer_user_id: exts.get(peerExt)?.user_id ?? null }
    : {};
  const answeredAt =
    answered.length && !existing?.answered_at
      ? { answered_at: ctx.receivedAt }
      : {};
  if (!existing) {
    const ins = await ctx.db
      .from('calls')
      .upsert(
        {
          account_id: ws.accountId,
          connection_id: ctx.connectionId,
          pbx_call_id: ev.callId,
          direction,
          remote_number: remote?.number ?? null,
          contact_id: match.contactId,
          conversation_id: match.contactId ? match.conversationId : null,
          did_number: ws.didNumber,
          status,
          started_at: ctx.receivedAt,
          meta: withAnswered(
            withRang(
              callMeta(null, ws, match),
              direction === 'inbound' ? ringingUsers : []
            ),
            answeredUsers
          ),
          ...party,
          ...peer,
          ...answeredAt,
        },
        { onConflict: 'connection_id,pbx_call_id', ignoreDuplicates: true }
      )
      .select('id');
    if (ins.error) fail('calls insert', ins.error);
    if ((ins.data as unknown[] | null)?.length) return;
  }
  // Someone new rang or answered: add them to the row's lists. Only over a row read
  // here, so a lost insert race never overwrites that row's meta.
  const rangBefore = rangOf(existing?.meta);
  const rang =
    direction === 'inbound'
      ? unique([...rangBefore, ...ringingUsers])
      : rangBefore;
  const meta = isRecord(existing?.meta) ? { ...existing.meta } : {};
  if (existing?.contact_id) delete meta.contact_candidates;
  const answeredBefore = answeredIn(meta);
  const people =
    direction === 'internal'
      ? answeredBefore
      : unique([...answeredOf(existing), ...answeredUsers]);
  const peopleMeta =
    existing &&
    (rang.length > rangBefore.length || people.length > answeredBefore.length)
      ? { meta: withAnswered(withRang(meta, rang), people) }
      : {};
  // Compare-and-set on a live status: a 30012 that landed first wins.
  const write = (patch: Row) =>
    ctx.db
      .from('calls')
      .update({ status, ...party, ...peer, ...answeredAt, ...patch })
      .eq('connection_id', ctx.connectionId)
      .eq('pbx_call_id', ev.callId)
      .in('status', LIVE);
  // Candidates go only onto a call still linked to nobody: staff may have
  // linked it since the read above, and the link dropped them.
  if (peopleMeta.meta && 'contact_candidates' in peopleMeta.meta) {
    const upd = await write(peopleMeta).is('contact_id', null).select('id');
    if (upd.error) fail('calls update', upd.error);
    if (((upd.data ?? []) as unknown[]).length) return;
    delete peopleMeta.meta.contact_candidates;
  }
  const upd = await write(peopleMeta);
  if (upd.error) fail('calls update', upd.error);
}

function bankCandidates(remote: RemoteNumber | null, raw: string): string[] {
  if (!remote || remote.internal) return [];
  const n = remote.number;
  return unique([
    n,
    ...contactPhoneCandidates(n),
    digitsOnly(raw) || null,
    n.startsWith('971') ? `0${n.slice(3)}` : null,
  ]);
}

interface Settings {
  exclude_bank_numbers: boolean;
  missed_call_due_minutes: number;
  store_recordings: boolean;
  missed_call_whatsapp_draft: boolean;
}

async function settingsOf(ctx: Ctx, accountId: string): Promise<Settings> {
  const { data, error } = await ctx.db
    .from('pbx_settings')
    .select(
      'exclude_bank_numbers, missed_call_due_minutes, store_recordings, missed_call_whatsapp_draft'
    )
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) fail('pbx_settings read', error);
  const s = (data ?? {}) as Partial<Settings>;
  return {
    exclude_bank_numbers: s.exclude_bank_numbers ?? true,
    missed_call_due_minutes: s.missed_call_due_minutes ?? 30,
    // Migration 090: no row stores recordings.
    store_recordings: s.store_recordings ?? true,
    missed_call_whatsapp_draft: s.missed_call_whatsapp_draft === true,
  };
}

/** The task note's pointer to the customer page's WhatsApp draft. */
export const MISSED_DRAFT_HINT =
  'A "sorry we missed you" WhatsApp draft is ready on the customer page (Draft WhatsApp), for you to review and send.';

const plusSeconds = (iso: string, s: number) =>
  new Date(Date.parse(iso) + s * 1000).toISOString();

/** One leg folded into the row, and what the rest of the end needs. */
interface CallEndWrite {
  callRowId: string;
  ws: Workspace;
  match: ContactMatch;
  remote: RemoteNumber | null;
  merged: MergedCall;
  rang: string[];
  settings: Settings;
  /** The call's start, as the row keeps it. */
  startedAt: string;
  spoke: Spoke | null;
}

/** A customer call a person was on: which extension, whose, from when. */
interface Spoke {
  extension: string;
  userId: string | null;
  at: string;
}

/**
 * Somebody spoke to the customer: an answered leg of the call's own
 * direction (not only a transfer's), with talk, at a real extension.
 * An IVR, a queue or a voicemail box answering is nobody.
 */
function spokeOf(call: {
  direction: CallDirection;
  legs: CallLeg[];
  merged: MergedCall;
  exts: ReadonlyMap<string, unknown>;
  startedAt: string;
}): Spoke | null {
  const { direction, legs, merged, exts, startedAt } = call;
  const { extension } = merged;
  return direction !== 'internal' &&
    merged.talkSeconds > 0 &&
    extension &&
    exts.has(extension) &&
    legs.some(
      (l) =>
        ANSWERED_STATUSES.has(l.status) &&
        (l.direction ?? direction) === direction
    )
    ? { extension, userId: merged.userId, at: merged.answeredAt ?? startedAt }
    : null;
}

/**
 * One try at folding this leg into the calls row: read it, merge every
 * leg (call-legs.ts), write with a compare-and-set on updated_at
 * (calls_guard stamps it on every write). Two legs of one call arrive as
 * separate POSTs; without it the slower write dropped the other's leg.
 * Null when another writer got there first: the caller reads again.
 */
async function writeCallEnd(
  ctx: Ctx,
  ev: CallEndEvent,
  liveRow: { ringing_user_ids?: string[]; did_number?: string | null } | null
): Promise<CallEndWrite | null> {
  const existing = await readCall(ctx, ev.callId);
  const rowDirection =
    (str(existing?.direction) as CallDirection | null) ?? 'inbound';
  const legDirection = ev.direction ?? rowDirection;
  const leg = legOf(ev, rowDirection);
  const { legs, added } = withLeg(legsOf(existing?.meta), leg);
  const exts = await extensionsOf(ctx, [
    ...legs.flatMap((l) => [l.extension, l.peer]),
    ev.from,
    ev.to,
    str(existing?.extension),
  ]);
  // The customer's leg of a three-way call comes the other way round:
  // Inbound, from our extension to them (withheld, perhaps).
  const swapped = exts.has(ev.from);
  const otherRaw = legDirection === 'inbound' && !swapped ? ev.from : ev.to;
  const merged = mergeCallLegs(legs, {
    extensions: exts,
    existingExtension: str(existing?.extension),
  });
  // The stored row votes too: a 30011 frame made it inbound, and a
  // transfer's internal leg arriving first would otherwise make it
  // internal and clear its customer. Not when all it ever dialled is no
  // phone number (insideLeg).
  const rowSays = str(existing?.direction);
  const stored = str(existing?.remote_number);
  const direction: CallDirection =
    merged.direction === 'internal' &&
    (rowSays === 'inbound' ||
      (rowSays === 'outbound' && !normalizeRemoteNumber(stored)?.internal))
      ? rowSays
      : (merged.direction ?? rowDirection);
  const extension = merged.extension;
  // Between colleagues both people come from the two extensions alone. A
  // live frame stores whichever extension it saw answered first, often
  // the callee; falling back to it put the callee on both sides when the
  // caller's extension had no person (2026-10-27).
  const peerExt =
    direction === 'internal'
      ? internalPeerExtension({ cdr_legs: legs }, extension)
      : null;
  const userId =
    direction === 'internal' && extension
      ? (exts.get(extension)?.user_id ?? null)
      : (merged.userId ?? str(existing?.user_id));
  const ws: Workspace = existing
    ? {
        accountId: String(existing.account_id),
        didNumber: str(existing.did_number),
        unrouted: false,
      }
    : await resolveWorkspace(
        ctx,
        direction,
        ev.didNumber ?? liveRow?.did_number,
        [extension ? exts.get(extension)?.account_id : undefined]
      );
  // Only a leg of the call's own direction names the customer: a
  // transfer's internal leg of an inbound call has two extensions.
  const ownLeg = legDirection === direction && !insideLeg(leg);
  // Stored numbers are international digits already.
  const before = stored ? normalizeRemoteNumber(`+${stored}`) : null;
  // A linked customer keeps the number they were found by: a three-way
  // call may have a second one, whose leg put theirs beside the first
  // one's name. Not who a leg of the other direction found: an incoming
  // call's forward to a phone outside may be recorded first.
  const linked = !!existing?.contact_id && rowSays === direction;
  const remote =
    direction === 'internal'
      ? null
      : linked && before
        ? before
        : ((ownLeg ? normalizeRemoteNumber(otherRaw) : null) ?? before);
  const remoteRaw = ownLeg ? otherRaw : (stored ?? '');
  const match: ContactMatch =
    direction === 'internal'
      ? NO_MATCH
      : linked
        ? {
            ...NO_MATCH,
            contactId: str(existing.contact_id),
            conversationId: str(existing.conversation_id),
          }
        : await matchContact(ctx, ws.accountId, remote);

  const startedAt =
    merged.startedAt ??
    str(existing?.started_at) ??
    plusSeconds(ctx.receivedAt, -ev.callSeconds);
  const settings = await settingsOf(ctx, ws.accountId);
  // Everyone it rang: the frames' list, the last frame's ringing (when
  // its live row is still here), and each inbound leg's person (a ring
  // group's extensions, a direct-dialled one).
  const rang =
    direction === 'inbound'
      ? unique([
          ...rangOf(existing?.meta),
          ...(liveRow?.ringing_user_ids ?? []),
          ...legs
            .filter((l) => (l.direction ?? direction) === 'inbound')
            .map((l) => (l.extension ? exts.get(l.extension)?.user_id : null)),
          extension ? exts.get(extension)?.user_id : null,
        ])
      : [];

  const people =
    direction === 'internal'
      ? []
      : unique([
          ...answeredOf(existing),
          ...answeredExtensions(legs).map((e) => exts.get(e)?.user_id),
        ]);

  const spoke = spokeOf({ direction, legs, merged, exts, startedAt });

  // A redelivered leg (an identical record on the row) writes nothing; the
  // rest of the end still runs, for a retry after a later step failed.
  if (existing && !added) {
    return {
      callRowId: String(existing.id),
      ws,
      match,
      remote,
      merged,
      rang,
      settings,
      startedAt,
      spoke,
    };
  }

  let recording: Row = {};
  // The longest answered leg's recording, else the one at hand (a
  // voicemail's). Until it is fetched a longer leg's replaces the
  // reference, under the state the row has (held stays held); one
  // fetched, failed, not stored or erased is never touched.
  const longest = longestAnsweredRecording(legs);
  const recordingFile = longest ?? ev.recordingFile;
  const state = str(existing?.recording_state) ?? 'none';
  let newReference = false;
  if (
    longest &&
    (state === 'pending' || state === 'held') &&
    longest !== str(existing?.recording_file)
  ) {
    recording = { recording_file: longest };
    newReference = true;
  }
  if (recordingFile && state === 'none') {
    let held = false;
    const numbers = settings.exclude_bank_numbers
      ? bankCandidates(remote, remoteRaw)
      : [];
    if (numbers.length) {
      const bank = await ctx.db
        .from('pbx_bank_numbers')
        .select('number')
        .eq('account_id', ws.accountId)
        .in('number', numbers)
        .limit(1);
      if (bank.error) fail('pbx_bank_numbers read', bank.error);
      held = ((bank.data ?? []) as unknown[]).length > 0;
    }
    recording = {
      // Bank-held first, then the workspace's pause on storing (090),
      // which changes nothing on the PBX: it keeps recording.
      recording_state: held
        ? 'held'
        : settings.store_recordings
          ? 'pending'
          : 'not_stored',
      recording_file: recordingFile,
    };
  }
  const meta: Row = {
    // A real end supersedes the stale step's guess and retry state.
    ...withoutStaleMarkers(
      withAnswered(withRang(callMeta(existing, ws, match), rang), people)
    ),
    cdr_legs: legs,
  };
  if (newReference) {
    // The other file's failures are not this one's.
    delete meta.recording_attempts;
    delete meta.recording_error;
  }

  const fields: Row = {
    pbx_uid: merged.uid,
    direction,
    remote_number: direction === 'internal' ? null : (remote?.number ?? null),
    extension,
    user_id: userId,
    peer_user_id:
      direction === 'internal'
        ? peerExt
          ? (exts.get(peerExt)?.user_id ?? null)
          : str(existing?.peer_user_id)
        : (str(existing?.peer_user_id) ?? null),
    contact_id: match.contactId,
    conversation_id: match.contactId ? match.conversationId : null,
    did_number: ws.didNumber,
    status: merged.status,
    started_at: startedAt,
    // The legs' own clock when an answered leg has a time, so answered_at,
    // started_at and ring_seconds agree; a 30011 frame's receive time
    // only when none has.
    answered_at: merged.answered
      ? (merged.answeredAt ??
        str(existing?.answered_at) ??
        plusSeconds(startedAt, merged.ringSeconds))
      : // In a three-way call that was a colleague picking up.
        isConference(legs)
        ? null
        : (str(existing?.answered_at) ?? null),
    ended_at: merged.endedAt ?? ctx.receivedAt,
    ring_seconds: merged.ringSeconds,
    talk_seconds: merged.talkSeconds,
    meta,
    ...recording,
  };
  let callRowId: string;
  if (!existing) {
    const ins = await ctx.db
      .from('calls')
      .upsert(
        {
          account_id: ws.accountId,
          connection_id: ctx.connectionId,
          pbx_call_id: ev.callId,
          ...fields,
        },
        { onConflict: 'connection_id,pbx_call_id', ignoreDuplicates: true }
      )
      .select('id');
    if (ins.error) fail('calls insert', ins.error);
    const id = ((ins.data ?? []) as { id: unknown }[])[0]?.id;
    // Another leg or a ring frame inserted first: merge into that row.
    if (id === undefined) return null;
    callRowId = String(id);
  } else {
    const upd = await ctx.db
      .from('calls')
      .update(fields)
      .eq('id', String(existing.id))
      .eq('updated_at', existing.updated_at)
      .select('id');
    if (upd.error) fail('calls update', upd.error);
    if (!((upd.data ?? []) as unknown[]).length) return null;
    callRowId = String(existing.id);
  }
  return {
    callRowId,
    ws,
    match,
    remote,
    merged,
    rang,
    settings,
    startedAt,
    spoke,
  };
}

/**
 * A call no longer missed (an ANSWERED leg arrived after a NO ANSWER leg
 * had opened its task) closes the task that holds only this call. A task
 * other calls were folded into stays open: they are still missed, and
 * its count keeps this one (nothing unfolds a call). Compare-and-set on
 * updated_at, so a repeat call folding in meanwhile is read again.
 */
async function closeOwnMissedTask(
  ctx: Ctx,
  accountId: string,
  callRowId: string
): Promise<void> {
  for (let attempt = 0; attempt < FOLD_ATTEMPTS; attempt++) {
    const open = await ctx.db
      .from('tasks')
      .select('id, meta, updated_at')
      .eq('account_id', accountId)
      .eq('source', 'pbx')
      .eq('kind', 'missed_call')
      .eq('source_ref', `call:${callRowId}`)
      .eq('status', 'open')
      .limit(1);
    if (open.error) fail('tasks read', open.error);
    const task = ((open.data ?? []) as Row[])[0];
    if (!task) return;
    const ids = foldedCallIds(task.meta);
    if (ids.length !== 1 || ids[0] !== callRowId) return;
    const closed = await ctx.db
      .from('tasks')
      .update({ status: 'done' })
      .eq('account_id', accountId)
      .eq('id', String(task.id))
      .eq('status', 'open')
      .eq('updated_at', task.updated_at)
      .select('id');
    if (closed.error) fail('tasks update', closed.error);
    if (((closed.data ?? []) as unknown[]).length) return;
  }
}

/**
 * Somebody spoke to the customer, so nobody need call them back: closes
 * the open missed-call tasks of this contact, else of this number,
 * whose calls came before this one, whoever holds them. A task holding
 * another call missed since is left: that one is still owed. Judged on
 * the calls' starts, not on when the task was written: that is after the
 * missed call's end, and a customer who rings straight back starts the
 * call that gets through before it. A call
 * answered after all is not, so neither is this one, whose NO ANSWER leg
 * may have folded in first (its row says answered by now). A task this call closed and a person opened again stays
 * open when its end is redelivered. A task written meanwhile (this
 * call's other leg, or a repeat call, folding in) is read again.
 */
async function closeSpokenMissedTasks(
  ctx: Ctx,
  call: CallEndWrite
): Promise<void> {
  const { callRowId, ws, match, remote, startedAt, spoke } = call;
  if (!spoke) return;
  let said: string | null = null;
  for (let attempt = 0; attempt < FOLD_ATTEMPTS; attempt++) {
    const open = () =>
      ctx.db
        .from('tasks')
        .select(
          'id, contact_id, note, meta, source_ref, created_at, updated_at'
        )
        .eq('account_id', ws.accountId)
        .eq('source', 'pbx')
        .eq('kind', 'missed_call')
        .eq('status', 'open');
    const tasks = new Map<string, Row>();
    const keep = (res: {
      data: unknown;
      error: { message: string; code?: string } | null;
    }) => {
      if (res.error) fail('tasks read', res.error);
      for (const t of (res.data ?? []) as Row[]) tasks.set(String(t.id), t);
    };
    if (match.contactId) keep(await open().eq('contact_id', match.contactId));
    if (remote) {
      // A number the CRM knew no contact for when it was missed. A task
      // of another contact on a shared number is theirs, and when several
      // contacts share it nobody can say which of them this was.
      const byNumber = open().eq('meta->>remote_number', remote.number);
      const shared = !!match.contactId || match.candidates.length > 0;
      keep(await (shared ? byNumber.is('contact_id', null) : byNumber));
    }
    if (!tasks.size) return;
    said ??= `Spoke at ${clock(spoke.at, DEFAULT_TIME_ZONE)} (${await spokeName(ctx, ws.accountId, spoke)})`;

    let lost = false;
    for (const task of tasks.values()) {
      const taskMeta = isRecord(task.meta) ? task.meta : {};
      if (taskMeta.spoke_call_id === callRowId) continue;
      const ids = foldedCallIds(task.meta);
      if (ids.length) {
        const since = await ctx.db
          .from('calls')
          .select('id')
          .eq('account_id', ws.accountId)
          .in('id', ids)
          .gte('started_at', startedAt)
          .neq('status', 'answered')
          .limit(1);
        if (since.error) fail('calls read', since.error);
        if (((since.data ?? []) as unknown[]).length) continue;
      } else if (
        // It names no call: when it was opened is all there is to go by.
        !(Date.parse(String(task.created_at)) < Date.parse(startedAt))
      ) {
        continue;
      }
      const note = str(task.note);
      const closed = await closeSystemTasks(
        ctx.db,
        {
          accountId: ws.accountId,
          source: 'pbx',
          sourceRef: String(task.source_ref),
        },
        {
          note: note ? `${said}\n${note}` : said,
          meta: {
            ...taskMeta,
            spoke_call_id: callRowId,
            spoke_user_id: spoke.userId,
          },
          updatedAt: String(task.updated_at),
        }
      );
      if (!closed) lost = true;
    }
    if (!lost) return;
  }
}

/** closeSpokenMissedTasks, for an end already recorded. */
async function trySpokenClose(ctx: Ctx, call: CallEndWrite): Promise<void> {
  try {
    await closeSpokenMissedTasks(ctx, call);
  } catch (err) {
    // The call is recorded; a task left open is closed by hand.
    console.error(
      `[pbx] call ${call.callRowId}: missed-call tasks not closed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/**
 * The customer's service details message (migration 362), once the calls
 * row is written. Nothing escapes: the route runs this inside after().
 */
async function tryServiceDetails(ctx: Ctx, call: CallEndWrite): Promise<void> {
  try {
    const { merged, remote } = call;
    await sendCallServiceDetails(ctx.db, {
      callRowId: call.callRowId,
      accountId: call.ws.accountId,
      direction: merged.direction ?? 'inbound',
      answered: merged.answered,
      agentExtension: merged.extension,
      agentKnown: merged.userId != null,
      talkSeconds: merged.talkSeconds,
      customerNumber: remote && !remote.internal ? `+${remote.number}` : null,
      queue: null,
      did: call.ws.didNumber,
    });
  } catch (err) {
    console.error(
      `[pbx] call ${call.callRowId}: service details: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/**
 * A call with this missed call's customer, started after it, in which
 * somebody spoke to them: nobody owes a call back. A missed call's end
 * can be handled long after it (the retry sweep, a lost event found in
 * the CDR). Matched as closeSpokenMissedTasks would match that call to
 * this one's task, and answered as what it needs to close it.
 */
async function spokenSince(
  ctx: Ctx,
  call: CallEndWrite
): Promise<CallEndWrite | null> {
  const { match, remote } = call;
  const read = () =>
    ctx.db
      .from('calls')
      .select(`${CALL_COLUMNS}, connection_id`)
      .eq('account_id', call.ws.accountId)
      .eq('status', 'answered')
      .gt('talk_seconds', 0)
      .gt('started_at', call.startedAt)
      .neq('id', call.callRowId);
  const rows = new Map<string, Row>();
  for (const q of [
    match.contactId ? read().eq('contact_id', match.contactId) : null,
    remote ? read().eq('remote_number', remote.number) : null,
  ]) {
    if (!q) continue;
    const { data, error } = await q.limit(10);
    if (error) fail('calls read', error);
    for (const r of (data ?? []) as unknown as Row[]) rows.set(String(r.id), r);
  }
  for (const row of rows.values()) {
    const contactId = str(row.contact_id);
    const candidates =
      isRecord(row.meta) && Array.isArray(row.meta.contact_candidates)
        ? (row.meta.contact_candidates as string[])
        : [];
    // Found by its number alone, another contact's call (or one that may
    // be) says nothing about this customer.
    if (
      match.contactId &&
      contactId !== match.contactId &&
      (contactId || candidates.length)
    ) {
      continue;
    }
    const legs = legsOf(row.meta);
    if (!legs.length) continue;
    const exts = await extensionsOf(
      { db: ctx.db, connectionId: String(row.connection_id) },
      [...legs.map((l) => l.extension), str(row.extension)]
    );
    const merged = mergeCallLegs(legs, {
      extensions: exts,
      existingExtension: str(row.extension),
    });
    const startedAt = String(row.started_at);
    const spoke = spokeOf({
      direction: row.direction as CallDirection,
      legs,
      merged,
      exts,
      startedAt,
    });
    if (!spoke) continue;
    const number = str(row.remote_number);
    return {
      ...call,
      callRowId: String(row.id),
      match: { ...NO_MATCH, contactId, candidates },
      remote: number ? normalizeRemoteNumber(`+${number}`) : null,
      merged,
      startedAt,
      spoke,
    };
  }
  return null;
}

/** Who spoke, for the task's note: their name, else their extension. */
async function spokeName(
  ctx: Ctx,
  accountId: string,
  spoke: Spoke
): Promise<string> {
  const ext = `ext. ${spoke.extension}`;
  if (!spoke.userId) return ext;
  const { data, error } = await ctx.db
    .from('profiles')
    .select('full_name')
    .eq('account_id', accountId)
    .eq('user_id', spoke.userId)
    .maybeSingle();
  if (error) fail('profiles read', error);
  return str((data as Row | null)?.full_name)?.trim() || ext;
}

/**
 * Whether the call, as stored now, is still missed. An ANSWERED leg
 * written while this end opened its task ran closeOwnMissedTask before
 * the task existed; reading after the task is there means one of the
 * two sees the other.
 */
async function stillMissed(
  ctx: Ctx,
  accountId: string,
  callRowId: string
): Promise<boolean> {
  const { data, error } = await ctx.db
    .from('calls')
    .select('meta')
    .eq('account_id', accountId)
    .eq('id', callRowId)
    .maybeSingle();
  if (error) fail('calls read', error);
  const legs = legsOf((data as Row | null)?.meta);
  if (!legs.length) return true;
  const now = mergeCallLegs(legs);
  return isMissedCall(now.direction, now.pbxStatus);
}

/**
 * Whether the calls of a task with no contact can be this contact's:
 * none is linked to somebody else, nor may be one of several contacts
 * sharing the number.
 */
async function callsMayBeOf(
  ctx: Ctx,
  accountId: string,
  callIds: string[],
  contactId: string
): Promise<boolean> {
  if (!callIds.length) return true;
  const { data, error } = await ctx.db
    .from('calls')
    .select('contact_id, meta')
    .eq('account_id', accountId)
    .in('id', callIds);
  if (error) fail('calls read', error);
  return ((data ?? []) as Row[]).every((c) =>
    c.contact_id
      ? c.contact_id === contactId
      : !(isRecord(c.meta) && Array.isArray(c.meta.contact_candidates))
  );
}

/** 30012: the final calls row, the screen pop gone, a missed-call task. */
async function onCallEnd(ctx: Ctx, ev: CallEndEvent): Promise<void> {
  // A historical end ended before the live feed was there: no screen pop
  // to read (or, below, to clear).
  let liveRow: {
    ringing_user_ids?: string[];
    did_number?: string | null;
  } | null = null;
  if (!ctx.historical) {
    const liveRead = await ctx.db
      .from('call_live')
      .select('ringing_user_ids, did_number')
      .eq('connection_id', ctx.connectionId)
      .eq('pbx_call_id', ev.callId)
      .maybeSingle();
    if (liveRead.error) fail('call_live read', liveRead.error);
    liveRow = liveRead.data as typeof liveRow;
  }

  let written: CallEndWrite | null = null;
  for (let attempt = 0; attempt < FOLD_ATTEMPTS && !written; attempt++) {
    written = await writeCallEnd(ctx, ev, liveRow);
  }
  // Stamped on the raw row, so the retry sweep runs the leg again.
  if (!written) throw new Error(`calls write lost ${FOLD_ATTEMPTS} races`);
  const { callRowId, ws, match, remote, merged, rang, settings } = written;
  // Historical: the calls row (legs, contact, routing, recording state,
  // user) is all of it. No call-back to settle, no task to open or fold,
  // no bell: the call was handled without the CRM.
  // Only a conversation just had counts: it may be in the CDR alone, and
  // the task of a missed call before it is open on somebody's screen.
  if (ctx.historical) {
    const ended = Date.parse(merged.endedAt ?? '');
    if (Date.parse(ctx.receivedAt) - ended <= LATE_AFTER_MS) {
      await trySpokenClose(ctx, written);
    }
    return;
  }
  await deleteLive(ctx, ev.callId);
  // Retried over an hour on: recorded, but nobody is asked to act on it.
  if (ctx.late) return;
  // A call the cron placed for a call-back settles its request.
  await settleCallbackCall(ctx.db, {
    accountId: ws.accountId,
    pbxCallId: ev.callId,
    answered: merged.answered,
    status: merged.pbxStatus,
  });

  // On the merged call: a ring-group call a colleague answered is not
  // missed, whichever leg came last.
  if (!isMissedCall(merged.direction, merged.pbxStatus)) {
    await closeOwnMissedTask(ctx, ws.accountId, callRowId);
    await trySpokenClose(ctx, written);
    await tryServiceDetails(ctx, written);
    return;
  }
  const conversationId = match.contactId ? match.conversationId : null;
  let contact: Row | null = null;
  if (match.contactId) {
    const c = await ctx.db
      .from('contacts')
      .select(
        'name, user_id, do_not_contact_at, do_not_contact_reason, opted_out_at'
      )
      .eq('account_id', ws.accountId)
      .eq('id', match.contactId)
      .maybeSingle();
    if (c.error) fail('contacts read', c.error);
    contact = c.data as Row | null;
  }
  let assignedAgentId: string | null = null;
  if (conversationId) {
    const cv = await ctx.db
      .from('conversations')
      .select('assigned_agent_id')
      .eq('account_id', ws.accountId)
      .eq('id', conversationId)
      .maybeSingle();
    if (cv.error) fail('conversations read', cv.error);
    assignedAgentId = str((cv.data as Row | null)?.assigned_agent_id);
  }
  // The people it rang, never the contact's creator (missed-call.ts).
  const asked = unique([...rang, assignedAgentId]);
  let holders = new Set<string>();
  if (asked.length) {
    const { data, error } = await ctx.db
      .from('profiles')
      .select('user_id, account_role')
      .eq('account_id', ws.accountId)
      .in('user_id', asked)
      .is('deactivated_at', null);
    if (error) fail('profiles read', error);
    holders = new Set(
      ((data ?? []) as { user_id: string; account_role: string }[])
        .filter((p) => TASK_HOLDERS.includes(p.account_role))
        .map((p) => p.user_id)
    );
  }
  const owner = missedCallOwner({
    rang,
    holders,
    assignedAgentId,
    contactOwnerId: str(contact?.user_id),
  });
  const name = match.name || str(contact?.name);
  // The customer page offers its WhatsApp draft on the same terms: the
  // workspace's switch, a chat to draft in, no do-not-contact, no opt-out.
  const draftHint =
    !!contact &&
    !!conversationId &&
    missedDraftOffer(settings.missed_call_whatsapp_draft, {
      do_not_contact_at: str(contact.do_not_contact_at),
      do_not_contact_reason: str(contact.do_not_contact_reason),
      opted_out_at: str(contact.opted_out_at),
    }).kind === 'offer';
  const who =
    name?.trim() ||
    (remote
      ? remote.internal
        ? remote.number
        : `+${remote.number}`
      : 'an unknown caller');
  const noteFor = (count: number) =>
    missedCallNote({
      count,
      status: merged.pbxStatus,
      didNumber: ws.didNumber,
      hint: draftHint ? MISSED_DRAFT_HINT : null,
    });

  // A caller who rings again before anyone called back folds into the
  // open task: on live every repeat opened a task and rang a bell.
  // Matched on the contact, else on the number; a caller with neither
  // opens a task per call. The open missed-call set is small, so no
  // index: account, source, kind and status narrow it first.
  const remoteNumber = remote?.number ?? null;

  // Already counted: an end redelivered under another hash, after the
  // task that holds the call was closed (or while a newer one is open)
  // must neither open a task and ring again nor fold into the newer one.
  const counted = await ctx.db
    .from('tasks')
    .select('id')
    .eq('account_id', ws.accountId)
    .eq('source', 'pbx')
    .eq('kind', 'missed_call')
    .or(
      `source_ref.eq.call:${callRowId},meta->call_ids.cs.${JSON.stringify([callRowId])}`
    )
    .limit(1);
  if (counted.error) fail('tasks read', counted.error);
  if (((counted.data ?? []) as unknown[]).length) return;
  if (await spokenSince(ctx, written)) return;
  // An answered call recorded while the task was being written looked for
  // tasks before this one was there; reading again now sees that call.
  const closeIfSpoken = async (): Promise<boolean> => {
    const since = await spokenSince(ctx, written);
    if (since) await trySpokenClose(ctx, since);
    return since !== null;
  };

  if (match.contactId || remoteNumber) {
    // Compare-and-set on updated_at (tasks_guard stamps it on every
    // UPDATE): two folds that read the same call_ids would otherwise
    // each write their own call over the other's. A lost race reads
    // again; after the last try the call opens a task of its own
    // rather than be dropped.
    for (let attempt = 0; attempt < FOLD_ATTEMPTS; attempt++) {
      const firstOpen = async (contactId: string | null) => {
        const q = ctx.db
          .from('tasks')
          .select('id, assigned_to, conversation_id, meta, updated_at')
          .eq('account_id', ws.accountId)
          .eq('source', 'pbx')
          .eq('kind', 'missed_call')
          .eq('status', 'open');
        const open = await (
          contactId
            ? q.eq('contact_id', contactId)
            : q.is('contact_id', null).eq('meta->>remote_number', remoteNumber)
        )
          .order('created_at', { ascending: true })
          .limit(1);
        if (open.error) fail('tasks read', open.error);
        return ((open.data ?? []) as Row[])[0];
      };
      let held = await firstOpen(match.contactId);
      // Missed before they were saved as a contact: that task is theirs.
      let adopt = false;
      if (!held && match.contactId && remoteNumber) {
        held = await firstOpen(null);
        adopt =
          !!held &&
          (await callsMayBeOf(
            ctx,
            ws.accountId,
            foldedCallIds(held.meta),
            match.contactId
          ));
        if (!adopt) break;
      }
      if (!held) break;
      const ids = foldedCallIds(held.meta);
      // Folded by a concurrent delivery of the same end.
      if (ids.includes(callRowId)) return;
      // Answered meanwhile: owes nobody a call back. Read after the task
      // and before the write: an ANSWERED leg landing later reads the
      // fold, or closes the task first and this write changes nothing.
      if (!(await stillMissed(ctx, ws.accountId, callRowId))) return;
      const callIds = [...ids, callRowId];
      const folded = await ctx.db
        .from('tasks')
        .update({
          note: noteFor(callIds.length),
          meta: {
            ...(isRecord(held.meta) ? held.meta : {}),
            call_ids: callIds,
            missed_count: callIds.length,
          },
          // Unassigned until someone's phone rang: they take it now, and
          // tasks_notify_assigned (089) rings their bell on this UPDATE,
          // so no call_missed bell of our own. The due time stays.
          ...(!held.assigned_to && owner ? { assigned_to: owner } : {}),
          ...(adopt
            ? {
                contact_id: match.contactId,
                ...(held.conversation_id
                  ? {}
                  : { conversation_id: conversationId }),
              }
            : {}),
        })
        .eq('account_id', ws.accountId)
        .eq('id', String(held.id))
        .eq('status', 'open')
        .eq('updated_at', held.updated_at)
        .select('id');
      if (folded.error) fail('tasks update', folded.error);
      if (((folded.data ?? []) as unknown[]).length) {
        await closeIfSpoken();
        return;
      }
      // Closed or folded into meanwhile: read again.
    }
  }

  const task = await createSystemTask(ctx.db, {
    accountId: ws.accountId,
    kind: 'missed_call',
    title: `Call back ${who}`,
    note: noteFor(1),
    contactId: match.contactId,
    conversationId,
    assignedTo: owner,
    dueAt: plusSeconds(ctx.receivedAt, settings.missed_call_due_minutes * 60),
    source: 'pbx',
    sourceRef: `call:${callRowId}`,
    meta: {
      call_id: callRowId,
      call_ids: [callRowId],
      missed_count: 1,
      did_number: ws.didNumber,
      remote_number: remoteNumber,
    },
  });
  // Read again now the task exists, which is also right before the
  // bell: an answered call rings nobody. (A fold above checks before it
  // writes instead.)
  if (!(await stillMissed(ctx, ws.accountId, callRowId))) {
    await closeOwnMissedTask(ctx, ws.accountId, callRowId);
    return;
  }
  if (await closeIfSpoken()) return;
  if (!task.created || !owner) return;
  const bell = await ctx.db.from('notifications').insert({
    account_id: ws.accountId,
    user_id: owner,
    type: 'call_missed',
    contact_id: match.contactId,
    conversation_id: conversationId,
    actor_user_id: null,
    title: `Missed call: ${who}`,
    body: null,
    meta: { call_id: callRowId, contact_id: match.contactId, task_id: task.id },
  });
  // Best effort: the task is the record; a lost bell must not fail the event.
  if (bell.error)
    console.error(
      `[pbx] call ${callRowId}: bell not saved: ${bell.error.message}`
    );
}
