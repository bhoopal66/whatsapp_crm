import { hasMinRole, type AccountRole } from '@/lib/auth/roles';

/**
 * Whether this viewer's /inbox is "My chats": narrowed to the chats
 * assigned to them, their own personal chats and the chats shared with
 * them (`restrictToUserGroup`). Everyone with the Team view to fall back
 * on is narrowed (team leader, admin, owner): the wide list lives at
 * /team-inbox for them. An agent or viewer has no Team view, so their
 * /inbox stays whatever RLS returns.
 *
 * The one rule the page, the sidebar's Inbox count and the links read,
 * so the three cannot drift apart.
 */
export function narrowsToMyChats(role: AccountRole | null): boolean {
  return !!role && hasMinRole(role, 'team_leader');
}

/**
 * The inbox that lists everything RLS hands this viewer: /team-inbox for
 * whoever's /inbox is narrowed ({@link narrowsToMyChats}), else /inbox.
 * A link carrying a count or filter over other people's chats opens it.
 */
export function wideInboxPath(
  role: AccountRole | null
): '/inbox' | '/team-inbox' {
  return narrowsToMyChats(role) ? '/team-inbox' : '/inbox';
}

/**
 * Whether an empty list is an empty My chats, as opposed to a search or
 * filter that matched nothing: narrowed, nothing typed, no filter on.
 * The list then says that nothing is assigned to this person and names
 * the Team view, instead of "No conversations found".
 */
export function isMyChatsEmpty(
  restrictToUserId: string | null,
  search: string,
  noFilters: boolean
): boolean {
  return !!restrictToUserId && search.trim() === '' && noFilters;
}
