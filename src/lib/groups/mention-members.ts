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
    if (!/^\d{8,15}$/.test(m.waId) || own.has(m.waId) || seen.has(m.waId))
      return false;
    seen.add(m.waId);
    return true;
  });
}

/** Builds the list from numbers and the names found for them. */
export function toMentionMembers(
  waIds: readonly string[],
  names: {
    staff?: ReadonlyMap<string, string>;
    contacts?: ReadonlyMap<string, string>;
  },
  ownNumbers: readonly string[] = []
): MentionMember[] {
  const list = waIds.map((waId): MentionMember => {
    const staff = names.staff?.get(waId)?.trim();
    if (staff) return { waId, name: staff, kind: 'staff' };
    const contact = names.contacts?.get(waId)?.trim();
    if (contact) return { waId, name: contact, kind: 'contact' };
    return { waId, name: null, kind: null };
  });
  return mentionableMembers(list, ownNumbers);
}

const str = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() ? v : null;

/**
 * A work group's members from its page answer (GET
 * /api/whatsapp/groups/[id]): `participants[].wa_id` and `contact_name`,
 * minus `own_wa_id`. Anything malformed is skipped, never thrown.
 */
export function workGroupMentionMembers(raw: unknown): MentionMember[] {
  const body = (raw ?? {}) as { participants?: unknown; own_wa_id?: unknown };
  const rows = Array.isArray(body.participants) ? body.participants : [];
  const waIds: string[] = [];
  const contacts = new Map<string, string>();
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const p = r as { wa_id?: unknown; contact_name?: unknown };
    const waId = str(p.wa_id);
    if (!waId) continue;
    waIds.push(waId);
    const name = str(p.contact_name);
    if (name) contacts.set(waId, name);
  }
  const own = str(body.own_wa_id);
  return toMentionMembers(waIds, { contacts }, own ? [own] : []);
}

/** A submission group's members (GET /api/submission-groups/[id]/participants). */
export function parseMentionMembers(raw: unknown): MentionMember[] {
  const rows = (raw as { members?: unknown } | null)?.members;
  if (!Array.isArray(rows)) return [];
  const list: MentionMember[] = [];
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const m = r as { waId?: unknown; name?: unknown; kind?: unknown };
    const waId = str(m.waId);
    if (!waId) continue;
    list.push({
      waId,
      name: str(m.name),
      kind: m.kind === 'staff' || m.kind === 'contact' ? m.kind : null,
    });
  }
  return mentionableMembers(list);
}

/** Where a target's members are read from. */
export function mentionMembersUrl(t: MentionTarget): string {
  const id = encodeURIComponent(t.groupId);
  return t.kind === 'group'
    ? `/api/whatsapp/groups/${encodeURIComponent(id)}`
    : `/api/submission-groups/${encodeURIComponent(id)}/participants`;
}

/**
 * One read of a target's members for the "@" picker; null on any failure
 * (the picker says it could not load them). Never throws.
 */
export async function fetchMentionMembers(
  t: MentionTarget,
  fetchImpl: typeof fetch = fetch
): Promise<MentionMember[] | null> {
  try {
    const res = await fetchImpl(mentionMembersUrl(t), { cache: 'no-store' });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    return t.kind === 'group'
      ? workGroupMentionMembers(body)
      : parseMentionMembers(body);
  } catch {
    return null;
  }
}
