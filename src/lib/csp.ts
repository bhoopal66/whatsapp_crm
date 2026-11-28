// ============================================================
// The Content-Security-Policy value, built from build-time env so a
// self-hosted install's own origins are allowed. ENFORCED on every page
// (src/middleware.ts), with a nonce made per request: an inline script
// runs only with that nonce, and a script file only when a script that
// has it loads it ('strict-dynamic'), so markup that gets into a page
// cannot run code. Pure, so csp.test.ts can pin every directive.
//
// CSP_MODE (server env) picks the header the policy goes out under:
// unset or `enforce` = Content-Security-Policy; `report-only` =
// Content-Security-Policy-Report-Only, the emergency lever should a
// deploy find a page the policy breaks. Same policy text either way;
// any other value enforces (fail closed); there is no "off". Read per
// request by the middleware from the running server's environment (it
// is not NEXT_PUBLIC_, so never inlined at build): flipping it needs a
// restart, not a rebuild. docs/security.md, "Content-Security-Policy".
//
// Optional origins, each added only when its env var parses:
//   - NEXT_PUBLIC_SUPABASE_URL → media-src, frame-src (the desk's PDF
//     preview, 248), and connect-src with its
//     WebSocket twin: recordings and media are played from signed URLs
//     on the Supabase origin, and the browser's REST and Realtime calls
//     go there too, which on a self-hosted install is not *.supabase.co.
//   - NEXT_PUBLIC_LINKUS_SDK_URL → script-src: the operator-hosted
//     Linkus SDK bundle (browser softphone, module 015).
//   - NEXT_PUBLIC_PBX_ORIGIN → connect-src https: and wss:: the SDK
//     talks to the PBX (REST and SIP over WebSocket). The browser
//     cannot learn the PBX's address at build time, hence its own var.
// ============================================================

export interface CspEnv {
  supabaseUrl?: string;
  linkusSdkUrl?: string;
  pbxOrigin?: string;
}

export interface CspOptions {
  /** This request's nonce (`cspNonce`). Without one nothing inline runs. */
  nonce?: string;
  /** React's development build evaluates strings for its error stacks. */
  dev?: boolean;
}

export type CspMode = 'enforce' | 'report-only';

/** CSP_MODE: anything but `report-only` enforces. */
export function cspModeFromEnv(raw: string | undefined): CspMode {
  if (raw?.trim().toLowerCase() === 'report-only') return 'report-only';
  // Unset, `enforce`, or anything else (`off`, a typo): enforce.
  return 'enforce';
}

export function cspHeaderName(mode: CspMode): string {
  return mode === 'report-only'
    ? 'Content-Security-Policy-Report-Only'
    : 'Content-Security-Policy';
}

/**
 * What a nonce may look like: base64 or base64url, padded or not. The
 * same shape Next.js's nonce parser accepts, so a nonce in the policy is
 * one Next finds and stamps on its scripts, and nothing that could close
 * its quotes or start another directive (`'`, `;`, a space).
 */
export const NONCE_SHAPE = /^[A-Za-z0-9+/_-]+={0,2}$/;

/** A nonce for one response: 128 random bits. */
export function cspNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes));
}

/** `scheme://host[:port]` of an absolute URL with an allowed scheme. */
export function originOf(
  raw: string | undefined,
  schemes: string[] = ['https:']
): string | null {
  const v = raw?.trim();
  // Empty, or a path on this origin ('self' already covers it).
  if (!v || v.startsWith('/')) return null;
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? v : `https://${v}`);
    return schemes.includes(u.protocol) && u.host
      ? `${u.protocol}//${u.host}`
      : null;
  } catch {
    return null;
  }
}

const join = (...parts: (string | null)[]) =>
  [...new Set(parts.filter((p): p is string => Boolean(p)))].join(' ');

export function contentSecurityPolicy(
  env: CspEnv,
  opts: CspOptions = {}
): string {
  const { dev = false } = opts;
  // A malformed nonce is never emitted: the policy falls back to the
  // nonce-less one, where nothing inline runs (fail closed).
  const nonce =
    opts.nonce && NONCE_SHAPE.test(opts.nonce) ? opts.nonce : undefined;
  const supabase = originOf(env.supabaseUrl, ['https:', 'http:']);
  // https → wss, http → ws: Realtime rides the same host.
  const supabaseWs = supabase && supabase.replace(/^http/, 'ws');
  const sdk = originOf(env.linkusSdkUrl);
  const pbx = originOf(env.pbxOrigin);
  return [
    "default-src 'self'",
    // Next puts the nonce on its own inline scripts and files. A browser
    // that knows 'strict-dynamic' ignores 'self' and the SDK's origin
    // (the SDK is added by our own script); an older one uses them.
    // 'wasm-unsafe-eval': the meeting effects compile WebAssembly.
    join(
      "script-src 'self'",
      nonce ? `'nonce-${nonce}' 'strict-dynamic'` : null,
      "'wasm-unsafe-eval'",
      dev ? "'unsafe-eval'" : null,
      sdk
    ),
    // No onclick="…" attributes: React does not write any.
    "script-src-attr 'none'",
    // No plugin content, and no <base> that would re-aim relative links.
    "object-src 'none'",
    // The push worker, and the effects' frame clock: a Blob URL worker,
    // because a hidden tab throttles every page timer.
    "worker-src 'self' blob:",
    // Tailwind + inline style attributes on lots of components.
    "style-src 'self' 'unsafe-inline'",
    // Our own files are same-origin (/api/media). `https:` stays for what
    // is hosted elsewhere, on hosts nobody here chooses: a picture sent
    // or pasted as an external link (the public API's media_url, a
    // template or broadcast header), a WhatsApp group's picture, and the
    // gateway's own link to a submission group's photo; and for staff
    // avatars and signed links on the Supabase origin.
    "img-src 'self' data: blob: https:",
    // Outbound media previews (blob: from MediaRecorder + file picker)
    // and Supabase audio/video the inbox and call screens render.
    // `https:` for the same reason as img-src: a row whose video or voice
    // is an external link (an API client's, a gateway's own link to a
    // group's media), on hosts nobody here chooses.
    join("media-src 'self' blob: https:", supabase),
    "font-src 'self' data:",
    // The case desk's file preview (248) shows a PDF from a short-lived
    // signed URL on the Supabase origin in an <iframe>; without this
    // frame-src falls back to default-src 'self' and the frame is empty.
    join("frame-src 'self' https://*.supabase.co", supabase),
    // Supabase REST + realtime (WSS), hosted or self-hosted. All Meta
    // API calls happen server-side, so graph.facebook.com does not
    // belong here. Cloudflare Realtime for video meetings (106). The
    // PBX for the browser softphone. blob: = a page reading back what it
    // made itself (a recorded voice note before it is sent): seen in
    // report-only on /chat (2026-11-25), and nothing leaves the browser.
    // No https: here: an external voice note (a gateway's storage link)
    // plays through media-src and only loses its drawn waveform.
    join(
      "connect-src 'self' blob: https://*.supabase.co wss://*.supabase.co https://rtc.live.cloudflare.com",
      supabase,
      supabaseWs,
      pbx,
      pbx && pbx.replace(/^https:/, 'wss:')
    ),
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "manifest-src 'self'",
    "form-action 'self'",
    // What the policy would block, logged by rule and origin, so it can be
    // enforced on evidence (src/app/api/csp-report).
    'report-uri /api/csp-report',
  ].join('; ');
}
