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
 * The person a list is narrowed to (My chats), or null for "whatever RLS
 * returns". Only the plain /inbox narrows. The Team view and a
 * department inbox are the wide lists. The Campaign inbox (migration
 * 067) holds chats nobody is assigned to (`inCampaignInbox`), so
 * narrowing it to "assigned to me" would leave it empty for every owner
 * and admin, the only people who can open it.
 */
export function myChatsUserId(
  role: AccountRole | null,
  userId: string | null,
  view: { teamView: boolean; departmentView: boolean; campaignView: boolean }
): string | null {
  if (view.teamView || view.departmentView || view.campaignView) return null;
  return narrowsToMyChats(role) ? userId : null;
}

/**
 * Whether a list carries the My chats / Team switch. Not an HR inbox,
 * which has its own header. And not the Campaign inbox, which is neither
 * view: its chats are assigned to nobody, so "My chats" lit above them
 * said something untrue (the switch used to read "Company" there).
 */
export function showsInboxViewSwitch(list: {
  hrHeader: boolean;
  campaignOnly: boolean;
}): boolean {
  return !list.hrHeader && !list.campaignOnly;
}

/**
 * Why a My chats list is empty, for the sentence it shows:
 * 'nothing-assigned' when nothing is typed and no filter is on (nothing
 * is assigned to this person); 'no-match' when a search found nothing
 * here, with or without a filter on (the search wins: the customer
 * looked for may be someone else's, so the sentence names the Team
 * view); null when the list is not My chats or a filter alone emptied
 * it ("No conversations found").
 */
export type MyChatsEmpty = 'nothing-assigned' | 'no-match' | null;

export function myChatsEmpty(
  restrictToUserId: string | null,
  search: string,
  noFilters: boolean
): MyChatsEmpty {
  if (!restrictToUserId) return null;
  if (search.trim() !== '') return 'no-match';
  return noFilters ? 'nothing-assigned' : null;
}
