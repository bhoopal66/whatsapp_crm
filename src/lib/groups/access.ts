/**
 * Who may see, manage and create a WhatsApp group. Mirror of 114, 208,
 * 218 and 388 (whatsapp_group_visible_ids / _manageable_ids / _can_create)
 * — change both. It informs UI and route decisions only; the database decides.
 *
 * Nothing here sees one thing 299 decides first: the mirror of a submission
 * group (a row with its WhatsApp id in the same account) is nobody's, admins
 * included. The database leaves it out and `loadGroupForCaller` answers 404,
 * so these functions are only ever asked about ordinary groups.
 */
import {
  canCreateGroups,
  canSyncGroups as roleCanSyncGroups,
  canViewAllGroups,
  hasMinRole,
  type AccountRole,
} from '@/lib/auth/roles';

export interface GroupAccessFacts {
  createdBy: string | null;
  managerIds: readonly string[];
  /**
   * Migration 388: the owner (an auth user id) of the personal number the
   * group lives on; null or absent = a company group.
   */
  personalOwnerId?: string | null;
}

export interface GroupManageFacts extends GroupAccessFacts {
  channelId: string | null;
}

function worksGroup(userId: string, g: GroupAccessFacts): boolean {
  return g.createdBy === userId || g.managerIds.includes(userId);
}

/**
 * Admin and up: all. Viewer through team leader: groups they created or
 * manage; a team leader also those of the people they lead
 * (`ledTeamMemberIds`: members of the teams they lead). Never a guest.
 *
 * A group on a personal number (388, `personalOwnerId`) follows the
 * personal-chat rule of 191 (`canViewConversation`): admin, the owner,
 * or a team leader with `leadsOwner` (the caller leads a team the owner
 * is a member of). `leadsOwner` counts only for a team leader, as in
 * `contact_visibility_people`, which reads led teams only for owner,
 * admin and team_leader (admins pass by rank already).
 * Creating or managing it grants nothing.
 */
export function canViewGroup(args: {
  role: AccountRole;
  userId: string;
  group: GroupAccessFacts;
  ledTeamMemberIds?: readonly string[];
  /** Does the caller lead `group.personalOwnerId`? (388's leader branch.) */
  leadsOwner?: boolean;
}): boolean {
  const { role, userId, group, ledTeamMemberIds = [] } = args;
  if (canViewAllGroups(role)) return true;
  if (!hasMinRole(role, 'viewer')) return false;
  if (group.personalOwnerId) {
    return (
      group.personalOwnerId === userId ||
      (role === 'team_leader' && args.leadsOwner === true)
    );
  }
  if (worksGroup(userId, group)) return true;
  if (role !== 'team_leader') return false;
  const led = new Set(ledTeamMemberIds);
  return (
    (group.createdBy !== null && led.has(group.createdBy)) ||
    group.managerIds.some((m) => led.has(m))
  );
}

/**
 * Admin and up: all. Agent or team leader: groups they created or
 * manage, while the group still has a number. Whoever that number is
 * allocated to (218): appointing a manager is the grant for the group;
 * allocation decides only 1:1 chats and creating groups (canCreateGroup).
 *
 * A group on a personal number (388): the owner, or a team leader with
 * `leadsOwner` (the caller leads the owner), still agent or team leader and while the
 * group has a number; creating or managing it grants nothing. In the
 * CRM that set may read and reply only: member, invite, icon, manager
 * and edit actions on a personal group are refused by their routes.
 */
export function canManageGroup(args: {
  role: AccountRole;
  userId: string;
  group: GroupManageFacts;
  /** Does the caller lead `group.personalOwnerId`? (388's leader branch.) */
  leadsOwner?: boolean;
}): boolean {
  const { role, userId, group } = args;
  if (canViewAllGroups(role)) return true;
  if (role !== 'agent' && role !== 'team_leader') return false;
  if (group.channelId === null) return false;
  if (group.personalOwnerId) {
    return (
      group.personalOwnerId === userId ||
      (role === 'team_leader' && args.leadsOwner === true)
    );
  }
  return worksGroup(userId, group);
}

interface GroupNumberFacts {
  provider: string;
  is_personal?: boolean | null;
}

/**
 * May this number host groups (list, sync, read, reply)? A Whapi number
 * or any OpenWA number, company or personal (190, since 388); never
 * Meta. Mirror of 388's whatsapp_groups_guard — change both.
 */
export function canHostGroups(number: GroupNumberFacts): boolean {
  return number.provider === 'whapi' || number.provider === 'openwa';
}

/**
 * May a new group be created on this number? A Whapi or company OpenWA
 * number: a personal number hosts the groups its owner is already in,
 * but the CRM never creates one there. Mirror of 208's
 * whatsapp_group_can_create — change both.
 */
export function canCreateGroupsOn(number: GroupNumberFacts): boolean {
  return canHostGroups(number) && !number.is_personal;
}

/**
 * Agent and up, on a number they may use. The number's kind is checked
 * by canCreateGroupsOn, which narrows usableChannelIds first.
 */
export function canCreateGroup(
  role: AccountRole,
  channelId: string | null,
  usableChannelIds: readonly string[]
): boolean {
  return (
    canCreateGroups(role) &&
    channelId !== null &&
    usableChannelIds.includes(channelId)
  );
}

export function canSyncGroups(role: AccountRole): boolean {
  return roleCanSyncGroups(role);
}

export type GroupActionBlock =
  'not_allowed' | 'number_removed' | 'not_group_admin' | 'left';

/**
 * Why adding people to a group is unavailable, or null. Wider than
 * managing (2026-11-20): any staff member at agent level or above who
 * can open the group may add people; removing, promoting, settings and
 * the rest stay with its managers. WhatsApp's own rule still holds:
 * our number must be a group admin to add anyone.
 */
export function groupAddBlock(args: {
  role: AccountRole;
  group: {
    channelId: string | null;
    ourRole: 'admin' | 'member' | 'left';
  };
}): GroupActionBlock | null {
  const { role, group } = args;
  if (!hasMinRole(role, 'agent')) return 'not_allowed';
  if (group.channelId === null) return 'number_removed';
  if (group.ourRole === 'left') return 'left';
  if (group.ourRole !== 'admin') return 'not_group_admin';
  return null;
}

/**
 * Why an action on a group is unavailable, or null. `adminOnly` marks
 * the Whapi actions only a group admin may do (edit info/settings/icon,
 * add/remove/promote/demote, invite link, join requests).
 */
export function groupActionBlock(args: {
  role: AccountRole;
  userId: string;
  group: GroupManageFacts & { ourRole: 'admin' | 'member' | 'left' };
  adminOnly?: boolean;
  /** Does the caller lead `group.personalOwnerId`? (388's leader branch,
   *  passed on to `canManageGroup`.) */
  leadsOwner?: boolean;
}): GroupActionBlock | null {
  const { role, group, adminOnly = false } = args;
  if (!canViewAllGroups(role) && role !== 'agent' && role !== 'team_leader') {
    return 'not_allowed';
  }
  if (group.channelId === null) {
    return canViewAllGroups(role) || worksGroup(args.userId, group)
      ? 'number_removed'
      : 'not_allowed';
  }
  if (!canManageGroup(args)) return 'not_allowed';
  if (group.ourRole === 'left') return 'left';
  if (adminOnly && group.ourRole !== 'admin') return 'not_group_admin';
  return null;
}
