/** Most mentions one group send carries. */
export const MENTIONS_MAX = 50;

const PHONE_DIGITS = /^\d{8,15}$/;

/**
 * The `mentions` a group send may carry: phone numbers (digits only, country
 * code, no '+') that the text really contains as `@<digits>` not followed by
 * another digit. Anything else is dropped, never refused — a bad `mentions`
 * value must not fail the send.
 */
export function normalizeMentions(text: string, raw: unknown): string[] {
  if (!Array.isArray(raw) || typeof text !== 'string') return [];
  const out: string[] = [];
  for (const entry of raw) {
    if (out.length >= MENTIONS_MAX) break;
    if (typeof entry !== 'string') continue;
    const digits = entry.trim().replace(/^\+/, '');
    if (!PHONE_DIGITS.test(digits) || out.includes(digits)) continue;
    if (!new RegExp(`@${digits}(?!\\d)`).test(text)) continue;
    out.push(digits);
  }
  return out;
}

// ---------- the composer's "@" picker ----------

/** A member picked in the composer: shown as `@label`, sent as `@waId`. */
export interface PickedGroupMention {
  label: string;
  waId: string;
}

/** Members whose name or number contains `query` (case-insensitive). */
export function matchMentionMembers<
  T extends { waId: string; name: string | null },
>(members: readonly T[], query: string, limit = 8): T[] {
  const q = query.trim().toLowerCase().replace(/^\+/, '');
  const out: T[] = [];
  for (const m of members) {
    if (out.length >= limit) break;
    if (
      !q ||
      (m.name ?? '').toLowerCase().includes(q) ||
      m.waId.includes(q.replace(/\D/g, '') || '\u0000')
    )
      out.push(m);
  }
  return out;
}

/**
 * The label a newly picked member is shown with: their own label, unless
 * another person already picked into this message has it, then with the
 * number's last four digits ("Ali 4567"), so each `@label` names one
 * person when it is sent.
 */
export function uniqueMentionLabel(
  label: string,
  waId: string,
  picked: readonly PickedGroupMention[]
): string {
  const taken = (l: string) =>
    picked.some((p) => p.label === l && p.waId !== waId);
  if (!taken(label)) return label;
  const withTail = `${label} ${waId.slice(-4)}`;
  return taken(withTail) ? `${label} ${waId}` : withTail;
}

/**
 * Replaces the `@query` that starts at `start` (and runs to the caret)
 * with `@label ` and returns the new text and the caret after the space.
 */
export function insertGroupMention(
  text: string,
  start: number,
  caret: number,
  label: string
): { text: string; caret: number } {
  const inserted = `@${label} `;
  return {
    text: text.slice(0, start) + inserted + text.slice(caret),
    caret: start + inserted.length,
  };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * What is sent: each picked `@label` still in the text becomes
 * `@<digits>`, and those numbers are the mentions. A label the person
 * edited away is simply not a mention any more. Longer labels first, so
 * "@Ali Khan" is never read as "@Ali".
 */
export function serializeGroupMentions(
  text: string,
  picked: readonly PickedGroupMention[]
): { text: string; mentions: string[] } {
  let out = text;
  const found: { waId: string; at: number }[] = [];
  const byLength = [...picked].sort((a, b) => b.label.length - a.label.length);
  for (const p of byLength) {
    const re = new RegExp(`@${escapeRe(p.label)}(?![\\p{L}\\p{N}])`, 'gu');
    out = out.replace(re, (match, offset: number) => {
      found.push({ waId: p.waId, at: offset });
      return `@${p.waId}`;
    });
  }
  const mentions = [
    ...new Set(found.sort((a, b) => a.at - b.at).map((f) => f.waId)),
  ];
  return { text: out, mentions };
}

// ---------- showing a sent or received message ----------

export type MentionSegment =
  | { type: 'text'; text: string }
  | { type: 'mention'; waId: string; label: string };

/**
 * A message body cut into text and `@<digits>` mentions, each mention
 * labelled with the member's name when known, else `+<digits>`.
 */
export function mentionSegments(
  body: string,
  nameOf: (waId: string) => string | null | undefined
): MentionSegment[] {
  const out: MentionSegment[] = [];
  const re = /@(\d{8,15})(?!\d)/g;
  let at = 0;
  for (let m = re.exec(body); m; m = re.exec(body)) {
    if (m.index > at) out.push({ type: 'text', text: body.slice(at, m.index) });
    const waId = m[1];
    const name = nameOf(waId)?.trim();
    out.push({ type: 'mention', waId, label: name || `+${waId}` });
    at = m.index + m[0].length;
  }
  if (at < body.length) out.push({ type: 'text', text: body.slice(at) });
  return out;
}
