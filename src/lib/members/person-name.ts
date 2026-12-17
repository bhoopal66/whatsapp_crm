/**
 * The name a screen shows for whoever a record names. Row-level security
 * gives no profile of a person the viewer may not see (migration 449), so
 * an id without a name reads `colleague`: somebody is there. Null when the
 * record names nobody, and while the members list is not loaded.
 */
export function personName(
  userId: string | null | undefined,
  nameOf: (userId: string) => string | null | undefined,
  loaded: boolean,
  colleague: string
): string | null {
  if (!userId) return null;
  return nameOf(userId) || (loaded ? colleague : null);
}
