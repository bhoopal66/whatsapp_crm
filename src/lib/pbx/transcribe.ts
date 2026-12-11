// ============================================================
// Call transcripts (migration 357, docs/call-transcripts.md): the
// speech-to-text service and the cron step that feeds it.
//
// The service is one the operator runs: any OpenAI-compatible
// `POST <base>/v1/audio/transcriptions` (a Whisper server such as
// faster-whisper behind speaches, or another open model served the same
// way). It is configured by environment, not per workspace:
//   CALL_TRANSCRIBE_URL      its base, https (http only on loopback or a
//                            private network address)
//   CALL_TRANSCRIBE_MODEL    the model name it serves (default whisper-1)
//   CALL_TRANSCRIBE_API_KEY  optional bearer key
// Each workspace then switches transcripts on (pbx_settings, 357).
//
// Pointed at OpenAI itself, audio leaves the operator's own servers, so
// that destination passes the workspace's AI transfer rule
// (assertAiTransfer) like every other AI call.
//
// Never logged: the audio, the text, the service's error body (it may
// echo the words), or a recording's storage path with its call.
//
// A call sent to OpenAI is billed to the operator's key, so it records
// one ai_usage_log row (mode 'call_transcribe', migration 369) with its
// cost from TRANSCRIBE_PRICES. The operator's own service is not an AI
// provider and records nothing.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { AiError, type AiUsage } from '@/lib/ai/types';
import { logAiUsage, logFailedAiUsage } from '@/lib/ai/usage';
import { assertAiTransfer } from '@/lib/privacy/ai-transfer';

import { RECORDING_BUCKET } from './recordings';

export interface TranscribeConfig {
  /** The service's origin and base path, no trailing slash. */
  baseUrl: string;
  model: string;
  apiKey: string | null;
  /** Where the audio goes: the operator's own service, or OpenAI. */
  destination: 'own' | 'openai';
}

export const TRANSCRIPT_PURPOSE = 'call_transcript';
/** Audio over this is not sent (most servers cap an upload at 25 MB). */
export const TRANSCRIBE_MAX_BYTES = 25 * 1024 * 1024;
/** Tries per recording before it is left as failed. */
export const TRANSCRIBE_MAX_ATTEMPTS = 3;
/** The most call_transcripts.attempts can hold (its CHECK, 357). */
const ATTEMPTS_COLUMN_MAX = 10;
/** Only recordings fetched this recently are transcribed. */
export const TRANSCRIBE_WINDOW_DAYS = 14;
/**
 * Untranscribed recordings are read this many at a time, oldest first,
 * and at most this many pages a run: a long run of recordings playback
 * refuses (held, no announcement, a bank number) is paged past, but one
 * run never checks more than PAGE_SIZE x MAX_PAGES of them.
 */
export const TRANSCRIBE_PAGE_SIZE = 50;
export const TRANSCRIBE_MAX_PAGES = 10;
export const TRANSCRIPT_MAX_CHARS = 200_000;

const PRIVATE_HOST =
  /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|[a-z0-9-]+)$/i;

/** The service as configured, or null while transcripts cannot run. */
export function readTranscribeConfig(
  env: Record<string, string | undefined>
): TranscribeConfig | null {
  const raw = env.CALL_TRANSCRIBE_URL?.trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash) return null;
  // Plain http only inside the operator's own network: a bare host name
  // (a container), loopback or a private address.
  const ok =
    url.protocol === 'https:' ||
    (url.protocol === 'http:' && PRIVATE_HOST.test(url.hostname));
  if (!ok) return null;
  const model = env.CALL_TRANSCRIBE_MODEL?.trim() || 'whisper-1';
  if (model.length > 100) return null;
  return {
    baseUrl: `${url.origin}${url.pathname.replace(/\/+$/, '')}`,
    model,
    apiKey: env.CALL_TRANSCRIBE_API_KEY?.trim() || null,
    destination: url.hostname === 'api.openai.com' ? 'openai' : 'own',
  };
}

/**
 * Whether the service is on this machine or the operator's own network
 * (loopback, a private address, a container's bare name). Automatic call
 * reviews (413) send recordings nowhere else: they were switched on with
 * the promise that the audio stays in house, and `destination` 'own' is
 * any service but OpenAI, another company's included.
 */
export function staysInHouse(cfg: TranscribeConfig): boolean {
  return PRIVATE_HOST.test(new URL(cfg.baseUrl).hostname);
}

