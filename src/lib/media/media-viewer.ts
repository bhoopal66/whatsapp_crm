/**
 * Who is asking `/api/media` for a file. A chat draws thirty pictures at
 * once, and asking the auth service and the database for each would be a
 * hundred round trips, so the answer for one access token is kept for a
 * few seconds (a deactivated person keeps opening files for that long).
 * The key is a hash of the token; the token itself is never kept.
 */
import { createHash } from 'node:crypto';

import type { AccountRole } from '@/lib/auth/roles';

export interface MediaViewer {
  accountId: string;
  role: AccountRole;
  /** The auth user id: who a per-chat check or a media pass is for. */
  userId?: string;
}

export const VIEWER_TTL_MS = 20_000;
export const VIEWER_CACHE_MAX = 500;
/** An entry for another workspace is asked again after this long. */
export const VIEWER_RECHECK_MS = 1_000;

interface Entry {
  at: number;
  viewer: Promise<MediaViewer>;
}

const cache = new Map<string, Entry>();

export function clearMediaViewers(): void {
  cache.clear();
}

/**
 * The verified caller behind `token`, loaded by `load` (which must verify
 * the same token). `accountId` is the workspace the file belongs to: a
 * kept answer for another one is checked again, because the person may
 * have switched workspace since. A failed load is never kept.
 */
export function mediaViewer(
  token: string,
  accountId: string,
  load: () => Promise<MediaViewer>,
  now: () => number = Date.now
): Promise<MediaViewer> {
  const key = createHash('sha256').update(token).digest('base64');
  const held = cache.get(key);
  const age = held ? now() - held.at : Infinity;
  if (held && age < VIEWER_RECHECK_MS) return held.viewer;
  if (held && age < VIEWER_TTL_MS) {
    return held.viewer.then((v) =>
      v.accountId === accountId ? v : refresh(key, held, load, now)
    );
  }
  return refresh(key, held, load, now);
}

function refresh(
  key: string,
  replaced: Entry | undefined,
  load: () => Promise<MediaViewer>,
  now: () => number
): Promise<MediaViewer> {
  // Another request of the same burst has replaced it already.
  const current = cache.get(key);
  if (current && current !== replaced) return current.viewer;
  cache.delete(key);
  while (cache.size >= VIEWER_CACHE_MAX) {
    cache.delete(cache.keys().next().value as string);
  }
  const entry: Entry = { at: now(), viewer: load() };
  cache.set(key, entry);
  entry.viewer.catch(() => {
    if (cache.get(key) === entry) cache.delete(key);
  });
  return entry.viewer;
}
