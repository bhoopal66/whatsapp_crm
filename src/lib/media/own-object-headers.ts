/**
 * What `/api/media` answers with. The bytes are a customer's or a
 * colleague's upload on the app's own origin: only a plain picture,
 * audio, video or PDF is shown, everything else is a download, and no
 * policy here lets anything in the file run or load.
 */
import { mediaResponseHeaders } from '@/lib/whatsapp/media-headers';

const CSP =
  "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; " +
  "base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

/** Storage headers a browser's range and revalidation requests need. */
const PASSED_ON = [
  'content-length',
  'content-range',
  'accept-ranges',
  'etag',
  'last-modified',
] as const;

/** `attachment` / `inline` with a file name no header can be broken by. */
export function contentDisposition(
  kind: 'inline' | 'attachment',
  name: string
): string {
  const clean =
    name
      .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, '')
      .replace(/[/\\:*?"<>|]/g, '_')
      .trim()
      .slice(0, 180)
      .replace(/^\.+/, '') || 'file';
  // The cut may leave half of a surrogate pair, which cannot be encoded.
  const whole = clean.replace(/[\uD800-\uDBFF]$/, '') || 'file';
  const ascii = whole.replace(/[^\x20-\x7e]/g, '_').replace(/%/g, '_');
  const encoded = encodeURIComponent(whole).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export function ownObjectHeaders(
  upstream: Headers,
  opts: { path: string; download: string | null }
): Headers {
  const raw = upstream.get('content-type');
  const base = mediaResponseHeaders(raw);
  const pdf =
    (raw ?? '').split(';')[0].trim().toLowerCase() === 'application/pdf';
  const inline =
    opts.download === null && (pdf || base['Content-Disposition'] === 'inline');
  const headers = new Headers({
    'Content-Type': base['Content-Type'],
    'Content-Disposition': contentDisposition(
      inline ? 'inline' : 'attachment',
      opts.download || opts.path.split('/').pop()!
    ),
    'X-Content-Type-Options': 'nosniff',
    // Chrome's PDF viewer does not open in a sandboxed document; a PDF
    // keeps the rest of the policy.
    'Content-Security-Policy': pdf
      ? `${CSP}; object-src 'self'`
      : `sandbox; ${CSP}`,
    'X-Frame-Options': 'SAMEORIGIN',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'private, max-age=3600',
    // Another person signing in on this computer is never served the
    // last one's copy.
    Vary: 'Cookie',
  });
  for (const name of PASSED_ON) {
    const value = upstream.get(name);
    if (value !== null) headers.set(name, value);
  }
  return headers;
}
