/**
 * Resumable (TUS) upload of a WhatsApp history file to the private
 * staging bucket (migration 400).
 *
 * Why TUS: Storage's standard upload is one request capped by the
 * server's global file-size limit (50 MB by default), and a single
 * multi-GB request dies with the first network blip. A backup can be
 * 1 GiB and a media zip 4 GiB.
 *
 * Why the signed route: storage-api >= v1.2.0 serves TUS at
 * `/upload/resumable/sign` and authorises every request with the
 * `createSignedUploadUrl` token in `x-signature` (lifecycle.ts,
 * `verifySignedUploadRequest`): the token is bound to `bucket/path`,
 * carries the upsert flag and its expiry, and needs no user JWT. So
 * staging keeps "no client policy at all" — the browser never gets an
 * INSERT grant on `wa-history-staging`.
 *
 * Every request re-checks the token, and it lives
 * `UPLOAD_SIGNED_URL_EXPIRATION_TIME` (2 hours on Supabase Cloud and in
 * the self-host compose file; scripts/wa-extractor/README.md, "Supabase
 * settings for uploads"), so a long upload on a slow line outlives it.
 * The caller passes `refreshToken` (the import's `upload-token` route,
 * which signs the same path again with the same options): an answer that
 * reads as a refused token (`isTokenRejected`) swaps in a new token, then
 * the offset is re-read with HEAD and the upload goes on; and a token
 * whose own `exp` claim (read, never verified: the server decides) is
 * under `TOKEN_REFRESH_MARGIN_MS` away is renewed before the next
 * request. At most `TUS_MAX_TOKEN_REFRESHES` per file, then it fails as
 * before. A renewed token goes where the first one did (our endpoint,
 * `x-signature`) and lives only in this call's memory.
 *
 * The token route is also the import's heartbeat (migration 405: it
 * stamps `touched_at`, and a queued import is stale 3 h after its last
 * touch, 24 h after creation at most). So an upload that has gone
 * `heartbeatMs` (60 min) without a token call asks for one anyway, before
 * its next request: outside the renewal cap, at most
 * `TUS_MAX_HEARTBEATS` per file, and a failed one changes nothing.
 *
 * Nothing secret but the upload token travels: the backup KEY is never
 * an input here (it goes only in the /start body, after the uploads).
 *
 * The loop takes its transport (`send`) and clock (`sleep`) as
 * arguments so it runs in node tests; `xhrSend` is the browser one
 * (XHR, because fetch reports no upload progress).
 */

/** Supabase requires exactly 6 MiB per PATCH, except the last. */
export const TUS_CHUNK_SIZE = 6 * 1024 * 1024;
export const TUS_VERSION = '1.0.0';

/** Signed-token TUS endpoint under the browser-facing Supabase origin. */
export function tusEndpoint(publicUrl: string): string {
  return `${publicUrl.replace(/\/+$/, '')}/storage/v1/upload/resumable/sign`;
}

/** Below one chunk the standard signed upload is one request anyway. */
export function shouldUploadResumably(size: number): boolean {
  return size >= TUS_CHUNK_SIZE;
}

/** The byte range of the PATCH starting at `offset`. */
export function chunkRange(
  offset: number,
  size: number
): { start: number; end: number } {
  return { start: offset, end: Math.min(offset + TUS_CHUNK_SIZE, size) };
}

function base64Utf8(value: string): string {
  let bin = '';
  for (const b of new TextEncoder().encode(value))
    bin += String.fromCharCode(b);
  return btoa(bin);
}

/** `Upload-Metadata`: what storage-api reads to name the object. */
export function tusMetadata(
  bucket: string,
  path: string,
  contentType: string
): string {
  return [
    ['bucketName', bucket],
    ['objectName', path],
    ['contentType', contentType || 'application/octet-stream'],
  ]
    .map(([k, v]) => `${k} ${base64Utf8(v)}`)
    .join(',');
}

export interface TusAuth {
  /** The `createSignedUploadUrl` token for this one object. */
  token: string;
  /** The public anon key: the API gateway wants one on every request. */
  apiKey: string;
}

type TusStep =
  | { kind: 'create'; length: number; metadata: string }
  | { kind: 'patch'; offset: number }
  | { kind: 'head' };

/**
 * Headers for one TUS request. The only credential is the per-object
 * upload token; no user JWT, and no way to pass anything else in.
 */
