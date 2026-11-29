/**
 * The CRM's client for a self-hosted Vexa server (open source, Apache-2.0;
 * https://github.com/Vexa-ai/vexa). Only the calls the note taker needs:
 *
 * - POST /bots                         send a bot to a Google Meet meeting
 * - GET  /transcripts/by-id/{id}       a meeting's transcript and status
 * - GET  /transcripts/google_meet/{code}   the same, by meeting code
 * - DELETE /bots/google_meet/{code}    take the bot out of the meeting
 * - GET  /bots/status                  a cheap call to test the connection
 *
 * Every call carries the workspace's key in `X-API-Key` and has its own
 * time limit. Errors come back as VexaError with a code the screens word;
 * the key and the response body are never logged or echoed.
 */
import { fromVexaStatus, type SessionStatus } from './status';
import { normalizeSegments, type TranscriptSegment } from './transcript';

export const VEXA_TIMEOUT_MS = 15_000;

export type VexaErrorCode =
  | 'unauthorized'
  | 'unreachable'
  | 'already_there'
  | 'no_transcription'
  | 'not_found'
  | 'bad_response'
  | 'failed';

export class VexaError extends Error {
  override readonly name = 'VexaError';
  constructor(
    readonly code: VexaErrorCode,
    readonly status: number | null = null
  ) {
    super(`vexa: ${code}${status ? ` (${status})` : ''}`);
  }
}

export interface VexaServer {
  /** e.g. https://vexa.example.com:18056; no trailing slash needed. */
  baseUrl: string;
  apiKey: string;
}

type Fetch = typeof fetch;

/** The server's base URL, trimmed and checked; null when unusable. */
export function vexaBaseUrl(raw: string | null | undefined): string | null {
  const s = (raw ?? '').trim().replace(/\/+$/, '');
  if (!s || s.length > 300) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (u.username || u.password || u.search || u.hash) return null;
    return s;
  } catch {
    return null;
  }
}

function errorFor(status: number): VexaError {
  if (status === 401 || status === 403)
    return new VexaError('unauthorized', status);
  if (status === 404) return new VexaError('not_found', status);
  if (status === 409) return new VexaError('already_there', status);
  // Vexa answers POST /bots 503 when no transcription service is set up.
  if (status === 503) return new VexaError('no_transcription', status);
  return new VexaError('failed', status);
}

async function call(
  server: VexaServer,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body: unknown,
  fetchImpl: Fetch
): Promise<unknown> {
  const base = vexaBaseUrl(server.baseUrl);
  if (!base) throw new VexaError('unreachable');
  let res: Response;
  try {
    res = await fetchImpl(`${base}${path}`, {
      method,
      headers: {
        'X-API-Key': server.apiKey,
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(VEXA_TIMEOUT_MS),
    });
  } catch {
    throw new VexaError('unreachable');
  }
  if (!res.ok) throw errorFor(res.status);
  if (res.status === 204) return null;
  try {
    return await res.json();
  } catch {
    throw new VexaError('bad_response', res.status);
  }
}

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};

const meetingId = (v: unknown): number | null =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null;

/** Sends a bot to the meeting; its Vexa meeting id and status when given. */
export async function sendBot(
  server: VexaServer,
  args: { code: string; botName: string; language?: string | null },
  fetchImpl: Fetch = fetch
): Promise<{ vexaMeetingId: number | null; status: SessionStatus | null }> {
  const data = obj(
    await call(
      server,
      'POST',
      '/bots',
      {
        platform: 'google_meet',
        native_meeting_id: args.code,
        bot_name: args.botName.slice(0, 100),
        ...(args.language ? { language: args.language } : {}),
      },
      fetchImpl
    )
  );
  return {
    vexaMeetingId: meetingId(data.id),
    status: fromVexaStatus(data.status),
  };
}

export interface VexaTranscript {
  vexaMeetingId: number | null;
  status: SessionStatus | null;
  segments: TranscriptSegment[];
}

/**
 * The meeting's transcript and status: by Vexa's meeting id when known
 * (a recurring Meet link reuses its code, so the code alone may name a
 * later meeting), else by the code.
 */
export async function getTranscript(
  server: VexaServer,
  args: { code: string; vexaMeetingId: number | null },
  fetchImpl: Fetch = fetch
): Promise<VexaTranscript> {
  const path =
    args.vexaMeetingId !== null
      ? `/transcripts/by-id/${args.vexaMeetingId}`
      : `/transcripts/google_meet/${encodeURIComponent(args.code)}`;
  const data = await call(server, 'GET', path, undefined, fetchImpl);
  const o = obj(data);
  if (!Array.isArray(o.segments) && !Array.isArray(data)) {
    throw new VexaError('bad_response');
  }
  return {
    vexaMeetingId: meetingId(o.id) ?? args.vexaMeetingId,
    status: fromVexaStatus(o.status),
    segments: normalizeSegments(Array.isArray(data) ? data : o.segments),
  };
}

/** Takes the bot out of the meeting. A bot already gone is not an error. */
export async function stopBot(
  server: VexaServer,
  args: { code: string },
  fetchImpl: Fetch = fetch
): Promise<void> {
  try {
    await call(
      server,
      'DELETE',
      `/bots/google_meet/${encodeURIComponent(args.code)}`,
      undefined,
      fetchImpl
    );
  } catch (err) {
    if (err instanceof VexaError && err.code === 'not_found') return;
    throw err;
  }
}

/** Throws a VexaError unless the server answers this key. */
export async function checkVexa(
  server: VexaServer,
  fetchImpl: Fetch = fetch
): Promise<void> {
  await call(server, 'GET', '/bots/status', undefined, fetchImpl);
}
