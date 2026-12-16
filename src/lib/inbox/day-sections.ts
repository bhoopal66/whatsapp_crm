// ------------------------------------------------------------
// The chat list's day headings (Today / Yesterday / Previous 7 days /
// Older), as on an email inbox. Pure. The list leads with the chats that
// need attention (and, with insights on, the pinned ones) whatever their
// time, so headings start after that leading group; a search ranks by
// match, so the caller turns them off there.
// ------------------------------------------------------------

export const DAY_SECTIONS = ['today', 'yesterday', 'week', 'older'] as const;
export type DaySection = (typeof DAY_SECTIONS)[number];

const DAY_MS = 86_400_000;

/**
 * Which heading a chat's last message falls under. `today` is local
 * midnight of the current day (the list's own `today`). No timestamp:
 * older.
 */
export function daySectionOf(
  lastMessageAt: string | null | undefined,
  today: number
): DaySection {
  const t = lastMessageAt ? Date.parse(lastMessageAt) : NaN;
  if (Number.isNaN(t)) return 'older';
  if (t >= today) return 'today';
  if (t >= today - DAY_MS) return 'yesterday';
  if (t >= today - 7 * DAY_MS) return 'week';
  return 'older';
}

/**
 * The rows that start a heading, and which. The leading rows for which
 * `leading` holds get none; from the first row after them, a heading
 * starts at that row and wherever the section changes.
 */
export function daySectionStarts<
  T extends { id: string; last_message_at?: string | null },
>(
  rows: readonly T[],
  leading: (row: T) => boolean,
  today: number
): Map<string, DaySection> {
  const starts = new Map<string, DaySection>();
  let i = 0;
  while (i < rows.length && leading(rows[i]!)) i++;
  let previous: DaySection | null = null;
  for (; i < rows.length; i++) {
    const row = rows[i]!;
    const section = daySectionOf(row.last_message_at, today);
    if (section !== previous) starts.set(row.id, section);
    previous = section;
  }
  return starts;
}