export function tusHeaders(
  auth: TusAuth,
  step: TusStep
): Record<string, string> {
  const base = {
    'Tus-Resumable': TUS_VERSION,
    apikey: auth.apiKey,
    'x-signature': auth.token,
  };
  switch (step.kind) {
    case 'create':
      return {
        ...base,
        'Upload-Length': String(step.length),
        'Upload-Metadata': step.metadata,
      };
    case 'patch':
      return {
        ...base,
        'Upload-Offset': String(step.offset),
        'Content-Type': 'application/offset+octet-stream',
      };
    case 'head':
      return base;
    default: {
      const never: never = step;
      return never;
    }
  }
}

/**
 * The upload's own URL: the last segment of `Location` under OUR
 * endpoint. storage-api builds `Location` from forwarded headers, which a
 * self-hosted proxy may set to an internal host; and the token must never
 * be sent to any origin but the Supabase one.
 */
export function uploadUrlFor(
  endpoint: string,
  location: string | null
): string | null {
  if (!location) return null;
  const id = location.split('?')[0].replace(/\/+$/, '').split('/').pop();
  return id && /^[A-Za-z0-9_-]+$/.test(id)
    ? `${endpoint}/${encodeURIComponent(id)}`
    : null;
}

export function parseOffset(header: string | null): number | null {
  if (header === null || !/^\d+$/.test(header)) return null;
  return Number(header);
}

/**
 * Worth retrying: no response (0), offset conflict (409, resync first),
 * locked by a dying request (423), rate limited (429), server error. Any
 * other 4xx (a bad or expired token, a size limit) won't get better.
 */
export function isRetryable(status: number): boolean {
  return (
    status === 0 ||
    status === 409 ||
    status === 423 ||
    status === 429 ||
    status >= 500
  );
}

export const TUS_MAX_RETRIES = 8;

/** Backoff before retry `attempt` (0-based): 1s doubling to 30s; null = give up. */
export function retryDelay(attempt: number): number | null {
  if (attempt >= TUS_MAX_RETRIES) return null;
  return Math.min(1000 * 2 ** attempt, 30_000);
}

export interface TusRequest {
  method: 'POST' | 'PATCH' | 'HEAD' | 'PUT';
  url: string;
  headers: Record<string, string>;
  body?: Blob;
  onUploadProgress?: (loaded: number) => void;
  signal?: AbortSignal;
}

/** status 0 means no response (network error). Aborting rejects. */
export interface TusResponse {
  status: number;
  header: (name: string) => string | null;
  /** The answer's text, when the transport has one (an error message). */
  body?: () => string | null;
}

export type TusSend = (req: TusRequest) => Promise<TusResponse>;

