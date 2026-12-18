// ============================================================
// Account role helpers — pure, unit-testable, no I/O.
//
// Mirrors the `account_role_enum` Postgres type from migration
// 017_account_sharing.sql (plus `bank_guest`, 082). The hierarchy is
// intentionally a flat ordinal (owner=5 … viewer=1, bank_guest=0) —
// it matches the ladder in `is_account_member(account_id, min_role)`
// and `current_role_rank()` as rewritten by 083_workspaces.sql, so
// server-side TypeScript guards and database-side RLS speak the same
// language.
//
// Predicates (`canManageMembers`, `canEditSettings`, …) are the
// single source of truth for "what can this role do?" — both
// API route guards and UI gates should call them rather than
// open-coding their own role checks. That keeps role-policy
// changes a one-file diff.
// ============================================================

export type AccountRole =
  'owner' | 'admin' | 'team_leader' | 'agent' | 'viewer' | 'bank_guest';

/** Ordered list of every valid role, lowest privilege first. */
export const ACCOUNT_ROLES: readonly AccountRole[] = [
  'bank_guest',
  'viewer',
  'agent',
  'team_leader',
  'admin',
  'owner',
] as const;

/**
 * Roles an admin may give a person, highest first: every role but
 * `owner` (an account has exactly one, moved by `transfer_ownership`).
 * The create-login dialog, the invite dialog, the roster's inline role
 * change and the members API all offer exactly this list, so a role
 * can never be reachable one way and not another. `team_leader` is a
 * real role (migration 044), not derived from Teams: appointing a team
 * leader does not change anyone's role.
 */
export const ASSIGNABLE_ROLES = [
  'admin',
  'team_leader',
  'agent',
  'viewer',
] as const satisfies readonly AccountRole[];

export type AssignableRole = (typeof ASSIGNABLE_ROLES)[number];

/**
 * The account's own people, lowest privilege first: every role but
 * `bank_guest`. A list of people who work the CRM — assignees, team
 * members, number allocations — offers only these.
 */
export const STAFF_ROLES = [
  'viewer',
  'agent',
  'team_leader',
  'admin',
  'owner',
] as const satisfies readonly AccountRole[];

/**
 * A partner bank's officer (migrations 082/083): a membership that
 * sees none of the inbox, contacts, deals or settings. Rank 0, below
 * viewer, so `hasMinRole` and every capability predicate below are
 * false for it; SQL gives the guest no `current_account_id()`, which
 * closes every account-scoped policy.
 */
export function isBankGuest(role: AccountRole | null | undefined): boolean {
  return role === 'bank_guest';
}

/**
 * Numeric rank of a role. Higher = more privileged. Mirrors the
 * CASE expression in `is_account_member` so JS/SQL stay aligned.
 */
export function roleRank(role: AccountRole): number {
  switch (role) {
    case 'owner':
      return 5;
    case 'admin':
      return 4;
    // Between agent and admin: runs a team's work, configures nothing
    // account-wide. Inserting a rung shifts the numbers above it; only
    // the relative order is meaningful, and `is_account_member`
    // compares the same ladder against itself on both sides.
    case 'team_leader':
      return 3;
    case 'agent':
      return 2;
    case 'viewer':
      return 1;
    // Below every staff role: never an `is_account_member` (083).
    case 'bank_guest':
      return 0;
  }
}

/**
 * True iff `role` is at least as privileged as `min`. Use this
 * for any "user has at least admin" / "at least agent" checks.
 */
export function hasMinRole(role: AccountRole, min: AccountRole): boolean {
  return roleRank(role) >= roleRank(min);
}

/** Type-narrow an unknown string into a valid `AccountRole`. */
export function isAccountRole(value: unknown): value is AccountRole {
  return (
    typeof value === 'string' &&
    (ACCOUNT_ROLES as readonly string[]).includes(value)
  );
}

// ============================================================
// Capability predicates
//
// Every UI gate and API route guard should call one of these
// instead of comparing role strings inline. Adding a capability
// = one new predicate here + one call site change per consumer.
// ============================================================

/**
 * Owner / admin: the whole roster — change roles, deactivate, remove —
 * and add people with any role. Ownership moves only by transfer.
 */
export function canManageMembers(role: AccountRole): boolean {
  return hasMinRole(role, 'admin');
}

/**
 * Owner / admin: take someone out of the workspace. An admin is removed
 * only by the owner (migration 287, `remove_account_member`, which also
 * refuses someone lowered from admin in the last 7 days).
 */
