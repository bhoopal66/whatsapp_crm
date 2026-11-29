// ============================================================
// @mention members of a group chat: the list the composer's "@" picker
// reads, for work groups (114) and submission groups (115). Pure; the
// hook `use-group-mention-members.ts` does the fetching.
// ============================================================

export interface MentionMember {
  /** Digits only, with country code, no `+`. */
  waId: string;
  name: string | null;
  kind: 'staff' | 'contact' | null;
}

export type MentionTarget = { kind: 'group' | 'submission'; groupId: string };

/** The name when known, else the number as `+<digits>`. */
export function mentionLabel(m: MentionMember): string {
  const name = m.name?.trim();
  return name ? name : `+${m.waId}`;
}

export function membersByWaId(
  list: readonly MentionMember[]
): Map<string, MentionMember> {
  return new Map(list.map((m) => [m.waId, m]));
}

export const mentionTargetKey = (t: MentionTarget) => `${t.kind}:${t.groupId}`;

/**
 * Only members someone can be @mentioned as: a real phone number (a
 * hidden `…@lid` member has none), none of our own numbers, each once.
 */
export function mentionableMembers(
  list: readonly MentionMember[],
  ownNumbers: readonly string[] = []
): MentionMember[] {
  const own = new Set(ownNumbers.map((n) => n.replace(/\D/g, '')));
  const seen = new Set<string>();
  return list.filter((m) => {
    if (!/^\d{6,15}$/.test(m.waId) || own.has(m.waId) || seen.has(m.waId))
      return false;
    seen.add(m.waId);
    return true;
  });
}
