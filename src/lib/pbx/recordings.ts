import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

import { readCapped } from '@/lib/media/capped-body';
import { safeStoredMime } from '@/lib/storage/safe-mime';

import { pbxApiFor, PbxConnectionError, type PbxHandle } from './connection';
import { PBX_API_MAX_BYTES, PBX_AUDIO_MAX_BYTES, pbxFetch } from './safe-fetch';
import { YeastarError } from './yeastar/errors';
import { logText } from '@/lib/log-text';

/**
 * Copies each call's recording off the PBX once, into the private
 * `call-recordings` bucket (C-1, C-8). Only `recording_state = 'pending'`
 * is ever read, so a held (bank number), erased or not-stored call is
 * never fetched.
 *
 * Storing paused (`pbx_settings.store_recordings` false, migration 090):
 * a pending call of that workspace is marked `not_stored` before any
 * contact with the PBX (no token minted, nothing downloaded), and is
 * never fetched later, also once storing is switched back on. Nothing
 * on the PBX changes; it keeps recording.
 *
 * Past the retention period (migration 093): a pending call already
 * older than its workspace's period is marked `not_stored` the same
 * way, before any contact with the PBX, because the retention run that
 * follows would delete the copy at once. The age is the SQL rule's
 * ({@link retentionAgeFrom}); the PBX keeps its own copy. A period
 * nobody confirmed (retention_confirmed_at null) is none here, as it
 * is for the run.
 *
 * One download at a time: with the MP3 format the PBX serves one
 * recording download at once and answers 70651 to a second, so a busy
 * answer ends the run and the next run retries. Any other failure
 * counts in `calls.meta.recording_attempts`; the fifth marks the call
 * `failed`. The PBX's download URL lives 30 minutes and embeds a live
 * token: it is fetched here and never stored or logged.
 *
 * Announcement: the bilingual notice is configured on the PBX to play
 * before every recorded call (the design). The workspace's
 * `announcement_required` setting at fetch time is the basis, kept in
 * `calls.meta.announcement_basis`: `pbx_prompt` while required,
 * `not_required` while switched off. Only `pbx_prompt` marks the
 * recording (and the call) `announcement_played`: a recording fetched
 * while the notice was switched off is not known to be announced, so
 * pbx_recording_playable (089) holds it whenever the requirement is on.
 */

export const RECORDING_BUCKET = 'call-recordings';
export const MAX_RECORDING_ATTEMPTS = 5;
/** One recording, headers to last byte; a dripping PBX is cut off. */
const DOWNLOAD_TOTAL_MS = 120_000;

const DAY_MS = 86_400_000;

/**
 * Where a call's age starts for the retention period (ms): the later of
 * its start time as the PBX reported it and the CRM's own first record
 * of it (calls.created_at), so a wrong PBX clock cannot age a fresh
 * call. pbx_recording_age_from() (migration 093) is the SQL rule:
 * change both. Null when neither time reads.
 */
export function retentionAgeFrom(
  startedAt: unknown,
  createdAt: unknown
): number | null {
  const times = [startedAt, createdAt]
    .map((v) => (typeof v === 'string' ? Date.parse(v) : NaN))
    .filter(Number.isFinite);
  return times.length ? Math.max(...times) : null;
}

/**
 * The call is already older than a retention period of `days` (null:
 * none): pbx_expire_recordings' test, with days of 24 hours as in the
 * database's UTC. An unreadable age is not past: the fetch goes ahead
 * and the retention run decides.
 */
export function pastRetention(
  call: { started_at?: unknown; created_at?: unknown },
  days: number | null,
  nowMs: number
): boolean {
  if (days === null) return false;
  const from = retentionAgeFrom(call.started_at, call.created_at);
  return from !== null && from < nowMs - days * DAY_MS;
}

type Row = Record<string, unknown>;
type FetchFn = (url: string) => Promise<Response>;

export interface FetchRecordingsInput {
  db: SupabaseClient;
  limit?: number;
  now?: () => number;
  /** Stop starting downloads at this time (ms). */
  deadline?: number;
  fetch?: FetchFn;
  apiFor?: (db: SupabaseClient, connectionId: string) => Promise<PbxHandle>;
}

