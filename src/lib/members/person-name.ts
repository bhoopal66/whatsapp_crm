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

export interface PeopleEntry {
  /** One person, or every hidden one of a kind. */
  ids: string[];
  /** Null for the hidden: the caller words them ("3 colleagues"). */
  name: string | null;
}

/**
 * A list of people for a screen: each named one, then the hidden ones as
 * a single entry, since nothing tells them apart. `kindOf` keeps apart
 * hidden people the list says something different about (an answer).
 */
export function foldHidden(
  userIds: readonly string[],
  nameOf: (userId: string) => string | null | undefined,
  kindOf: (userId: string) => string = () => ''
): PeopleEntry[] {
  const named: PeopleEntry[] = [];
  const hidden = new Map<string, string[]>();
  for (const id of userIds) {
    const name = nameOf(id);
    if (name) named.push({ ids: [id], name });
    else hidden.set(kindOf(id), [...(hidden.get(kindOf(id)) ?? []), id]);
  }
  return [
    ...named,
    ...[...hidden.values()].map((ids) => ({ ids, name: null })),
  ];
}