export function canRemoveMember(
  caller: AccountRole,
  target: AccountRole
): boolean {
  if (!canManageMembers(caller) || target === 'owner') return false;
  return target !== 'admin' || caller === 'owner';
}

/**
 * Owner / admin: set the password of someone they strictly outrank in
 * this workspace. An admin sets a team leader's, agent's, viewer's or
 * bank guest's password, never another admin's or the owner's; the owner
 * anyone's; nobody their own (that is Settings → Login & security).
 * Only the roster's button follows this: the login is shared by every
 * workspace the person is in, so `authorize_member_password_change`
 * (migration 140) also checks the caller outranks them in each of the
 * others, which this screen cannot see.
 */
export function canChangePasswordOf(
  caller: AccountRole,
  target: AccountRole
): boolean {
  return canManageMembers(caller) && roleRank(caller) > roleRank(target);
}

/**
 * Owner / admin: edit the name and login email of someone they strictly
 * outrank in this workspace (migration 167). The same rule as
 * `canChangePasswordOf`, for the same reason: the name and the login are
 * shared by every workspace the person is in, so
 * `authorize_member_details_change` also checks the others, which this
 * screen cannot see.
 */
export function canEditDetailsOf(
  caller: AccountRole,
  target: AccountRole
): boolean {
  return canChangePasswordOf(caller, target);
}

/**
 * Owner / admin only: add people to the workspace, by invite link or
 * by email. Team leaders had this from migration 099 until 175 took it
 * back. Which roles is `canGrantRole`; changing a role, deactivating
 * and removing are `canManageMembers`.
 */
export function canInviteMembers(role: AccountRole): boolean {
  return hasMinRole(role, 'admin');
}

/**
 * May a caller with `role` add someone as `target`? Owner / admin: any
 * role but owner (a bank guest included, which the add-member path
 * takes with a bank code). Anyone else: none.
 */
export function canGrantRole(role: AccountRole, target: AccountRole): boolean {
  if (target === 'owner') return false;
  return canManageMembers(role);
}

/** `roles` narrowed to those `role` may grant, order kept (for the
 *  role pickers in the add and invite dialogs). */
export function grantableRoles<R extends AccountRole>(
  role: AccountRole | null,
  roles: readonly R[]
): R[] {
  return role ? roles.filter((r) => canGrantRole(role, r)) : [];
}

/**
 * Owner / admin: edit account-wide settings (WhatsApp config,
 * message templates, pipelines, tags, custom fields, account
 * name). Excludes per-user settings like avatar or own password.
 */
export function canEditSettings(role: AccountRole): boolean {
  return hasMinRole(role, 'admin');
}

/**
 * Agent and up: use the in-chat AI assistant (migration 343) while the
 * workspace has it on. Its writes still run on the caller's own client,
 * so the database decides each one.
 */
export function canUseChatAssistant(role: AccountRole): boolean {
  return hasMinRole(role, 'agent');
}

/**
 * Team leader and up: save a view the whole workspace sees (migration
 * 250). Anyone with a staff login may keep personal views.
 */
export function canShareSavedViews(role: AccountRole): boolean {
  return hasMinRole(role, 'team_leader');
}

/**
 * Owner / admin: put a customer document the NAS worker could not save
 * back in its queue (customer_documents_retry, migration 178).
 */
export function canRetryCustomerDocuments(role: AccountRole): boolean {
  return hasMinRole(role, 'admin');
}

/**
 * Agent and up: confirm (and correct) the text read from a customer
 * document they can see (doc_reading_confirm, migration 386). Viewers
 * read it.
 */
export function canConfirmDocReadings(role: AccountRole): boolean {
  return hasMinRole(role, 'agent');
}

/**
 * Owner / admin: place or lift a legal hold on a call recording
 * (pbx_set_recording_hold, migration 093). A hold keeps the audio past
 * the retention period and blocks the owner's erasure.
 */
export function canPlaceLegalHold(role: AccountRole): boolean {
  return hasMinRole(role, 'admin');
}

/**
 * Owner / admin: the Calls screen's Unrouted view, inbound calls to a
 * dialled number with no phone-system route (calls.meta.unrouted,
 * module 015). The list route refuses that scope below admin. Leaders
 * see those calls in the log too; the view is for the people who add
 * routes (Settings → Phone system).
 */