export interface RecordingsSummary {
  fetched: number;
  /** Failed this run (counted), of which `gaveUp` reached the cap. */
  failed: number;
  gaveUp: number;
  /** Left for later: connection backing off or unusable. */
  skipped: number;
  /** The PBX answered 70651: the run stopped there. */
  busy: boolean;
  /** Marked `not_stored`: the workspace paused storing recordings. */
  notStored: number;
  /** Marked `not_stored` undownloaded: already past the retention period. */
  pastRetention: number;
}

const CONTENT_TYPES: Record<string, string> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  gsm: 'audio/x-gsm',
};

function formatOf(file: string): string {
  const ext = /\.([a-z0-9]{2,4})$/i.exec(file)?.[1]?.toLowerCase();
  return ext && ext in CONTENT_TYPES ? ext : 'wav';
}

const message = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, 500);

/** Whether the first bytes are a recording's own: WAV, Ogg, MP3 (tagged, or
 *  a Layer II/III frame), MP4. Raw GSM has none. */
export function hasAudioSignature(bytes: Uint8Array): boolean {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const is = (at: number, tag: string) =>
    b.toString('latin1', at, at + tag.length) === tag;
  if (is(0, 'RIFF') && is(8, 'WAVE')) return true;
  if (is(0, 'OggS') || is(0, 'ID3') || is(4, 'ftyp')) return true;
  if (b.length < 4 || b[0] !== 0xff || (b[1] & 0xe0) !== 0xe0) return false;
  const version = (b[1] >> 3) & 3;
  const layer = (b[1] >> 1) & 3;
  const reserved = version === 1 || b[2] >> 4 === 15 || ((b[2] >> 2) & 3) === 3;
  return (layer === 1 || layer === 2) && !reserved;
}

/**
 * The recording. Its own first bytes outrank the content type (a PBX may
 * serve a .wav as text/plain). Otherwise JSON is the PBX's error envelope,
 * and a page or a text answer is never stored as a recording.
 */
async function download(fetchFn: FetchFn, url: string): Promise<Uint8Array> {
  const res = await fetchFn(url);
  if (!res.ok) throw new Error(`recording download answered ${res.status}`);
  const type = (res.headers.get('content-type') ?? '').toLowerCase();
  const bytes = await readCapped(res, PBX_AUDIO_MAX_BYTES);
  if (hasAudioSignature(bytes)) return bytes;
  if (type.includes('json')) {
    let body: Row | null = null;
    try {
      if (bytes.byteLength <= PBX_API_MAX_BYTES)
        body = JSON.parse(bytes.toString('utf8')) as Row | null;
    } catch {
      // Not the envelope either: refused below as not audio.
    }
    const errcode = Number(body?.errcode);
    throw new YeastarError({
      endpoint: 'recording file',
      errcode: Number.isInteger(errcode) ? errcode : null,
      errmsg: String(body?.errmsg ?? 'not audio'),
    });
  }
  // A text/* type, or any type that names html or xml.
  if (type.startsWith('text/') || /html|xml/.test(type))
    throw new Error(`recording download answered ${type.slice(0, 60)}`);
  return bytes;
}

/** Tries at writing a call whose row keeps changing underneath. */
const WRITE_ATTEMPTS = 3;

/**
 * Writes a still-pending call, its meta built on the row as it is now: a
 * download takes seconds, and a call end may add a leg to meta meanwhile.
 * Compare-and-set on updated_at (calls_guard stamps it on every write); a
 * lost race reads again. A call no longer pending is left alone, and so
 * is one given a longer leg's recording meanwhile (writeCallEnd): what
 * this run did was about another file, and the next run fetches the new
 * one. False: left alone.
 */
async function writePending(
  db: SupabaseClient,
  call: Row,
  patch: (meta: Row) => Row
): Promise<boolean> {
  const file = call.recording_file ?? null;
  let seen: Row | null = call;
  for (let attempt = 0; attempt < WRITE_ATTEMPTS && seen; attempt++) {
    const upd = await db
      .from('calls')
      .update(patch((seen.meta ?? {}) as Row))
      .eq('id', String(call.id))
      .eq('recording_state', 'pending')
      .eq('updated_at', seen.updated_at)
      .select('id');
    if (upd.error) throw new Error(`calls update: ${upd.error.message}`);
    if (((upd.data ?? []) as unknown[]).length) return true;
    const again = await db
      .from('calls')
      .select('meta, updated_at, recording_file')
      .eq('id', String(call.id))
      .eq('recording_state', 'pending')
      .maybeSingle();
    if (again.error) throw new Error(`calls read: ${again.error.message}`);
    seen = again.data as Row | null;
    if (seen && (seen.recording_file ?? null) !== file) return false;
  }
  if (seen) throw new Error(`calls write lost ${WRITE_ATTEMPTS} races`);
  return false;
}

