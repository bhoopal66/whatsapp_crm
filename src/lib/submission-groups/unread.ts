/**
 * The sidebar's Submission groups figure: how many groups have unread
 * messages, as the Work groups row counts them. `sg_unread_by_group()`
 * (migration 173) answers one row per group, `{ group_id, unread }`; the
 * old `sg_unread_count` is the sum of the same rows, so visibility and
 * read rules are the same, only the unit changes.
 *
 * `null` when the answer is not a list, so the caller keeps its last
 * count rather than showing 0.
 */
export function countUnreadGroups(data: unknown): number | null {
  if (!Array.isArray(data)) return null;
  const groups = new Set<string>();
  for (const row of data) {
    if (!row || typeof row !== 'object') continue;
    const { group_id, unread } = row as {
      group_id?: unknown;
      unread?: unknown;
    };
    if (
      typeof group_id === 'string' &&
      typeof unread === 'number' &&
      unread > 0
    ) {
      groups.add(group_id);
    }
  }
  return groups.size;
}
