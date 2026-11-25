/**
 * Server side of `own-object.ts`: reading one of our objects with the
 * service role, and signing the short-lived link a gateway fetches one
 * by. It works whether the bucket is public or private, and
 * always on the INTERNAL Supabase origin, never on the host a row names.
 *
 * Server only (the service-role key). The caller of `fetchOwnObject` has
 * checked that the object's `accountId` is one it may read.
 */
import { serverSupabaseUrl, toPublicSupabaseUrl } from '@/lib/supabase/urls';

import { MediaLinkError } from './media-link-error';
import {
  encodedObjectPath,
  ownMediaUrlProblem,
  parseOwnObjectUrl,
  type OwnObjectRef,
} from './own-object';

export interface OwnObjectFetchInit {
  method?: 'GET' | 'HEAD';
  /** Range, If-None-Match, …: only what the caller chose to pass on. */
  headers?: Record<string, string>;
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

function storageBase(): string {
  return serverSupabaseUrl().replace(/(?<!\/)\/+$/, '');
}

/** Storage's answer, body unread. Redirects are not followed. */
export function fetchOwnObject(
  ref: OwnObjectRef,
  init: OwnObjectFetchInit = {}
): Promise<Response> {
  const base = storageBase();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw new Error('SUPABASE_SERVICE_ROLE_KEY is not set');
  return (init.fetch ?? fetch)(
    `${base}/storage/v1/object/authenticated/${encodedObjectPath(ref)}`,
    {
      method: init.method ?? 'GET',
      headers: {
        ...init.headers,
        // fetch would undo a compressed body and leave its length wrong.
        'Accept-Encoding': 'identity',
        apikey: key,
        Authorization: `Bearer ${key}`,
      },
      redirect: 'manual',
      cache: 'no-store',
      signal: init.signal,
    }
  );
}

/** Long enough for a gateway that queues, retries or is slow to fetch. */
export const SIGNED_URL_TTL_SECONDS = 6 * 60 * 60;
const SIGNED_CACHE_MAX_MS = 60 * 60 * 1000;
const SIGNED_CACHE_ENTRIES = 1000;
const SIGN_TIMEOUT_MS = 10_000;

/** In-process only; the promise is shared, so a campaign signs once. */
const signedCache = new Map<
  string,
  { url: Promise<string>; expiresAt: number }
>();

export function clearSignedUrlCache(): void {
  signedCache.clear();
}

/**
 * Storage signs the path it reads out of the request URL with
 * `decodeURI`, which leaves `%2B` and the like alone, and later compares
 * it with the fully decoded path. Those characters are legal in a path,
 * so they are sent as themselves.
 */
function signingPath(ref: OwnObjectRef): string {
  return encodedObjectPath(ref).replace(
    /%(?:24|26|2B|2C|3A|3B|3D|40)/g,
    decodeURIComponent
  );
}

interface SignAnswer {
  signedURL?: unknown;
  statusCode?: unknown;
}

async function signObject(
  ref: OwnObjectRef,
  ttlSeconds: number
): Promise<string> {
  const base = storageBase();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw new MediaLinkError('unavailable');
  let status = 0;
  let body = null as SignAnswer | null;
  try {
    const res = await fetch(
      `${base}/storage/v1/object/sign/${signingPath(ref)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: key,
          Authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({ expiresIn: ttlSeconds }),
        redirect: 'manual',
        cache: 'no-store',
        signal: AbortSignal.timeout(SIGN_TIMEOUT_MS),
      }
    );
    status = res.status;
    body = (await res.json()) as SignAnswer | null;
  } catch {
    // No answer, or not JSON: judged below. Never logged: an answer may
    // carry the token.
  }
  const signed = body?.signedURL;
  const token =
    status === 200 && typeof signed === 'string'
      ? /[?&]token=([^&#\s]+)/.exec(signed)?.[1]
      : undefined;
  if (token) {
    // The path is ours, not the answer's: Storage returns it half decoded.
    return toPublicSupabaseUrl(
      `${base}/storage/v1/object/sign/${encodedObjectPath(ref)}?token=${token}`
    );
  }
  // Storage reports a missing object as HTTP 400 with its own code inside.
  const code = Number(body?.statusCode) || status;
  throw new MediaLinkError(
    code === 404 || code === 400 ? 'missing' : 'unavailable'
  );
}

/**
 * A short-lived public link to one of our objects, for a gateway to
 * fetch. Refused for another account's object: a `media_url` naming one
 * would otherwise be signed and delivered to the caller's own number.
 * Never log or store the result; the row keeps the canonical URL.
 *
 * Throws `MediaLinkError` and nothing else. There is no fallback to the
 * public URL: on a private bucket the gateway would accept the message
 * and fail to fetch the file later.
 */
export async function signedObjectUrl(
  ref: OwnObjectRef,
  {
    accountId,
    ttlSeconds = SIGNED_URL_TTL_SECONDS,
  }: { accountId: string; ttlSeconds?: number }
): Promise<string> {
  if (!accountId || ref.accountId !== accountId)
    throw new MediaLinkError('other_account');
  const cacheKey = `${ttlSeconds}:${encodedObjectPath(ref)}`;
  const now = Date.now();
  const hit = signedCache.get(cacheKey);
  if (hit && hit.expiresAt > now) return hit.url;

  const url = signObject(ref, ttlSeconds);
  // A cached link still has five sixths of its life (six hours: one).
  const entry = {
    url,
    expiresAt: now + Math.min(SIGNED_CACHE_MAX_MS, (ttlSeconds * 1000) / 6),
  };
  signedCache.delete(cacheKey);
  signedCache.set(cacheKey, entry);
  if (signedCache.size > SIGNED_CACHE_ENTRIES) {
    const oldest = signedCache.keys().next().value;
    if (oldest !== undefined) signedCache.delete(oldest);
  }
  url.catch(() => {
    if (signedCache.get(cacheKey) === entry) signedCache.delete(cacheKey);
  });
  return url;
}

/**
 * The link a gateway is given: a signed one for our own object, the
 * original for anything else. Throws `MediaLinkError`.
 */
export async function gatewayMediaLink(
  link: string,
  accountId: string
): Promise<string> {
  const ref = parseOwnObjectUrl(link);
  if (ref) return signedObjectUrl(ref, { accountId });
  const problem = ownMediaUrlProblem(link, accountId);
  if (problem)
    throw new MediaLinkError(
      problem === 'signed' ? 'signed_link' : 'other_account'
    );
  return link;
}
