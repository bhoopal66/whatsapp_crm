/**
 * The app's client for the conversion sidecar (scripts/conversion-server).
 * Server-only. CONVERSION_SERVER_URL and CONVERSION_SERVER_TOKEN are read
 * at call time: unset means "not configured". Never throws: every failure
 * is a code. The request carries the workspace's OpenAI key, so the URL
 * must be on the private network, and plain http is refused unless the
 * host is loopback or private (`isPrivateHost`); redirects are refused, the answer is
 * read up to RESPONSE_MAX_BYTES and checked field by field.
 */
import { CONVERSION_MODEL_VERSION } from './constants';
import type { ConversionTurn } from './view';
import type { TranscriptTurn } from './taamul';

export const CONVERSION_TIMEOUT_MS = 60_000;
export const RESPONSE_MAX_BYTES = 64 * 1024;

export interface SidecarConfig {
  url: string;
  token: string;
}

/**
 * Whether plain HTTP is acceptable to this host: it never leaves the
 * machine or the private network. Loopback (localhost, 127/8, ::1),
 * RFC 1918 (10/8, 172.16/12, 192.168/16), link-local (169.254/16,
 * fe80::/10), unique-local IPv6 (fc00::/7), and a single-label name with
 * no dot (a Docker/Compose service name, resolved on the private
 * network). Any other host needs https: across hosts, use TLS.
 */
export function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 127 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254)
    );
  }
  if (h.includes(':')) {
    return (
      h === '::1' ||
      /^f[cd][0-9a-f]{0,2}:/.test(h) ||
      /^fe[89ab][0-9a-f]?:/.test(h)
    );
  }
  return h !== '' && !h.includes('.');
}

export function conversionServerConfig(
  env: Record<string, string | undefined> = process.env
): SidecarConfig | null {
  const url = env.CONVERSION_SERVER_URL?.trim();
  const token = env.CONVERSION_SERVER_TOKEN?.trim();
  if (!url || !token) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  // The request body carries the workspace's OpenAI key and the chat.
  if (parsed.protocol === 'http:' && !isPrivateHost(parsed.hostname)) {
    console.error(
      '[conversion] CONVERSION_SERVER_URL is plain http to a public host; use https'
    );
    return null;
  }
  return { url: parsed.origin + parsed.pathname.replace(/\/+$/, ''), token };
}

export interface SidecarResult {
  turns: ConversionTurn[];
  finalProbability: number;
  model: string;
}

export type SidecarOutcome =
  | { ok: true; result: SidecarResult }
  | {
      ok: false;
      /** The sidecar's code, or ours: not_configured, unreachable,
       *  timeout, bad_response, http_<status>. */
      code: string;
      /** Whether the sidecar may have spent on OpenAI before failing. */
      mayHaveSpent: boolean;
    };

/** Sidecar codes that are answered before any OpenAI call. */
const NOTHING_SPENT = new Set([
  'not_configured',
  'unauthorized',
  'too_large',
  'invalid_request',
  'busy',
  'openai_key_rejected',
]);

async function readCapped(res: Response): Promise<string | null> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > RESPONSE_MAX_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

export function parseSidecarResult(raw: unknown): SidecarResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const final = r.final_probability;
  if (typeof final !== 'number' || !Number.isFinite(final)) return null;
  if (final < 0 || final > 1) return null;
  if (r.model !== CONVERSION_MODEL_VERSION) return null;
  if (!Array.isArray(r.turns) || r.turns.length === 0 || r.turns.length > 200)
    return null;
  const turns: ConversionTurn[] = [];
  for (const t of r.turns) {
    if (!t || typeof t !== 'object') return null;
    const o = t as Record<string, unknown>;
    if (
      typeof o.turn !== 'number' ||
      !Number.isInteger(o.turn) ||
      o.turn < 1 ||
      typeof o.probability !== 'number' ||
      !Number.isFinite(o.probability) ||
      o.probability < 0 ||
      o.probability > 1 ||
      (o.speaker !== 'customer' && o.speaker !== 'sales_rep')
    )
      return null;
    turns.push({
      turn: o.turn,
      speaker: o.speaker,
      probability: o.probability,
    });
  }
  return { turns, finalProbability: final, model: r.model };
}

// Socket errors that prove the request never reached the sidecar.
const NEVER_CONNECTED: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** Node's fetch puts the socket error on `err.cause`. */
function causeCode(err: unknown): string {
  const cause = (err as { cause?: { code?: unknown } } | null)?.cause;
  return typeof cause?.code === 'string' ? cause.code : '';
}

export async function scoreWithSidecar(
  args: { conversation: TranscriptTurn[]; openAiApiKey: string },
  opts: {
    config?: SidecarConfig | null;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  } = {}
): Promise<SidecarOutcome> {
  const config =
    opts.config === undefined ? conversionServerConfig() : opts.config;
  if (!config)
    return { ok: false, code: 'not_configured', mayHaveSpent: false };
  const doFetch = opts.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await doFetch(`${config.url}/score`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${config.token}`,
      },
      body: JSON.stringify({
        conversation: args.conversation,
        openai_api_key: args.openAiApiKey,
      }),
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(opts.timeoutMs ?? CONVERSION_TIMEOUT_MS),
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    return name === 'TimeoutError' || name === 'AbortError'
      ? { ok: false, code: 'timeout', mayHaveSpent: true }
      : {
          ok: false,
          code: 'unreachable',
          mayHaveSpent: !NEVER_CONNECTED.has(causeCode(err)),
        };
  }
  let text: string | null;
  try {
    text = await readCapped(res);
  } catch {
    return { ok: false, code: 'bad_response', mayHaveSpent: true };
  }
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    const code =
      body &&
      typeof body === 'object' &&
      typeof (body as { error?: unknown }).error === 'string' &&
      /^[a-z_]{1,40}$/.test((body as { error: string }).error)
        ? (body as { error: string }).error
        : `http_${res.status}`;
    return { ok: false, code, mayHaveSpent: !NOTHING_SPENT.has(code) };
  }
  const result = text === null ? null : parseSidecarResult(body);
  return result
    ? { ok: true, result }
    : { ok: false, code: 'bad_response', mayHaveSpent: true };
}