export function canViewUnroutedCalls(role: AccountRole): boolean {
  return hasMinRole(role, 'admin');
}

/**
 * Owner / admin: every call of the workspace (migration 113's
 * pbx_can_view_call). Below that a team leader sees their own calls,
 * their teams' and their customers', everyone else their own and their
 * customers'. The Calls screen's All calls view and its Missed calls
 * All toggle follow this; RLS still decides the rows. A staff member
 * flagged as a call reviewer (migration 198) also sees every call; that
 * is not a role, so it is decided by `pbx_sees_all_calls` /
 * `seesAllCalls` in `lib/pbx/call-reviewers.ts`, not here.
 */
export function canViewAllCalls(role: AccountRole): boolean {
  return hasMinRole(role, 'admin');
}

/**
 * Every staff role, viewer included: video meetings (migration 106).
 * Never a bank guest: `meeting_can_view` and the meetings INSERT policy
 * refuse a guest too; this is the API's matching answer.
 */
export function canUseMeetings(role: AccountRole): boolean {
  return hasMinRole(role, 'viewer');
}

/**
 * Team leader and up: create (host) a video meeting (migration 111's
 * meetings INSERT policy). Agents and viewers only attend the meetings
 * they are invited to and the ones open to the workspace.
 */
export function canCreateMeetings(role: AccountRole): boolean {
  return hasMinRole(role, 'team_leader');
}

/**
 * Team leader and up: download a call recording (the recording route's
 * 403 and call_access_log's guard, migration 089). Playing is agent+.
 */
export function canDownloadRecording(role: AccountRole): boolean {
  return hasMinRole(role, 'team_leader');
}

/**
 * Owner / admin / agent: write operational data — send messages,
 * create contacts, move deals, run broadcasts, edit automations.
 * Viewers are read-only.
 */
export function canSendMessages(role: AccountRole): boolean {
  return hasMinRole(role, 'agent');
}

/**
 * Agent and up: write team notes inside a chat they can see and
 * @mention teammates (migration 241's insert policy). Viewers read them.
 */
export function canWriteChatNotes(role: AccountRole): boolean {
  return hasMinRole(role, 'agent');
}

/**
 * Agent and up: create a task (085's insert policy, POST /api/tasks's
 * requireRole('agent')), e.g. from a call analysis's next step.
 * Viewers read tasks.
 */
export function canCreateTasks(role: AccountRole): boolean {
  return hasMinRole(role, 'agent');
}

/**
 * Agent and up: run a conversion-chance check on a chat they can see
 * (migration 387; the route's requireRole('agent')). Viewers read the
 * scores.
 */
export function canCheckConversionChance(role: AccountRole): boolean {
  return hasMinRole(role, 'agent');
}

/**
 * Owner / admin: import a customer's WhatsApp history from a phone
 * backup (migration 400, wa_history_import_create). The backup's key
 * opens every chat on that phone.
 */
export function canImportWhatsAppHistory(role: AccountRole): boolean {
  return hasMinRole(role, 'admin');
}

/**
 * Viewer: read-only across everything. Provided as a positive
 * predicate so UI gates read naturally (`if (canViewOnly(role))`
 * shows the "Read-only" tooltip without inverting `canSendMessages`).
 */
export function canViewOnly(role: AccountRole): boolean {
  return role === 'viewer';
}

/**
 * Voice-note library (migration 242): agents and up add entries and
 * delete their own; admins and owners delete anyone's.
 */
export function canAddVoiceNotes(role: AccountRole): boolean {
  return hasMinRole(role, 'agent');
}

export function canDeleteAnyVoiceNote(role: AccountRole): boolean {
  return hasMinRole(role, 'admin');
}

/** Owner only: irreversible destructive operations. */
export function canDeleteAccount(role: AccountRole): boolean {
  return role === 'owner';
}

/** Owner only: hand the account to another member. */
export function isOwner(role: AccountRole): boolean {
  return role === 'owner';
}

/**
 * Owner only: switch number protection's enforcement on or off (188's
 * `meta_protection_set_enforce`). Admins see the state, never change it.
 */
export function canEnforceSendProtection(role: AccountRole): boolean {
  return role === 'owner';
}

/**
 * Owner only: decide who may open a per-person report (the chat tag
 * report, `report_access_set`, migration 255). The owner always opens it.
 */
export function canManageReportAccess(role: AccountRole): boolean {
  return role === 'owner';
}