export class TusUploadError extends Error {
  constructor(readonly status: number) {
    super(`resumable upload failed (${status})`);
    this.name = 'TusUploadError';
  }
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * An answer meaning the upload token is no longer good: storage-api
 * answers a bad or expired `x-signature` with 401/403, or with a 400 whose
 * message names the JWT, its claims or signature. storage-api v1.68.10
 * answers an expired token with 400 `"exp" claim timestamp check failed`
 * on POST and PATCH (and a bodiless 400 on HEAD, handled in `resync`),
 * a token for another object with 400 `Invalid signature`, and a
 * malformed one with 400 `JWS Protected Header is invalid`. Any other
 * 400 (a size limit, a bad offset) is not.
 */
export function isTokenRejected(res: TusResponse): boolean {
  if (res.status === 401 || res.status === 403) return true;
  if (res.status !== 400) return false;
  return /expir|signature|jwt|jws|claim/i.test(res.body?.() ?? '');
}

/** When the token's `exp` claim says it expires (ms), unverified; null if unknown. */
export function tokenExpiresAt(token: string): number | null {
  const payload = token.split('.')[1];
  if (!payload) return null;
  try {
    const b64 = payload.replace(/-/g, '+').replace(/_/g, '/');
    const exp = (JSON.parse(atob(b64)) as { exp?: unknown } | null)?.exp;
    return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : null;
  } catch {
    return null;
  }
}

/** Renew a token with less than this left before the next request. */
export const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
/** Token renewals per file, proactive and after a refusal together. */
export const TUS_MAX_TOKEN_REFRESHES = 3;
/** A token call at least this often keeps the queued import alive (404). */
export const TUS_HEARTBEAT_MS = 60 * 60_000;
/** Heartbeat token calls per file, outside `TUS_MAX_TOKEN_REFRESHES`. */
export const TUS_MAX_HEARTBEATS = 30;

export interface ResumableUploadOptions {
  endpoint: string;
  bucket: string;
  path: string;
  file: Blob;
  auth: TusAuth;
  send: TusSend;
  /** Bytes of this file the server holds or is receiving. */
  onProgress?: (sentBytes: number) => void;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** A new upload token for the same object; without it a refused token fails. */
  refreshToken?: () => Promise<string>;
  now?: () => number;
  /** Call `refreshToken` when this long has passed since the last call. */
  heartbeatMs?: number;
}

export async function resumableUpload(
  o: ResumableUploadOptions
): Promise<void> {
  const sleep = o.sleep ?? abortableSleep;
  const now = o.now ?? Date.now;
  const size = o.file.size;
  let attempt = 0;
  // Throws once the failures run out; otherwise waits out the backoff.
  const backoff = async (status: number) => {
    if (!isRetryable(status)) throw new TusUploadError(status);
    const delay = retryDelay(attempt++);
    if (delay === null) throw new TusUploadError(status);
    await sleep(delay, o.signal);
  };

  let auth = o.auth;
  let refreshes = 0;
  // A token issued with under the margin left is never renewed ahead:
  // renewing would only bring another like it.
  const renewsAhead = (token: string) => {
    const exp = tokenExpiresAt(token);
    return exp !== null && exp - now() >= TOKEN_REFRESH_MARGIN_MS;
  };
  let aheadOk = renewsAhead(auth.token);
  const heartbeatMs = o.heartbeatMs ?? TUS_HEARTBEAT_MS;
  let lastTokenCall = now();
  let heartbeats = 0;
  // One token call: the new token, or null (and the old one stays).
  const callRefresh = async (): Promise<string | null> => {
    if (!o.refreshToken) return null;
    lastTokenCall = now();
    let token: unknown;
    try {
      token = await o.refreshToken();
    } catch {
      o.signal?.throwIfAborted();
      return null;
    }
    if (typeof token !== 'string' || !token) return null;
    auth = { ...auth, token };
    aheadOk = renewsAhead(token);
    return token;
  };
  const takeToken = async (): Promise<boolean> => {
    if (!o.refreshToken || refreshes >= TUS_MAX_TOKEN_REFRESHES) return false;
    refreshes++;
    return (await callRefresh()) !== null;
  };
  // After a refusal: a new token, or the refusal stands.
  const renew = async (status: number) => {
    if (!(await takeToken())) throw new TusUploadError(status);
  };
  // Before a request: renew a token about to expire; on failure carry on
  // with the old one (still good, and a refusal renews again). Then the
  // heartbeat: a token call when the last one is `heartbeatMs` old, so a
  // long upload keeps its queued import from the stale sweep (404).
  const renewAhead = async () => {
    if (!o.refreshToken) return;
    const exp = tokenExpiresAt(auth.token);
    if (aheadOk && exp !== null && exp - now() < TOKEN_REFRESH_MARGIN_MS) {
      aheadOk = false;
      await takeToken();
    }
    if (
      heartbeats < TUS_MAX_HEARTBEATS &&
      now() - lastTokenCall >= heartbeatMs
    ) {
      heartbeats++;
      await callRefresh();
    }
  };

  let url: string | null = null;
  while (!url) {
    o.signal?.throwIfAborted();
    await renewAhead();
    const res = await o.send({
      method: 'POST',
      url: o.endpoint,
      headers: tusHeaders(auth, {
        kind: 'create',
        length: size,
        metadata: tusMetadata(o.bucket, o.path, o.file.type),
      }),
      signal: o.signal,
    });
    if (res.status === 201) {
      url = uploadUrlFor(o.endpoint, res.header('Location'));
      if (!url) throw new TusUploadError(res.status);
    } else if (isTokenRejected(res)) {
      await renew(res.status);
    } else {
      await backoff(res.status);
    }
  }

  let offset = 0;
  // Ask the server where it stands, renewing a refused token on the way.
  // A HEAD answer has no body, so a 400 cannot say it is about the token:
  // it is renewed once (within the cap) and asked again.
  const resync = async (target: string) => {
    let renewedOn400 = false;
    for (;;) {
      await renewAhead();
      const head = await o.send({
        method: 'HEAD',
        url: target,
        headers: tusHeaders(auth, { kind: 'head' }),
        signal: o.signal,
      });
      if (isTokenRejected(head)) {
        await renew(head.status);
        continue;
      }
      if (head.status === 400 && !renewedOn400) {
        renewedOn400 = true;
        await renew(head.status);
        continue;
      }
      const held =
        head.status === 200 ? parseOffset(head.header('Upload-Offset')) : null;
      if (held !== null && held <= size) offset = held;
      else if (!isRetryable(head.status) && head.status !== 200)
        throw new TusUploadError(head.status);
      return;
    }
  };

  attempt = 0;
  while (offset < size) {
    o.signal?.throwIfAborted();
    await renewAhead();
    const { start, end } = chunkRange(offset, size);
    const res = await o.send({
      method: 'PATCH',
      url,
      headers: tusHeaders(auth, { kind: 'patch', offset: start }),
      body: o.file.slice(start, end),
      onUploadProgress: (n) => o.onProgress?.(start + Math.min(n, end - start)),
      signal: o.signal,
    });
    const next =
      res.status === 204 ? parseOffset(res.header('Upload-Offset')) : null;
    if (next !== null && next > offset && next <= size) {
      offset = next;
      attempt = 0;
      o.onProgress?.(offset);
      continue;
    }
    if (isTokenRejected(res)) await renew(res.status);
    // A 204 that didn't move the offset is a failure like any other.
    else await backoff(res.status === 204 ? 0 : res.status);
    // Ask the server where it stands before sending again.
    await resync(url);
  }
}

/** Per request: no answer in this long reads as no response (status 0). */
export const XHR_TIMEOUT_MS = 120_000;

/**
 * The standard signed upload (`uploadToSignedUrl`'s route) for a file
 * under one chunk. The token rides in the query, as supabase-js sends it.
 */
export function signedUploadUrl(
  publicUrl: string,
  bucket: string,
  path: string,
  token: string
): string {
  const object = [bucket, ...path.split('/').filter(Boolean)]
    .map(encodeURIComponent)
    .join('/');
  return `${publicUrl.replace(/\/+$/, '')}/storage/v1/object/upload/sign/${object}?token=${encodeURIComponent(token)}`;
}

export interface SignedUploadOptions {
  /** From `signedUploadUrl`. */
  url: string;
  /** The public anon key: the API gateway wants one on every request. */
  apiKey: string;
  file: Blob;
  send: TusSend;
  onProgress?: (sentBytes: number) => void;
  signal?: AbortSignal;
}

/**
 * One-request upload of a small file. Not `uploadToSignedUrl`: that
 * takes no signal and sets no timeout, so a stalled request could never
 * be cancelled and left the dialog stuck. Here the whole request has
 * XHR_TIMEOUT_MS whatever the transport, and a timeout fails exactly like
 * a resumable upload that ran out of retries (`TusUploadError(0)`); the
 * caller's abort rejects with its reason, as `resumableUpload` does.
 */
export async function signedUpload(o: SignedUploadOptions): Promise<void> {
  o.signal?.throwIfAborted();
  const inner = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    inner.abort(new TusUploadError(0));
  }, XHR_TIMEOUT_MS);
  const onAbort = () => inner.abort(o.signal?.reason);
  o.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    let res: TusResponse;
    try {
      res = await o.send({
        method: 'PUT',
        url: o.url,
        headers: {
          apikey: o.apiKey,
          'x-upsert': 'false',
          'cache-control': 'max-age=3600',
          'Content-Type': o.file.type || 'application/octet-stream',
        },
        body: o.file,
        onUploadProgress: o.onProgress,
        signal: inner.signal,
      });
    } catch (err) {
      if (timedOut) throw new TusUploadError(0);
      throw err;
    }
    if (res.status < 200 || res.status >= 300)
      throw new TusUploadError(res.status);
    o.onProgress?.(o.file.size);
  } finally {
    clearTimeout(timer);
    o.signal?.removeEventListener('abort', onAbort);
  }
}

/** The browser transport: XHR, for upload progress events. */
export const xhrSend: TusSend = (req) =>
  new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(req.method, req.url);
    // A stalled request (a dead connection the browser never notices)
    // would hang the upload for good. 2 min covers a 6 MiB chunk on a
    // slow link; a timeout is status 0, retried after a HEAD resync.
    xhr.timeout = XHR_TIMEOUT_MS;
    for (const [k, v] of Object.entries(req.headers))
      xhr.setRequestHeader(k, v);
    if (req.onUploadProgress) {
      const report = req.onUploadProgress;
      xhr.upload.onprogress = (e) => report(e.loaded);
    }
    const onAbort = () => xhr.abort();
    req.signal?.addEventListener('abort', onAbort, { once: true });
    const settle = () => req.signal?.removeEventListener('abort', onAbort);
    xhr.onload = () => {
      settle();
      resolve({
        status: xhr.status,
        header: (n) => xhr.getResponseHeader(n),
        body: () => xhr.responseText,
      });
    };
    xhr.onerror = xhr.ontimeout = () => {
      settle();
      resolve({ status: 0, header: () => null });
    };
    xhr.onabort = () => {
      settle();
      reject(req.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    xhr.send(req.body ?? null);
  });
