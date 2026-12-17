import type { ChannelKind, ChatPerson } from './types';

/**
 * Who in a channel's list of people is named, and how many are only
 * counted (449). An announcement channel names the people the viewer may
 * see; any other channel names everybody, as its members know each other.
 * Somebody missing from the people list (they left) is counted.
 */
export function namedPeople<T>(
  kind: ChannelKind,
  rows: readonly T[],
  idOf: (row: T) => string,
  peopleById: ReadonlyMap<string, Pick<ChatPerson, 'listed'>>
): { named: T[]; others: number } {
  const named = rows.filter((row) => {
    const person = peopleById.get(idOf(row).toLowerCase());
    return !!person && (kind !== 'team' || person.listed);
  });
  return { named, others: rows.length - named.length };
}
