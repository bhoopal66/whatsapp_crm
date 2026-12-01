/**
 * A short-lived pass to one chat-media object for one person, handed out
 * by a screen that decides access its own way: the case desk tray and
 * intake previews (the desk's SQL), and case file downloads (the case's
 * rules). `/api/media` admits the pass's holder to that one object
 * without asking `customer_media_visible` (migration 382), which would refuse
 * a desk worker a document from a chat they are not in.
 *
 * `<expiry seconds>.<HMAC-SHA256 base64url>` over the user id, the object
 * path and the expiry, keyed from ENCRYPTION_KEY (a derived key, so the
 * pass reveals nothing about the key that encrypts tokens). Bound to the
 * person: a forwarded link opens nothing for anyone else. Server-only.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

import {
  browserMediaUrl,
  parseOwnObjectPath,
  parseOwnObjectUrl,
} from './own-object';

export const MEDIA_GRANT_PARAM = 'g';
/**
 * A working day. Archived case tabs and the submission-group archive never
 * re-read, so a pass that ran out sooner left their files "unavailable" in a
 * tab left open. A pass only ever admits the person the screen already
 * admitted, to that one file: the length is how long a file already shown
 * stays openable after their access is taken away.
 */
export const MEDIA_GRANT_TTL_SECONDS = 8 * 60 * 60;
/**
 * Expiries are rounded up to this step, so every read within one step mints
 * the SAME link: a re-read (a new message, the 30 s refresh) then leaves an
 * `<audio>` that is playing alone instead of restarting it, and pictures
 * are not fetched again.
 */
export const MEDIA_GRANT_STEP_SECONDS = 15 * 60;
const MAX_TOKEN = 128;

function grantKey(secret: string | undefined): Buffer | null {
  if (!secret || secret.length < 32) return null;
  return createHmac('sha256', secret).update('taamul/media-grant/v1').digest();
}

function sign(key: Buffer, userId: string, path: string, exp: number) {
  return createHmac('sha256', key)
    .update(`${userId}\n${path}\n${exp}`)
    .digest('base64url');
}

/** A pass for `userId` to `path` (a chat-media object path), or null with no key. */
export function mintMediaGrant(
  userId: string,
  path: string,
  nowMs: number = Date.now(),
  secret: string | undefined = process.env.ENCRYPTION_KEY
): string | null {
  const key = grantKey(secret);
  if (!key || !userId || !path) return null;
  const exp =
    Math.ceil(
      (Math.floor(nowMs / 1000) + MEDIA_GRANT_TTL_SECONDS) /
        MEDIA_GRANT_STEP_SECONDS
    ) * MEDIA_GRANT_STEP_SECONDS;
  return `${exp}.${sign(key, userId, path, exp)}`;
}

/** Whether `token` is a live pass for this person and this object. */
export function verifyMediaGrant(
  token: string | null | undefined,
  userId: string,
  path: string,
  nowMs: number = Date.now(),
  secret: string | undefined = process.env.ENCRYPTION_KEY
): boolean {
  if (!token || token.length > MAX_TOKEN || !userId || !path) return false;
  const match = /^(\d{1,12})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!match) return false;
  const exp = Number(match[1]);
  if (!(exp * 1000 > nowMs)) return false;
  // Never longer than a pass is minted for: a stolen key cannot mint
  // one that outlives its rotation by years.
  if (
    exp * 1000 - nowMs >
    (MEDIA_GRANT_TTL_SECONDS + MEDIA_GRANT_STEP_SECONDS + 60) * 1000
  )
    return false;
  const key = grantKey(secret);
  if (!key) return false;
  const want = Buffer.from(sign(key, userId, path, exp));
  const got = Buffer.from(match[2]);
  return want.length === got.length && timingSafeEqual(want, got);
}

export interface GrantedLink {
  url: string;
  expiresAt: string;
}

/**
 * The app link to a stored chat-media URL, carrying a pass for `userId`;
 * null for anything that is not one of our chat-media objects, or with no
 * key to sign with.
 */
export function grantedChatMediaLink(
  storedUrl: string | null | undefined,
  userId: string,
  nowMs: number = Date.now()
): GrantedLink | null {
  const ref = parseOwnObjectUrl(storedUrl);
  if (!ref || ref.bucket !== 'chat-media') return null;
  const token = mintMediaGrant(userId, ref.path, nowMs);
  if (!token) return null;
  const base = browserMediaUrl(storedUrl!);
  const exp = Number(token.split('.')[0]);
  return {
    url: `${base}${base.includes('?') ? '&' : '?'}${MEDIA_GRANT_PARAM}=${token}`,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

/**
 * An app link already made (`/api/media/chat-media/…`, as a store hands it
 * to a screen) with a pass for `userId` added; any other link unchanged.
 */
export function withMediaGrant(
  link: string,
  userId: string,
  nowMs: number = Date.now()
): string {
  const prefix = '/api/media/';
  if (!link.startsWith(prefix)) return link;
  const [pathPart] = link.slice(prefix.length).split('?');
  const ref = parseOwnObjectPath(pathPart);
  if (!ref || ref.bucket !== 'chat-media') return link;
  const token = mintMediaGrant(userId, ref.path, nowMs);
  if (!token) return link;
  return `${link}${link.includes('?') ? '&' : '?'}${MEDIA_GRANT_PARAM}=${token}`;
}

/**
 * A group message's `media` jsonb (`{ link, … }`) with `link`, when it names
 * one of our chat-media objects, replaced by the app link carrying a pass
 * for `userId` (`groupMediaView` takes that link as it is). Anything else,
 * a gateway's link included, comes back unchanged. For a route that read the
 * message on the service role or through an audited archive, where the
 * group's RLS that `customer_media_visible` asks would not admit the
 * reader (an ENDED group, a case worker outside the group).
 */
export function withGroupMediaGrant(
  media: unknown,
  userId: string,
  nowMs: number = Date.now()
): unknown {
  if (media === null || typeof media !== 'object' || Array.isArray(media))
    return media;
  const link = (media as { link?: unknown }).link;
  if (typeof link !== 'string') return media;
  const granted = grantedChatMediaLink(link, userId, nowMs);
  return granted ? { ...media, link: granted.url } : media;
}