export function canTransferOwnership(role: AccountRole): boolean {
  return role === 'owner';
}

/**
 * Owner only: download the report CSVs (Team activity, the dashboard's
 * figures). The owner's decision; the export routes call
 * `requireRole('owner')`, so this only hides the button.
 */
export function canExportReports(role: AccountRole): boolean {
  return role === 'owner';
}

/**
 * Owner only: archive a workspace or restore it (`archive_workspace`,
 * migration 105). Judged on the person's row in THAT workspace, which
 * need not be the active one: an archived workspace is restored from
 * another.
 */
export function canArchiveWorkspace(role: AccountRole): boolean {
  return role === 'owner';
}

/**
 * Team leader and up: sees the Team Inbox / Team Contacts views and
 * may move work between the people they lead.
 *
 * Admins pass this too — they outrank a leader and already see the
 * whole account — so the nav entries appear for them as well. Which
 * rows those views actually return is the database's decision
 * (`leads_teammate`, migration 044), not this predicate's.
 */
export function canLeadTeam(role: AccountRole): boolean {
  return hasMinRole(role, 'team_leader');
}

/** Admin and up: create teams, staff them, appoint their leaders. */
export function canManageTeams(role: AccountRole): boolean {
  return hasMinRole(role, 'admin');
}

/**
 * Owner / admin: every WhatsApp group of the workspace (migration 114's
 * whatsapp_group_visible_ids). Below that a person sees the groups they
 * created or manage, and a team leader those of the people they lead.
 */
export function canViewAllGroups(role: AccountRole): boolean {
  return hasMinRole(role, 'admin');
}

/**
 * Agent and up: create a WhatsApp group on a number they may use
 * (migration 114's whatsapp_group_can_create). Viewers and bank guests
 * never. The number check lives in `lib/groups/access.ts`.
 */
export function canCreateGroups(role: AccountRole): boolean {
  return hasMinRole(role, 'agent');
}

/** Owner / admin: pull a number's groups in from WhatsApp (sync). */
export function canSyncGroups(role: AccountRole): boolean {
  return hasMinRole(role, 'admin');
}

/**
 * Owner / admin: delete a WhatsApp group for good, leaving it first if
 * our number is still in it (`POST /api/whatsapp/groups/delete`).
 */
export function canDeleteGroups(role: AccountRole): boolean {
  return hasMinRole(role, 'admin');
}

/**
 * Owner / admin: add someone to a WhatsApp group, or send them its
 * invite link, although they opted out or are do-not-contact ("Add
 * anyway", `overrideConsent`). Everyone else is screened as before.
 */
export function canOverrideGroupConsent(role: AccountRole): boolean {
  return hasMinRole(role, 'admin');
}

/**
 * Roles a coordinator share can grant to (migration 133's
 * `coordinator_share_grants`): agents and team leaders. Admins see every
 * chat anyway; viewers and bank guests get nothing from a share.
 */
export function canReceiveCoordinatorShare(role: AccountRole | null): boolean {
  return !!role && hasMinRole(role, 'agent') && !hasMinRole(role, 'admin');
}

/**
 * Whom an admin may allow to connect a personal WhatsApp number
 * (migration 190): live owner, admin, team leader and agent. Viewers and
 * bank guests are refused by `set_member_personal_whatsapp`.
 */
export function canHavePersonalWhatsapp(role: AccountRole): boolean {
  return hasMinRole(role, 'agent');
}

/**
 * Owner / admin: choose which WhatsApp numbers are HR lines and switch
 * on auto-opening Recruitment chats (`hr_lines_set`, migration 213).
 */
export function canSetHrLines(role: AccountRole): boolean {
  return hasMinRole(role, 'admin');
}

/**
 * Whom a broadcast's replies may be sent to (`broadcasts.reply_assignee_id`,
 * migration 404): a live owner, admin, team leader or agent. Viewers and
 * bank guests are refused by the database; deactivation is checked by
 * the caller, which has the profile.
 */
export function canReceiveBroadcastReplies(role: AccountRole): boolean {
  return hasMinRole(role, 'agent');
}

/**
 * Owner / admin: dismiss any open change-check finding in the workspace
 * (`change_check_dismiss`, migration 427); the maker and the checker may
 * dismiss their own. UI only: the RPC decides.
 */
export function canDismissAnyChangeCheck(role: AccountRole): boolean {
  return hasMinRole(role, 'admin');
}
