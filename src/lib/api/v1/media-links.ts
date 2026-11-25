// ============================================================
// File links in the public API's answers.
//
// A row stores the canonical name of a file (`own-object.ts`), which the
// private bucket opens for nobody. An API client gets a signed link for
// its own account's file, good for a day; any other link as it is; null
// when a link cannot be made, so one file never fails a whole list.
// ============================================================

import { parseOwnObjectUrl } from '@/lib/media/own-object';
import { signedObjectUrl } from '@/lib/media/own-object-server';

export const OUTWARD_LINK_TTL_SECONDS = 24 * 60 * 60;
/** Links made at a time; a page holds up to a hundred. */
const AT_ONCE = 8;

export async function outwardMediaUrl(
  url: string | null | undefined,
  accountId: string
): Promise<string | null> {
  if (!url) return null;
  const ref = parseOwnObjectUrl(url);
  if (!ref) return url;
  try {
    return await signedObjectUrl(ref, {
      accountId,
      ttlSeconds: OUTWARD_LINK_TTL_SECONDS,
    });
  } catch (err) {
    console.error(
      '[api/v1] a file link could not be made:',
      err instanceof Error ? err.name : 'unknown'
    );
    return null;
  }
}

/** The rows with `key` made outward, in order. */
export async function withOutwardMedia<
  K extends string,
  T extends Record<K, string | null>,
>(rows: T[], key: K, accountId: string): Promise<T[]> {
  const out = [...rows];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(AT_ONCE, out.length) }, async () => {
      while (next < out.length) {
        const i = next++;
        out[i] = {
          ...out[i],
          [key]: await outwardMediaUrl(out[i][key], accountId),
        };
      }
    })
  );
  return out;
}
