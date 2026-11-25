/**
 * Our own Storage objects, named by the URL a row stores.
 *
 * Rows keep the public-style URL of an object in the `chat-media` and
 * `flow-media` buckets (`<origin>/storage/v1/object/public/<bucket>/
 * account-<id>/…`) as its canonical NAME. The buckets may be private, so
 * the URL itself is not something to open: a browser goes through
 * `/api/media` (`browserMediaUrl`), a gateway or an API client gets a
 * short-lived signed link, and server code reads with the service role
 * (`own-object-server.ts`).
 *
 * Matched on the PATH: the public origin of older rows changes with the
 * tunnel and may carry a prefix (`…/supabase`). The host a row names is
 * never contacted, and nothing here grants anything: whoever uses a
 * reference compares `accountId` first. Pure and isomorphic.
 *
 * Not matched: flow media from before migration 020, stored under
 * `<user id>/…` instead of an account's folder.
 */

export const OWN_MEDIA_BUCKETS = ['chat-media', 'flow-media'] as const;
export type OwnMediaBucket = (typeof OWN_MEDIA_BUCKETS)[number];

export interface OwnObjectRef {
  bucket: OwnMediaBucket;
  /** The object's path in the bucket, decoded: `account-<id>/…`. */
  path: string;
  accountId: string;
}

const PUBLIC_MARKER = '/storage/v1/object/public/';
const MAX_URL_LENGTH = 4096;
const MAX_OBJECT_PATH = 1024;
const ACCOUNT_FOLDER =
  /^account-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
/** Encoded slash, backslash, dot, percent or NUL. */
const ENCODED_TRICK = /%(?:2f|5c|2e|25|00)/i;
const CONTROL = /\p{Cc}/u;
/** A contact picture reuses its path, so its URL carries a version. */
const VERSION_QUERY = /^\?v=\d{1,20}$/;

/**
 * The object `<bucket>/<account folder>/<rest>` names, as written in a
 * URL (percent-encoded), or null. Judged on the raw text: a URL parser
 * resolves `..` and reads `\` as `/` before anyone can look.
 */
export function parseOwnObjectPath(raw: string): OwnObjectRef | null {
  if (raw.length > MAX_URL_LENGTH || /[\\?#]/.test(raw)) return null;
  if (ENCODED_TRICK.test(raw)) return null;
  const segments: string[] = [];
  for (const part of raw.split('/')) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return null;
    }
    if (decoded === '' || decoded === '.' || decoded === '..') return null;
    if (/[/\\]/.test(decoded) || CONTROL.test(decoded)) return null;
    segments.push(decoded);
  }
  const [bucket, folder, ...rest] = segments;
  if (!(OWN_MEDIA_BUCKETS as readonly string[]).includes(bucket)) return null;
  const account = ACCOUNT_FOLDER.exec(folder ?? '');
  if (!account || rest.length === 0) return null;
  const path = [folder, ...rest].join('/');
  if (path.length > MAX_OBJECT_PATH) return null;
  return { bucket: bucket as OwnMediaBucket, path, accountId: account[1] };
}

function parseStored(
  stored: string
): { ref: OwnObjectRef; query: string } | null {
  if (stored.length > MAX_URL_LENGTH || /[\\\s]/.test(stored)) return null;
  const match = /^https?:\/\/([^/?#]+)([^?#]*)(\?[^#]*)?$/i.exec(stored);
  if (!match || match[1].includes('@')) return null;
  const pathname = match[2];
  const query = match[3] ?? '';
  if (query !== '' && !VERSION_QUERY.test(query)) return null;
  const at = pathname.indexOf(PUBLIC_MARKER);
  if (at < 0 || pathname.lastIndexOf(PUBLIC_MARKER) !== at) return null;
  // The prefix is dropped, but a `..` in it would name another path to
  // whoever resolves the same URL.
  if (
    pathname
      .slice(0, at)
      .split('/')
      .some((s) => /^\.{1,2}$/.test(s))
  )
    return null;
  const ref = parseOwnObjectPath(pathname.slice(at + PUBLIC_MARKER.length));
  return ref && { ref, query };
}

/** The object a stored URL names in one of our buckets, else null. */
export function parseOwnObjectUrl(
  stored: string | null | undefined
): OwnObjectRef | null {
  return stored ? (parseStored(stored)?.ref ?? null) : null;
}

/** `<bucket>/<path>` with every segment percent-encoded. */
export function encodedObjectPath(
  ref: Pick<OwnObjectRef, 'bucket' | 'path'>
): string {
  return [ref.bucket, ...ref.path.split('/')].map(encodeURIComponent).join('/');
}

/**
 * What an `<img>` / `<audio>` / link in the app opens for a stored URL:
 * our own object through the signed-in media route, anything else as is.
 */
export function browserMediaUrl<T extends string | null | undefined>(
  url: T
): T extends string ? string : T {
  type Out = T extends string ? string : T;
  if (!url) return url as unknown as Out;
  const own = parseStored(url);
  if (!own) return url as unknown as Out;
  return `/api/media/${encodedObjectPath(own.ref)}${own.query}` as Out;
}

/**
 * A link a person or an API client may not hand us, judged loosely where
 * `parseOwnObjectUrl` is strict (any query, any encoding), because here a
 * match REFUSES:
 *
 *   - `signed`: a signed link to our own Storage (one of our media
 *     buckets on any host, or anything on `ownBases`). It expires and
 *     opens the file for whoever reads the row, so it is never stored.
 *   - `foreign`: an object in another workspace's folder. Sending it
 *     would deliver that workspace's file to the caller's own number.
 *
 * Null for everything else, including every external link. With no
 * `accountId` only `signed` is judged.
 */
export function ownMediaUrlProblem(
  link: string,
  accountId?: string | null,
  ownBases: readonly (string | null | undefined)[] = []
): 'signed' | 'foreign' | null {
  let pathname: string;
  let host: string;
  try {
    const url = new URL(link);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    pathname = url.pathname;
    host = url.host;
  } catch {
    return null;
  }
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    // Not decodable: judged as written.
  }
  pathname = pathname.replace(/\/{2,}/g, '/').toLowerCase();
  const match =
    /\/storage\/v1\/(?:object|render\/image)\/(public|sign|authenticated)\/([^/]+)\/([^/]*)/.exec(
      pathname
    );
  if (!match) return null;
  const [, access, bucket, folder] = match;
  const ours = (OWN_MEDIA_BUCKETS as readonly string[]).includes(bucket);
  if (access === 'sign') {
    const onOwnHost = ownBases.some((base) => {
      try {
        return !!base && new URL(base).host === host;
      } catch {
        return false;
      }
    });
    if (ours || onOwnHost) return 'signed';
  }
  if (!ours || !accountId) return null;
  const owner = ACCOUNT_FOLDER.exec(folder);
  return owner && owner[1] !== accountId.toLowerCase() ? 'foreign' : null;
}