function isTimeout(err: unknown): boolean {
  for (let e: unknown = err, i = 0; e && i < 4; i++) {
    const { name, code } = e as { name?: unknown; code?: unknown };
    if (name === 'TimeoutError' || name === 'AbortError') return true;
    if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

/** Pages read to find the connections that wait. */
const MAX_FAIR_PAGES = 10;

/**
 * The recordings to fetch this time, one per PBX in turn. The queue is
 * every workspace's: the oldest `limit` rows may all be one PBX's, so the
 * next page leaves out the connections already seen. A PBX that cannot be
 * reached then costs only its own turn.
 */
async function fairPending(db: SupabaseClient, limit: number): Promise<Row[]> {
  const byConnection = new Map<string, Row[]>();
  for (let page = 0; page < MAX_FAIR_PAGES; page++) {
    let q = db
      .from('calls')
      .select(
        'id, account_id, connection_id, recording_file, meta, started_at, created_at, updated_at'
      )
      .eq('recording_state', 'pending');
    const seen = [...byConnection.keys()].filter(Boolean);
    if (seen.length > 0) {
      q = q.not('connection_id', 'in', `(${seen.join(',')})`);
    }
    const { data, error } = await q
      .order('updated_at', { ascending: true })
      .limit(limit);
    if (error) throw new Error(`calls read failed: ${error.message}`);
    const rows = (data ?? []) as Row[];
    const before = byConnection.size;
    for (const row of rows) {
      const key = row.connection_id ? String(row.connection_id) : '';
      const list = byConnection.get(key);
      if (!list) byConnection.set(key, [row]);
      else if (list.length < limit && !list.some((r) => r.id === row.id)) {
        list.push(row);
      }
    }
    if (rows.length < limit || byConnection.size === before) break;
  }
  const out: Row[] = [];
  for (let turn = 0; turn < limit; turn++) {
    for (const list of byConnection.values()) {
      if (list[turn]) out.push(list[turn]);
    }
  }
  return out;
}

export async function fetchPendingRecordings(
  input: FetchRecordingsInput
): Promise<RecordingsSummary> {
  const { db, limit = 20, now = Date.now, deadline } = input;
  const fetchFn =
    input.fetch ??
    ((url: string) => pbxFetch(url, {}, { totalMs: DOWNLOAD_TOTAL_MS }));
  const apiFor = input.apiFor ?? ((d, id) => pbxApiFor(d, id, { now }));
  const summary: RecordingsSummary = {
    fetched: 0,
    failed: 0,
    gaveUp: 0,
    skipped: 0,
    busy: false,
    notStored: 0,
    pastRetention: 0,
  };

  const waiting = await fairPending(db, limit);

  const handles = new Map<string, PbxHandle | null>();
  const required = new Map<string, boolean>();
  const storing = new Map<
    string,
    { store: boolean; retentionDays: number | null }
  >();

  async function handleFor(connectionId: string): Promise<PbxHandle | null> {
    if (!handles.has(connectionId)) {
      try {
        handles.set(connectionId, await apiFor(db, connectionId));
      } catch (err) {
        if (!(err instanceof PbxConnectionError)) throw err;
        console.warn(`[pbx] recordings: ${connectionId}: ${err.code}`);
        handles.set(connectionId, null);
      }
    }
    return handles.get(connectionId) ?? null;
  }

  async function announcementRequired(accountId: string): Promise<boolean> {
    if (!required.has(accountId)) {
      const s = await db
        .from('pbx_settings')
        .select('announcement_required')
        .eq('account_id', accountId)
        .maybeSingle();
      if (s.error) throw new Error(`pbx_settings read: ${s.error.message}`);
      const v = (s.data as Row | null)?.announcement_required;
      required.set(accountId, v !== false);
    }
    return required.get(accountId)!;
  }

  /**
   * pbx_settings.store_recordings (090) and retention_days (093), the
   * period only once confirmed; no row stores and keeps.
   */
  async function storage(accountId: string) {
    if (!storing.has(accountId)) {
      const s = await db
        .from('pbx_settings')
        .select('store_recordings, retention_days, retention_confirmed_at')
        .eq('account_id', accountId)
        .maybeSingle();
      if (s.error) throw new Error(`pbx_settings read: ${s.error.message}`);
      const row = s.data as Row | null;
      const days = row?.retention_days;
      storing.set(accountId, {
        store: row?.store_recordings !== false,
        retentionDays:
          typeof days === 'number' && days > 0 && row?.retention_confirmed_at
            ? days
            : null,
      });
    }
    return storing.get(accountId)!;
  }

  // Rows of a PBX that is set aside cost nothing, so they are not counted.
  let tried = 0;
  for (const call of waiting) {
    if (deadline !== undefined && now() >= deadline) break;
    if (tried >= limit) break;
    const callId = String(call.id);
    const accountId = String(call.account_id);
    const file =
      typeof call.recording_file === 'string' ? call.recording_file : '';
    try {
      // Paused, or already past the retention period: settle the call
      // without contacting the PBX.
      const kept = await storage(accountId);
      const tooOld =
        kept.store && pastRetention(call, kept.retentionDays, now());
      if (!kept.store || tooOld) {
        const skip = await db
          .from('calls')
          .update({ recording_state: 'not_stored' })
          .eq('id', callId)
          .eq('recording_state', 'pending');
        if (skip.error) throw new Error(`calls update: ${skip.error.message}`);
        if (tooOld) summary.pastRetention++;
        else summary.notStored++;
        continue;
      }
      if (!call.connection_id) throw new Error('the call has no PBX');
      if (!file) throw new Error('no recording file name');
      const handle = await handleFor(String(call.connection_id));
      if (!handle) {
        summary.skipped++;
        continue;
      }
      tried++;
      const url = await handle.api.recordingDownloadUrl({ file });
      const bytes = await download(fetchFn, url);
      const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
      const format = formatOf(file);
      const storagePath = `account-${accountId}/calls/${callId}.${format}`;
      const up = await db.storage
        .from(RECORDING_BUCKET)
        .upload(storagePath, bytes, {
          contentType: safeStoredMime(CONTENT_TYPES[format]),
          upsert: true,
        });
      if (up.error) throw new Error(`upload failed: ${up.error.message}`);
      const basis = (await announcementRequired(accountId))
        ? 'pbx_prompt'
        : 'not_required';
      const announced = basis === 'pbx_prompt';
      const rec = await db.from('call_recordings').upsert(
        {
          call_id: callId,
          account_id: accountId,
          storage_path: storagePath,
          sha256,
          bytes: bytes.byteLength,
          format,
          fetched_at: new Date(now()).toISOString(),
          announcement_played: announced,
        },
        { onConflict: 'call_id' }
      );
      if (rec.error) throw new Error(`call_recordings: ${rec.error.message}`);
      const stored = await writePending(db, call, (meta) => ({
        recording_state: 'fetched',
        announcement_played: announced,
        meta: { ...meta, announcement_basis: basis },
      }));
      if (stored) summary.fetched++;
    } catch (err) {
      if (err instanceof YeastarError && err.isRecordingDownloadBusy) {
        // That PBX only: another workspace's is not kept waiting by it.
        summary.busy = true;
        handles.set(String(call.connection_id), null);
        continue;
      }
      if (isTimeout(err)) {
        // Not answering: its other recordings would each wait as long.
        handles.set(String(call.connection_id), null);
      }
      if (
        err instanceof YeastarError &&
        (err.isAuthFailure || err.isIpBlocked)
      ) {
        // The connection's problem, not this recording's: no attempt spent.
        handles.set(String(call.connection_id), null);
        summary.skipped++;
        continue;
      }
      let gaveUp = false;
      summary.failed++;
      console.warn(
        `[pbx] recording of call ${logText(callId)}: ${logText(message(err))}`
      );
      try {
        await writePending(db, call, (meta) => {
          const attempts = Number(meta.recording_attempts ?? 0) + 1;
          gaveUp = attempts >= MAX_RECORDING_ATTEMPTS;
          return {
            ...(gaveUp ? { recording_state: 'failed' } : {}),
            meta: {
              ...meta,
              recording_attempts: attempts,
              recording_error: message(err),
            },
          };
        });
      } catch (markErr) {
        console.error(`[pbx] call ${callId}: ${message(markErr)}`);
      }
      if (gaveUp) summary.gaveUp++;
    }
  }
  return summary;
}
