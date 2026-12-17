/**
 * Words for the person behind an id. Row-level security hides some
 * colleagues (449), so an id without a name is somebody, not nobody.
 */
export function personLabel(
  id: string | null | undefined,
  nameOf: (id: string) => string | null | undefined,
  words: { hidden: string; nobody: string }
): string {
  return id ? nameOf(id)?.trim() || words.hidden : words.nobody;
}

/**
 * The same for an answer that carries only a name: null is nobody, an
 * empty one is somebody this reader may not know.
 */
export function nameLabel(
  name: string | null,
  words: { hidden: string; nobody: string }
): string {
  return name === null ? words.nobody : name.trim() || words.hidden;
}

/** A picker's people, plus the one now chosen when the list lacks them. */
export function withChosenPerson(
  people: ReadonlyArray<{ id: string; name: string }>,
  chosen: string | null,
  hidden: string
): ReadonlyArray<{ id: string; name: string }> {
  return !chosen || people.some((p) => p.id === chosen)
    ? people
    : [...people, { id: chosen, name: hidden }];
}
