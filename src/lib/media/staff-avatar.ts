import { publicSupabaseUrl } from '@/lib/supabase/urls';

const MARKER = '/storage/v1/object/public/avatars/';

/**
 * A colleague's picture: the object their row names in our public
 * `avatars` bucket, on our own Storage whatever host the row says. A
 * person writes their own `avatar_url`; an outside address there would
 * tell its host who has that row on screen, and when. Null otherwise.
 */
export function staffAvatarUrl(
  stored: string | null | undefined
): string | null {
  if (!stored || stored.length > 1024) return null;
  const at = stored.indexOf(MARKER);
  const base = publicSupabaseUrl();
  if (at < 0 || !base) return null;
  const object = stored.slice(at + MARKER.length).replace(/\?v=\d{1,20}$/, '');
  if (!/^[\w-]+(?:\/[\w-][\w.-]*)+$/.test(object) || object.includes('..'))
    return null;
  return `${base.replace(/\/+$/, '')}${MARKER}${object}`;
}