export type TranscribeResult =
  | {
      ok: true;
      text: string;
      language: string | null;
      usage?: TranscribeUsage;
    }
  | {
      ok: false;
      code: TranscribeFailure;
      retry: boolean;
      /** It broke off after the 200, which 'timeout' doesn't tell. */
      answered?: true;
      usage?: TranscribeUsage;
    };

/** What the service said the call used, when it said anything: the
 *  audio's length (whisper-1's `duration`, or `usage.seconds`) and the
 *  tokens (the gpt-4o transcribe models' `usage`). */
export interface TranscribeUsage {
  seconds: number | null;
  tokens: AiUsage | null;
}

/**
 * OpenAI's list price per audio minute, in USD (as published
 * 2026-11-30). A model not here (a dated snapshot, a new release) logs
 * cost 0: the call is still counted, just not priced.
 */
// Per-minute models only: the gpt-4o transcribe models report tokens, not
// seconds, so a per-minute price could never apply to them (they count $0).
export const TRANSCRIBE_PRICES: Readonly<Record<string, number>> = {
  'whisper-1': 0.006,
};

/** USD for `seconds` of audio on `model`, to the micro-dollar. 0 for an
 *  unknown model or when the service did not say how long the audio was. */
export function transcribeCostUsd(
  model: string,
  seconds: number | null
): number {
  const perMinute = TRANSCRIBE_PRICES[model];
  if (perMinute === undefined || seconds === null) return 0;
  return Math.round((seconds / 60) * perMinute * 1e6) / 1e6;
}

function readUsage(body: unknown): TranscribeUsage | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const b = body as { duration?: unknown; usage?: unknown };
  const u = (b.usage && typeof b.usage === 'object' ? b.usage : {}) as {
    type?: unknown;
    seconds?: unknown;
    input_tokens?: unknown;
    output_tokens?: unknown;
    total_tokens?: unknown;
  };
  const num = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
  const seconds =
    num(b.duration) ?? (u.type === 'duration' ? num(u.seconds) : null);
  const total = u.type === 'tokens' ? num(u.total_tokens) : null;
  const tokens =
    total === null
      ? null
      : {
          promptTokens: num(u.input_tokens) ?? 0,
          completionTokens: num(u.output_tokens) ?? 0,
          totalTokens: total,
        };
  return seconds === null && tokens === null ? undefined : { seconds, tokens };
}

export type TranscribeFailure =
  | 'unreachable'
  /** The connection broke off before an answer. */
  | 'cut_off'
  | 'refused'
  | 'unavailable'
  | 'rejected'
  | 'timeout'
  /** The caller gave up: the app is restarting. */
  | 'stopped'
  | 'empty'
  | 'bad_answer'
  | 'too_large'
  | 'transfer_refused';

/** ISO 639 names some servers answer with, for the two we expect. */
const LANGUAGE_NAMES: Record<string, string> = {
  arabic: 'ar',
  english: 'en',
};

export function normaliseLanguage(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  if (LANGUAGE_NAMES[s]) return LANGUAGE_NAMES[s];
  return /^[a-z]{2,3}$/.test(s) ? s : null;
}

/** The text a call reads as: whitespace tidied, capped. */
export function tidyTranscript(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, TRANSCRIPT_MAX_CHARS);
}

const withTimeout = (ms: number, signal?: AbortSignal): AbortSignal =>
  signal
    ? AbortSignal.any([AbortSignal.timeout(ms), signal])
    : AbortSignal.timeout(ms);

/**
 * Whether the service answers at all, whatever it says. While a container
 * is starting, Docker takes a connection to its port and resets it, which
 * looks the same as a service that breaks down over a recording. Asked
 * first, a connection that breaks off is the recording's doing.
 */
export async function serviceAnswers(
  cfg: TranscribeConfig,
  opts: { fetcher?: typeof fetch; signal?: AbortSignal } = {}
): Promise<boolean> {
  try {
    const res = await (opts.fetcher ?? fetch)(`${cfg.baseUrl}/healthz`, {
      redirect: 'manual',
      signal: withTimeout(10_000, opts.signal),
    });
    await res.body?.cancel();
    return true;
  } catch {
    return false;
  }
}

/** What is behind fetch's "fetch failed", in Node's words. */
const causeCode = (err: unknown): unknown =>
  (err as { cause?: { code?: unknown } } | null)?.cause?.code;

