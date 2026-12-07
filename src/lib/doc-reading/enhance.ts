/**
 * The image enhancement sidecar (scripts/image-sr-server, self-hosted
 * Kandinsky ImageSR): POST the picture, get a sharper PNG back. Server
 * only; the browser never talks to it, so the CSP is unaffected.
 *
 * IMAGE_SR_URL (the sidecar's base URL) and IMAGE_SR_TOKEN (its bearer
 * token) are read at call time; either unset = not configured, and
 * nothing is sent. 60 s timeout, the answer capped at
 * ENHANCE_MAX_RESPONSE_BYTES and required to be a PNG. Never throws: a
 * failure comes back as a reason code (no URL, no body text).
 */

export const ENHANCE_TIMEOUT_MS = 60_000;
/** A x4 upscale of a 12 MP scan is about 190 MP; a PNG of that stays well under this. */
export const ENHANCE_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
/** The sidecar refuses more; checked here first so nothing large is sent for nothing. */
export const ENHANCE_MAX_INPUT_BYTES = 20 * 1024 * 1024;

export type EnhanceFactor = 1 | 2 | 4;

export interface EnhanceConfig {
  url: string;
  token: string;
}

export type EnhanceResult =
  | { ok: true; png: Uint8Array }
  | {
      ok: false;
      reason:
        | 'not_configured'
        | 'too_large'
        | 'timeout'
        | 'unreachable'
        | 'refused'
        | 'busy'
        | 'server_error'
        | 'bad_response';
    };

/** The sidecar's settings from the environment, or null when unset. */
export function enhanceConfigFromEnv(
  env: Record<string, string | undefined> = process.env
): EnhanceConfig | null {
  const url = env.IMAGE_SR_URL?.trim();
  const token = env.IMAGE_SR_TOKEN?.trim();
  if (!url || !token) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  } catch {
    return null;
  }
  return { url: url.replace(/\/+$/, ''), token };
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export function isPng(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength > PNG_MAGIC.length &&
    PNG_MAGIC.every((b, i) => bytes[i] === b)
  );
}

export async function readCapped(
  res: Response,
  max: number
): Promise<Uint8Array | null> {
  const declared = Number(res.headers.get('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

export async function enhanceImage(
  image: Uint8Array,
  opts: { factor: EnhanceFactor; creativity: number; mime: string | null },
  deps: {
    config?: EnhanceConfig | null;
    fetch?: typeof fetch;
    timeoutMs?: number;
  } = {}
): Promise<EnhanceResult> {
  const config =
    deps.config === undefined ? enhanceConfigFromEnv() : deps.config;
  if (!config) return { ok: false, reason: 'not_configured' };
  if (image.byteLength === 0 || image.byteLength > ENHANCE_MAX_INPUT_BYTES)
    return { ok: false, reason: 'too_large' };
  const creativity = Math.max(0, Math.min(8, Math.round(opts.creativity)));
  const url = `${config.url}/enhance?factor=${opts.factor}&creativity=${creativity}`;
  const doFetch = deps.fetch ?? fetch;
  try {
    const res = await doFetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.token}`,
        'Content-Type': opts.mime?.startsWith('image/')
          ? opts.mime
          : 'application/octet-stream',
      },
      body: image as BodyInit,
      redirect: 'error',
      signal: AbortSignal.timeout(deps.timeoutMs ?? ENHANCE_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      if (res.status === 401 || res.status === 403)
        return { ok: false, reason: 'refused' };
      if (res.status === 413) return { ok: false, reason: 'too_large' };
      if (res.status === 429 || res.status === 503)
        return { ok: false, reason: 'busy' };
      return {
        ok: false,
        reason: res.status >= 500 ? 'server_error' : 'refused',
      };
    }
    const body = await readCapped(res, ENHANCE_MAX_RESPONSE_BYTES);
    if (!body || !isPng(body)) return { ok: false, reason: 'bad_response' };
    return { ok: true, png: body };
  } catch (err) {
    const name = (err as { name?: unknown })?.name;
    return {
      ok: false,
      reason:
        name === 'TimeoutError' || name === 'AbortError'
          ? 'timeout'
          : 'unreachable',
    };
  }
}

/** Where an enhanced copy is kept: the account's own folder (023's rule). */
export function enhancedPath(accountId: string, documentId: string): string {
  return `account-${accountId}/doc-enhanced/${documentId}.png`;
}
