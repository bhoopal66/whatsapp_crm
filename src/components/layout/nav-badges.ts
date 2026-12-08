/**
 * Pure rules for the sidebar's number badges.
 *
 * A folded group hides its rows and so their badges; the heading carries
 * their sum instead. Only the personal figure counts: the team's unread
 * on the Inbox row is a second, separate badge and is not added in.
 */

/** Sum of the visible rows' badge counts (missing or negative = 0). */
export function sumGroupBadge(
  hrefs: readonly string[],
  countFor: (href: string) => number | null | undefined
): number {
  let total = 0;
  for (const href of hrefs) {
    const n = countFor(href);
    if (typeof n === 'number' && Number.isFinite(n) && n > 0) total += n;
  }
  return total;
}

/**
 * The team's unread as the Inbox row's second badge: only for people
 * with the team view, and only when it says more than the personal badge
 * (My chats, `narrowsToMyChats`). Two equal figures side by side made the
 * row's label wrap, so a team count that adds nothing is left out.
 */
export function teamInboxBadgeCount(
  hasTeamView: boolean,
  teamUnread: number,
  personalUnread: number
): number {
  return hasTeamView && teamUnread > personalUnread ? teamUnread : 0;
}

/**
 * How a row shows its number. The two WhatsApp group rows write it as
 * text in brackets after the label ("Work groups (3)", the product
 * owner's call); every other row, and a folded heading's sum, keeps the
 * round pill.
 */
const BRACKET_BADGE_HREFS: ReadonlySet<string> = new Set([
  '/groups',
  '/submission-groups',
]);

export function badgeStyleFor(href: string): 'pill' | 'brackets' {
  return BRACKET_BADGE_HREFS.has(href) ? 'brackets' : 'pill';
}

/** "(3)" for a bracket badge, capped at "(99+)"; null (hidden) at 0. */
export function bracketText(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null;
  return `(${count > 99 ? '99+' : count})`;
}
