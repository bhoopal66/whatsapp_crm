/**
 * The per-chat answer for one person and one object (migration 380's
 * `customer_media_visible`, asked under the person's own row-level security),
 * kept a few seconds: a voice note or video is fetched in several Range
 * requests, and a chat redraws its pictures. Keyed by a hash of the
 * access token and the path; the token itself is never kept. A refusal is
 * kept as briefly as a yes, and a failed question is never kept.
 */
import { createHash } from 'node:crypto';

export const CHECK_TTL_MS = 20_000;
export const CHECK_CACHE_MAX = 2000;

interface Entry {
  at: number;
  answer: Promise<boolean>;
}

const cache = new Map<string, Entry>();

export function clearChatMediaChecks(): void {
  cache.clear();
}

export function chatMediaCheck(
  token: string,
  path: string,
  ask: () => Promise<boolean>,
  now: () => number = Date.now
): Promise<boolean> {
  const key = createHash('sha256')
    .update(token)
    .update('\n')
    .update(path)
    .digest('base64');
  const held = cache.get(key);
  if (held && now() - held.at < CHECK_TTL_MS) return held.answer;
  cache.delete(key);
  while (cache.size >= CHECK_CACHE_MAX) {
    cache.delete(cache.keys().next().value as string);
  }
  const entry: Entry = { at: now(), answer: ask() };
  cache.set(key, entry);
  entry.answer.catch(() => {
    if (cache.get(key) === entry) cache.delete(key);
  });
  return entry.answer;
}
