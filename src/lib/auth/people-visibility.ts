import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Whom the signed-in person may see (migration 449), for a route that
 * names people with the service role. `db` is the caller's own client:
 * the function answers for auth.uid(), so the service role sees nobody.
 * Throws when it cannot be read, so a failure never shows a name.
 */
export async function visiblePeople(
  db: SupabaseClient
): Promise<ReadonlySet<string>> {
  const { data, error } = await db.rpc('visible_people_ids');
  if (error) throw new Error(`visible_people_ids: ${error.message}`);
  if (!Array.isArray(data)) throw new Error('visible_people_ids: no list');
  return new Set(data.map((id) => String(id).toLowerCase()));
}

export const maySee = (visible: ReadonlySet<string>, userId: string) =>
  visible.has(userId.toLowerCase());

/**
 * A person's name for this caller: '' for somebody they may not see, so a
 * screen can still tell "somebody" from "nobody" (null).
 */
export const shownName = (
  visible: ReadonlySet<string>,
  userId: string | null,
  name: string | null
) => (userId !== null && !maySee(visible, userId) ? '' : name);

/** The answer to a request that names somebody the caller may not see. */
export const CHOOSE_VISIBLE = 'Choose people you can see';

/** The entries of a map by user id that the caller may see. */
export function onlyVisible<T>(
  byUser: ReadonlyMap<string, T>,
  visible: ReadonlySet<string>
): Map<string, T> {
  return new Map([...byUser].filter(([id]) => maySee(visible, id)));
}