/** An open connection that broke off. */
const BROKE_OFF: ReadonlySet<unknown> = new Set([
  'ECONNRESET',
  'EPIPE',
  'UND_ERR_SOCKET',
]);

/** Node gives up by itself after five minutes without a byte. */
const WENT_SILENT: ReadonlySet<unknown> = new Set([
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

/** Sends one recording's audio to the service. Never throws. */
export async function transcribeAudio(
  cfg: TranscribeConfig,
  audio: Uint8Array,
  fileName: string,
  opts: { timeoutMs: number; fetcher?: typeof fetch; signal?: AbortSignal }
): Promise<TranscribeResult> {
  if (audio.byteLength > TRANSCRIBE_MAX_BYTES)
    return { ok: false, code: 'too_large', retry: false };
  const noAnswer = (err: unknown, otherwise: TranscribeFailure) => ({
    ok: false as const,
    code: opts.signal?.aborted
      ? 'stopped'
      : (err instanceof Error &&
            (err.name === 'TimeoutError' || err.name === 'AbortError')) ||
          WENT_SILENT.has(causeCode(err))
        ? 'timeout'
        : otherwise,
    retry: true,
  });
  const form = new FormData();
  form.set(
    'file',
    new Blob([audio as BlobPart], { type: mimeOf(fileName) }),
    fileName
  );
  form.set('model', cfg.model);
  form.set('response_format', 'verbose_json');
  const headers = new Headers();
  if (cfg.apiKey) headers.set('authorization', `Bearer ${cfg.apiKey}`);
  let res: Response;
  try {
    res = await (opts.fetcher ?? fetch)(
      `${cfg.baseUrl}/v1/audio/transcriptions`,
      {
        method: 'POST',
        body: form,
        headers,
        redirect: 'error',
        signal: withTimeout(opts.timeoutMs, opts.signal),
      }
    );
  } catch (err) {
    return noAnswer(
      err,
      BROKE_OFF.has(causeCode(err)) ? 'cut_off' : 'unreachable'
    );
  }
  if (res.status === 401 || res.status === 403)
    return { ok: false, code: 'refused', retry: false };
  if (res.status === 413) return { ok: false, code: 'too_large', retry: false };
  // Our speech server's "not configured", "still loading" or "busy": it
  // says nothing about the recording.
  if (res.status === 503)
    return { ok: false, code: 'unavailable', retry: true };
  if (!res.ok)
    return {
      ok: false,
      code: 'rejected',
      retry: res.status >= 500 || res.status === 429,
    };
  let body: { text?: unknown; language?: unknown; error?: unknown } | null;
  try {
    body = (await res.json()) as typeof body;
  } catch (err) {
    return { ...noAnswer(err, 'bad_answer'), answered: true };
  }
  // Our speech server answers 200 after a few seconds, finished or not: what
  // it would have said with a 422 comes in the body.
  if (body?.error === 'unreadable_audio')
    return { ok: false, code: 'rejected', retry: false };
  const usage = readUsage(body);
  if (!body || typeof body.text !== 'string')
    return {
      ok: false,
      code: 'bad_answer',
      retry: true,
      ...(usage && { usage }),
    };
  const text = tidyTranscript(body.text);
  if (!text)
    return { ok: false, code: 'empty', retry: false, ...(usage && { usage }) };
  return {
    ok: true,
    text,
    language: normaliseLanguage(body.language),
    ...(usage && { usage }),
  };
}

/** The failures the service answered 200 for: billed all the same. */
const BILLED_FAILURES: ReadonlySet<TranscribeFailure> = new Set([
  'bad_answer',
  'empty',
]);

/**
 * The one ai_usage_log outcome of a call sent to OpenAI: a success is a
 * row with its cost; a failure goes through logFailedAiUsage, which
 * writes a row only when OpenAI billed it (it answered 200 with nothing
 * usable), as for every other AI caller. Never throws.
 */
async function logTranscribeUsage(
  db: SupabaseClient,
  cfg: TranscribeConfig,
  accountId: string,
  result: TranscribeResult
): Promise<void> {
  const args = {
    accountId,
    conversationId: null,
    mode: 'call_transcribe' as const,
    provider: 'openai' as const,
    model: cfg.model,
    costUsd: transcribeCostUsd(cfg.model, result.usage?.seconds ?? null),
  };
  // Billed by the minute: a call with no token count is still a row.
  const usage = result.usage?.tokens ?? {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
  };
  if (result.ok) {
    await logAiUsage(db, { ...args, usage });
    return;
  }
  const billed = result.answered || BILLED_FAILURES.has(result.code);
  await logFailedAiUsage(
    () => db,
    new AiError(`transcription failed: ${result.code}`, {
      code: result.code,
      usage: billed ? usage : null,
    }),
    args
  );
}

function mimeOf(name: string): string {
  const ext = name.toLowerCase().split('.').pop();
  return ext === 'mp3'
    ? 'audio/mpeg'
    : ext === 'wav'
      ? 'audio/wav'
      : ext === 'ogg'
        ? 'audio/ogg'
        : 'application/octet-stream';
}

// ---------- The cron step ----------

export interface Candidate {
  callId: string;
  accountId: string;
  storagePath: string;
  bytes: number | null;
  attempts: number;
  /** It already has a call_transcripts row (a retry, not a new one). */
  hasRow: boolean;
}

export interface TranscriptsSummary {
  done: number;
  failed: number;
  skipped: number;
  /** Why the step did nothing at all, if it did nothing. */
  idle?: 'not_configured' | 'none_due';
}

interface RecordingRow {
  call_id: string;
  account_id: string;
  storage_path: string;
  bytes: number | null;
  fetched_at: string;
}

interface TranscriptRow {
  call_id: string;
  status: string;
  attempts: number;
  updated_at: string;
}

/**
 * Which recordings are due, oldest first: no transcript yet, or a failed
 * one with tries left whose last try is over an hour old. A 'working'
 * row over 30 minutes old was interrupted and counts as failed.
 */
export function dueCandidates(
  recordings: readonly RecordingRow[],
  transcripts: readonly TranscriptRow[],
  nowMs: number
): Candidate[] {
  const byCall = new Map(transcripts.map((t) => [t.call_id, t]));
  const out: Candidate[] = [];
  for (const r of [...recordings].sort((a, b) =>
    a.fetched_at.localeCompare(b.fetched_at)
  )) {
    const t = byCall.get(r.call_id);
    if (t) {
      if (t.status === 'done') continue;
      if (t.attempts >= TRANSCRIBE_MAX_ATTEMPTS) continue;
      const age = nowMs - new Date(t.updated_at).getTime();
      const stuck = t.status === 'working' && age > 30 * 60_000;
      const retry = t.status === 'failed' && age > 60 * 60_000;
      if (!stuck && !retry) continue;
    }
    out.push({
      callId: r.call_id,
      accountId: r.account_id,
      storagePath: r.storage_path,
      bytes: r.bytes,
      attempts: t?.attempts ?? 0,
      hasRow: t !== undefined,
    });
  }
  return out;
}

type RecordingToTranscribe = Pick<
  Candidate,
  'callId' | 'accountId' | 'storagePath' | 'bytes' | 'attempts'
>;

export type TranscribeRecordingResult =
  | { ok: true }
  | {
      ok: false;
      code: TranscribeFailure | 'no_audio' | 'gone';
      retry: boolean;
    };

/**
 * Writes one recording down: claims its call_transcripts row, sends the
 * audio, and saves the text or the failure's code. The caller has checked
 * that the recording may be played. Shared by the phone system's step and
 * the automatic call reviews (413).
 *
 * 'gone': the row could not be claimed and nothing was sent. `retry` is
 * false when the recording was erased this moment, true when the database
 * refused for any other reason, which says nothing about the recording.
 * Throws when the outcome cannot be saved.
 */
export async function transcribeRecording(
  db: SupabaseClient,
  cfg: TranscribeConfig,
  c: RecordingToTranscribe,
  opts: {
    /** Asked just before sending: the download has used some of the time. */
    timeoutMs: () => number;
    fetcher?: typeof fetch;
    /** Gives up on Storage and the service once aborted ('stopped'). */
    signal?: AbortSignal;
    transferCheck?: Parameters<typeof assertAiTransfer>[4];
  }
): Promise<TranscribeRecordingResult> {
  // Claim it: the attempt counts before anything is sent.
  const { error: claimError } = await db.from('call_transcripts').upsert(
    {
      call_id: c.callId,
      account_id: c.accountId,
      status: 'working',
      body: null,
      attempts: nextAttempt(c),
      error: null,
      model: cfg.model,
    },
    { onConflict: 'call_id' }
  );
  // A recording erased this moment takes its row's parent.
  if (claimError)
    return { ok: false, code: 'gone', retry: claimError.code !== '23503' };

  if (cfg.destination === 'openai') {
    try {
      await assertAiTransfer(
        { accountId: c.accountId, provider: 'openai' },
        TRANSCRIPT_PURPOSE,
        cfg.model,
        c.bytes ?? 0,
        opts.transferCheck
      );
    } catch (err) {
      if (!(err instanceof AiError)) throw err;
      await settle(db, c, {
        status: 'failed',
        error: 'transfer_refused',
        final: true,
      });
      return { ok: false, code: 'transfer_refused', retry: false };
    }
  }

  const blob = await fetchAudio(db, c.storagePath, opts.signal);
  if (!blob) {
    const code = opts.signal?.aborted ? 'stopped' : 'no_audio';
    await settle(db, c, { status: 'failed', error: code });
    return { ok: false, code, retry: true };
  }
  const audio = new Uint8Array(await blob.arrayBuffer());
  const name = c.storagePath.split('/').pop() || 'recording.mp3';
  const result = await transcribeAudio(cfg, audio, name, {
    timeoutMs: opts.timeoutMs(),
    fetcher: opts.fetcher,
    signal: opts.signal,
  });
  if (cfg.destination === 'openai')
    await logTranscribeUsage(db, cfg, c.accountId, result);
  if (!result.ok) {
    await settle(db, c, {
      status: 'failed',
      error: result.code,
      final: !result.retry,
    });
    return { ok: false, code: result.code, retry: result.retry };
  }
  const { error: saveError } = await db
    .from('call_transcripts')
    .update({
      status: 'done',
      body: result.text,
      language: result.language,
      error: null,
    })
    .eq('call_id', c.callId)
    .eq('account_id', c.accountId);
  if (saveError)
    throw new Error(`call_transcripts save failed: ${saveError.message}`);
  return { ok: true };
}

/** Null when Storage does not hand it over. */
async function fetchAudio(
  db: SupabaseClient,
  path: string,
  signal: AbortSignal | undefined
): Promise<Blob | null> {
  try {
    const { data } = await db.storage
      .from(RECORDING_BUCKET)
      .download(path, {}, { signal });
    return data;
  } catch {
    // Storage's client throws when the file itself breaks off.
    return null;
  }
}

/**
 * This try's number, as the column can hold it: the automatic reviews try
 * a call again for as long as the speech service is down.
 */
function nextAttempt(c: Pick<Candidate, 'attempts'>): number {
  return Math.min(ATTEMPTS_COLUMN_MAX, Math.max(1, c.attempts + 1));
}

/**
 * The phone system cron's `transcripts` step: at most one recording per
 * run (a transcription takes tens of seconds), and none once the run's
 * budget is nearly spent. A failure is a short code on the row, never
 * the service's text; nothing here throws for one recording.
 */
export async function transcribePendingRecordings(input: {
  db: SupabaseClient;
  now?: () => number;
  deadline: number;
  env?: Record<string, string | undefined>;
  fetcher?: typeof fetch;
  transferCheck?: Parameters<typeof assertAiTransfer>[4];
}): Promise<TranscriptsSummary> {
  const { db, now = Date.now, deadline } = input;
  const summary: TranscriptsSummary = { done: 0, failed: 0, skipped: 0 };
  const cfg = readTranscribeConfig(input.env ?? process.env);
  if (!cfg) return { ...summary, idle: 'not_configured' };

  const { data: on, error: onError } = await db
    .from('pbx_settings')
    .select('account_id')
    .eq('transcripts_enabled', true);
  // Before 357 the column is missing: nothing is switched on.
  if (onError) return { ...summary, idle: 'none_due' };
  const accounts = (on ?? []).map(
    (r) => (r as { account_id: string }).account_id
  );
  if (accounts.length === 0) return { ...summary, idle: 'none_due' };

  const since = new Date(
    now() - TRANSCRIBE_WINDOW_DAYS * 86_400_000
  ).toISOString();
  const RECORDING_COLUMNS =
    'call_id, account_id, storage_path, bytes, fetched_at';

  // A settled transcript (done, or out of tries) never comes back into a
  // read: a 50-row read that kept them once filled up with finished
  // recordings and stopped every newer call from being transcribed.
  // So the worker reads (1) unfinished transcripts with tries left, a
  // short list, and (2) recordings with no transcript yet, a page at a
  // time.
  //
  // The short list is oldest updated_at first, so a row that is never
  // written again sits at its front for good, and 50 of them once
  // stopped every newer failure from being retried. So every row read
  // is either worked on, or settled here: its recording erased or past
  // the window can never be transcribed (out of tries, 'gone' /
  // 'expired'), and one playback refuses now is rotated to the back
  // (rotate below). A round that settled rows reads again, at most
  // TRANSCRIBE_MAX_PAGES rounds a run.
  const sinceMs = Date.parse(since);
  const retryRows: TranscriptRow[] = [];
  const retryRecordings: RecordingRow[] = [];
  for (let round = 0; round < TRANSCRIBE_MAX_PAGES; round++) {
    const { data: open, error: openError } = await db
      .from('call_transcripts')
      .select('call_id, status, attempts, updated_at')
      .in('account_id', accounts)
      .neq('status', 'done')
      .lt('attempts', TRANSCRIBE_MAX_ATTEMPTS)
      .order('updated_at', { ascending: true })
      .limit(TRANSCRIBE_PAGE_SIZE);
    if (openError)
      throw new Error(`call_transcripts read failed: ${openError.message}`);
    const rows = (open ?? []) as TranscriptRow[];
    if (rows.length === 0) break;
    const { data: recs, error: recError } = await db
      .from('call_recordings')
      .select(`${RECORDING_COLUMNS}, erased_at`)
      .in(
        'call_id',
        rows.map((t) => t.call_id)
      );
    if (recError)
      throw new Error(`call_recordings read failed: ${recError.message}`);
    const byCall = new Map(
      ((recs ?? []) as Array<RecordingRow & { erased_at: string | null }>).map(
        (r) => [r.call_id, r]
      )
    );
    const gone: string[] = [];
    const expired: string[] = [];
    for (const t of rows) {
      const r = byCall.get(t.call_id);
      if (!r || r.erased_at !== null) gone.push(t.call_id);
      else if (Date.parse(r.fetched_at) < sinceMs) expired.push(t.call_id);
      // A later round reads the live rows at the front again.
      else if (!retryRows.some((x) => x.call_id === t.call_id)) {
        retryRows.push(t);
        retryRecordings.push(r);
      }
    }
    await finishForGood(db, gone, 'gone');
    await finishForGood(db, expired, 'expired');
    summary.failed += gone.length + expired.length;
    if (gone.length + expired.length === 0) break;
    if (rows.length < TRANSCRIBE_PAGE_SIZE) break;
  }

  // Fresh recordings given a row this run: they leave the no-transcript
  // read, so its next page starts that many rows earlier.
  let leftFresh = 0;

  /**
   * Works down one page of due recordings: 'stop' once one has been
   * sent for transcription (one per run) or the run is nearly out of
   * time, 'next' when the page ran out without either.
   */
  const tryCandidates = async (due: Candidate[]): Promise<'stop' | 'next'> => {
    for (const c of due) {
      // Leave room: one transcription can take most of a minute.
      const left = deadline - now();
      if (left < 20_000) return 'stop';
      // The same rule as playback: held, erased or a bank number is skipped.
      const { data: playable, error: pError } = await db.rpc(
        'pbx_recording_playable',
        { p_call_id: c.callId }
      );
      if (pError)
        throw new Error(`pbx_recording_playable failed: ${pError.message}`);
      if (playable !== true) {
        // It may play later (a hold lifted): not settled, but sent to
        // the back of the retry list, so it neither blocks the list's
        // front nor is checked again by every run's no-transcript read.
        await rotate(db, c);
        if (!c.hasRow) leftFresh += 1;
        summary.skipped += 1;
        continue;
      }
      if (c.bytes !== null && c.bytes > TRANSCRIBE_MAX_BYTES) {
        await settle(db, c, {
          status: 'failed',
          error: 'too_large',
          final: true,
        });
        if (!c.hasRow) leftFresh += 1;
        summary.failed += 1;
        continue;
      }
      const result = await transcribeRecording(db, cfg, c, {
        timeoutMs: () =>
          Math.max(10_000, Math.min(deadline - now() - 5_000, 120_000)),
        fetcher: input.fetcher,
        transferCheck: input.transferCheck,
      });
      if (!result.ok && result.code === 'gone') {
        summary.skipped += 1;
        continue;
      }
      if (result.ok) summary.done += 1;
      else summary.failed += 1;
      // Nothing was sent for these two, so the run still has its one.
      if (
        !result.ok &&
        (result.code === 'transfer_refused' || result.code === 'no_audio')
      )
        continue;
      // One per run.
      return 'stop';
    }
    return 'next';
  };

  const seen = new Set<string>();
  let finished = false;
  let from = 0;
  for (let page = 0; page < TRANSCRIBE_MAX_PAGES && !finished; page++) {
    // No transcript row at all (an anti-join on the 1:1 embed).
    const { data: recs, error: recError } = await db
      .from('call_recordings')
      .select(`${RECORDING_COLUMNS}, call_transcripts(call_id)`)
      .in('account_id', accounts)
      .is('erased_at', null)
      .gte('fetched_at', since)
      .is('call_transcripts', null)
      .order('fetched_at', { ascending: true })
      .order('call_id', { ascending: true })
      .range(from, from + TRANSCRIBE_PAGE_SIZE - 1);
    if (recError)
      throw new Error(`call_recordings read failed: ${recError.message}`);
    const fresh = (recs ?? []) as RecordingRow[];
    if (fresh.length < TRANSCRIBE_PAGE_SIZE) finished = true;
    const due = dueCandidates(
      page === 0 ? [...retryRecordings, ...fresh] : fresh,
      page === 0 ? retryRows : [],
      now()
    ).filter((c) => !seen.has(c.callId) && seen.add(c.callId));
    leftFresh = 0;
    if ((await tryCandidates(due)) === 'stop') finished = true;
    // A recording given a row on this page has left the read.
    from += fresh.length - leftFresh;
  }
  if (summary.done + summary.failed + summary.skipped === 0)
    summary.idle = 'none_due';
  return summary;
}

async function settle(
  db: SupabaseClient,
  c: Pick<Candidate, 'callId' | 'accountId' | 'attempts'>,
  s: { status: 'failed'; error: string; final?: boolean }
): Promise<void> {
  const row: Record<string, unknown> = {
    call_id: c.callId,
    account_id: c.accountId,
    status: s.status,
    body: null,
    error: s.error,
    attempts: s.final ? TRANSCRIBE_MAX_ATTEMPTS : nextAttempt(c),
  };
  const { error } = await db
    .from('call_transcripts')
    .upsert(row, { onConflict: 'call_id' });
  if (error && error.code !== '23503')
    throw new Error(`call_transcripts update failed: ${error.message}`);
}

/**
 * Transcripts whose recording can never be transcribed (erased, or
 * fetched before the window): failed and out of tries, so no read
 * brings them back.
 */
async function finishForGood(
  db: SupabaseClient,
  callIds: readonly string[],
  error: 'gone' | 'expired'
): Promise<void> {
  if (callIds.length === 0) return;
  const { error: upError } = await db
    .from('call_transcripts')
    .update({ status: 'failed', error, attempts: TRANSCRIBE_MAX_ATTEMPTS })
    .in('call_id', callIds)
    .neq('status', 'done');
  if (upError)
    throw new Error(`call_transcripts update failed: ${upError.message}`);
}

/**
 * A recording playback refuses now: its row (made for a new one) is a
 * failure with its tries untouched, and the update's updated_at stamp
 * (call_transcripts_stamp, 357) puts it at the back of the retry list,
 * to be checked again after an hour like any failure.
 */
async function rotate(db: SupabaseClient, c: Candidate): Promise<void> {
  if (c.hasRow) {
    const { error } = await db
      .from('call_transcripts')
      .update({ status: 'failed', error: 'unplayable' })
      .eq('call_id', c.callId)
      .eq('account_id', c.accountId)
      .neq('status', 'done');
    if (error)
      throw new Error(`call_transcripts update failed: ${error.message}`);
    return;
  }
  const { error } = await db.from('call_transcripts').upsert(
    {
      call_id: c.callId,
      account_id: c.accountId,
      status: 'failed',
      body: null,
      attempts: 0,
      error: 'unplayable',
    },
    { onConflict: 'call_id', ignoreDuplicates: true }
  );
  // A recording erased this moment takes its row's parent.
  if (error && error.code !== '23503')
    throw new Error(`call_transcripts update failed: ${error.message}`);
}
