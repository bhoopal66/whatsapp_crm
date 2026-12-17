/**
 * Which screen a bell row opens. One case per type in 188's
 * `notifications_type_check` (the latest list), each reading what that
 * type's writer stores:
 *
 * - `conversation_assigned` (027 trigger), `ai_handoff`
 *   (`lib/ai/auto-reply.ts`), `ai_owner_draft` (432, the owner-draft
 *   job) and `conversation_shared` (133's
 *   `share_conversation_with_coordinator`) and `insight_attention`
 *   (153, `notifyInsightAttention`) and the response-time bells
 *   `response_target_missed` / `response_escalated` /
 *   `response_unassigned` (237's `response_escalation_sweep`):
 *   `conversation_id` → the chat.
 * - `work_handed_over` (266's `member_handover`): the inbox, where the
 *   chats that moved are; the row names no customer.
 * - `task_assigned` (085 trigger): the task's `contact_id` /
 *   `conversation_id` columns, no meta. The customer page lists a
 *   contact's tasks; tasks have no screen of their own, so one without
 *   a contact falls back to the chat, then to /calls (the one other
 *   screen that lists tasks, missed-call ones).
 * - `task_due` (108's reminder sweep, meta {task_id}): the customer
 *   page, else the calendar, which shows tasks by due date.
 * - `call_missed` (`lib/pbx/process.ts`) and the reserved
 *   `callback_requested`: `contact_id` → the customer page, which shows
 *   the call and its call-back task; an unknown caller → /calls, whose
 *   default tab is Missed calls.
 * - `call_outcome_due` (097's `pbx_outcome_reminders`): the same, the
 *   customer page listing the call whose outcome is owed.
 * - `deal_room_join_request` / `deal_room_update`
 *   (`lib/deal-rooms/webhook.ts`, `shared.ts`) and `deal_room_message`
 *   (274's messages trigger): `meta.room_id` → the room.
 * - `channel_disconnected` / `channel_reconnected`
 *   (`lib/whatsapp/channel-health.ts`), `meta_number_alert` (188,
 *   `lib/whatsapp/meta-health/alert.ts`) and `inbound_message_failed`
 *   (264's `webhook_inbox_notify_dead`): the WhatsApp settings tab, for
 *   those who can edit settings. A personal number's alert
 *   (`meta.personal`) is its holder's: the profile tab, any role. That of
 *   the number for automatic messages (443, `meta.automation`): the Staff
 *   alerts tab, where it is scanned.
 * - `whatsapp_reconnect_reminder` (391, `lib/whatsapp/reconnect-reminders.ts`):
 *   the holder's profile tab, any role.
 * - `pbx_connection_silent` / `pbx_connection_restored` (104's
 *   `pbx_connection_silence`): the Phone system settings tab, the same
 *   way.
 * - `team_activity_alert` (the SQL alert sweep): Team activity, for
 *   leaders and up (`TeamLeaderOnlyLayout`); the person over the limit
 *   has the whole message in the row already.
 * - Team chat (087): `chatNotificationHref`.
 * - `meeting_invite` (106's invitees trigger), `meeting_update` /
 *   `meeting_cancelled` (278's meetings trigger) and `meeting_reminder`
 *   (108's reminder sweep): `meta.meeting_id` → the meeting's page.
 * - `group_join_request` (the Whapi groups webhook): `meta.group_id` →
 *   the group's requests tab.
 * - `submission_group_message` (173's messages trigger): `meta.group_id`
 *   → the submission group.
 * - `change_check_failed` (427, the change checker): `meta.case_id` →
 *   the case page, which decides who may open it.
 * - `case_not_funded` (451's `staff_alert_unfunded_claim`):
 *   `meta.case_id` → the case; without one the bell is about several and
 *   opens the approved cases.
 * - `calendar_invite` / `calendar_update` / `calendar_cancelled` /
 *   `calendar_response` (108's triggers) and `event_reminder` (108's
 *   sweep, `calendar_insert_reminder`): `meta.event_id` → the calendar
 *   opened on that event.
 *
 * `role` is the reader's role in the row's workspace, which is not the
 * active one for a row from another workspace. A bank guest is only
 * ever sent to team chat, as the dashboard shell would keep them there.
 * Anything malformed, or a type this build does not know, opens nothing.
 * Pure, so every type is tested without a database or a DOM.
 */
import {
  canEditSettings,
  canLeadTeam,
  isBankGuest,
  type AccountRole,
} from '@/lib/auth/roles';
import { isGuestPath, type Workspace } from '@/lib/auth/my-workspaces';
import { chatNotificationHref } from '@/lib/chat/notification-link';
import { isUuid } from '@/lib/chat/mentions';

/** The columns of a `notifications` row this reads. */
export interface NotificationTargetRow {
  type: unknown;
  account_id?: unknown;
  conversation_id?: unknown;
  contact_id?: unknown;
  meta?: unknown;
}

const chat = (id: unknown) => (isUuid(id) ? `/inbox?c=${id}` : null);
const customer = (id: unknown) => (isUuid(id) ? `/contacts/${id}` : null);

function metaField(meta: unknown, key: string): unknown {
  return meta && typeof meta === 'object' && !Array.isArray(meta)
    ? (meta as Record<string, unknown>)[key]
    : undefined;
}

function hrefFor(
  n: NotificationTargetRow,
  role: AccountRole | null | undefined
): string | null {
  switch (n.type) {
    case 'conversation_assigned':
    case 'ai_handoff':
    // Owner drafts (432): a draft waits in the owner's chat.
    case 'ai_owner_draft':
    case 'conversation_shared':
    case 'insight_attention':
    // Response times (237's escalation sweep): a customer waiting past
    // the target / twice it / unassigned. The row carries the chat.
    case 'response_target_missed':
    case 'response_escalated':
    case 'response_unassigned':
    case 'chat_note_mention':
      return chat(n.conversation_id);
    case 'work_handed_over':
      return '/inbox';
    case 'task_assigned':
      return customer(n.contact_id) ?? chat(n.conversation_id) ?? '/calls';
    case 'task_due':
      return customer(n.contact_id) ?? '/calendar';
    case 'call_missed':
    case 'callback_requested':
    case 'call_outcome_due':
      return (
        customer(n.contact_id ?? metaField(n.meta, 'contact_id')) ?? '/calls'
      );
    case 'deal_room_join_request':
    case 'deal_room_update':
    case 'deal_room_message': {
      const room = metaField(n.meta, 'room_id');
      return isUuid(room) ? `/chat/rooms/${room}` : null;
    }
    case 'channel_disconnected':
    case 'channel_reconnected':
      // A personal number's alert (meta.personal, channel-health.ts) is its
      // holder's, of any role: the QR is in Settings → Profile → My WhatsApp.
      if (metaField(n.meta, 'personal') === true) {
        return '/settings?tab=profile';
      }
      // The number for automatic messages (443) is not on the WhatsApp tab.
      if (metaField(n.meta, 'automation') === true) {
        return role && canEditSettings(role)
          ? '/settings?tab=staff-alerts'
          : null;
      }
      return role && canEditSettings(role) ? '/settings?tab=whatsapp' : null;
    case 'whatsapp_reconnect_reminder':
      // Always the holder's own number (391): the QR on their profile tab.
      return '/settings?tab=profile';
    case 'inbound_message_failed':
    case 'meta_number_alert':
      return role && canEditSettings(role) ? '/settings?tab=whatsapp' : null;
    case 'retention_failed':
      return role && canEditSettings(role) ? '/settings?tab=privacy' : null;
    case 'webhook_disabled':
      return role && canEditSettings(role) ? '/settings?tab=api' : null;
    case 'pbx_connection_silent':
    case 'pbx_connection_restored':
      return role && canEditSettings(role)
        ? '/settings?tab=phone-system'
        : null;
    case 'team_activity_alert':
      return role && canLeadTeam(role) ? '/team-activity' : null;
    // Hard restrictions (204-205): a blocked person asked to unlock a
    // send (to their leader and the admins), and the answer (to them).
    case 'team_activity_unlock_request':
      return role && canLeadTeam(role) ? '/team-activity?tab=unlocks' : null;
    case 'team_activity_unlock_decided':
      return '/my-activity';
    case 'chat_mention':
    case 'chat_dm':
    case 'chat_thread_reply':
    case 'chat_broadcast':
      return chatNotificationHref(n.type, n.meta);
    case 'calendar_invite':
    case 'calendar_update':
    case 'calendar_cancelled':
    case 'calendar_response':
    case 'event_reminder': {
      const event = metaField(n.meta, 'event_id');
      return isUuid(event) ? `/calendar?event=${event}` : null;
    }
    case 'group_join_request': {
      const group = metaField(n.meta, 'group_id');
      return isUuid(group) ? `/groups/${group}?tab=requests` : null;
    }
    case 'submission_group_message': {
      // The group ended and the reader lost it with the end (308).
      if (metaField(n.meta, 'ended') === true) return customer(n.contact_id);
      const group = metaField(n.meta, 'group_id');
      return isUuid(group) ? `/submission-groups/${group}` : null;
    }
    case 'change_check_failed': {
      // A rule check on a change to a case (427): the case it is on.
      const caseId = metaField(n.meta, 'case_id');
      return isUuid(caseId) ? `/cases/${caseId}` : null;
    }
    case 'case_not_funded': {
      const caseId = metaField(n.meta, 'case_id');
      return isUuid(caseId) ? `/cases/${caseId}` : '/cases?stage=Approved';
    }
    case 'meeting_invite':
    case 'meeting_update':
    case 'meeting_cancelled':
    case 'meeting_reminder': {
      const meeting = metaField(n.meta, 'meeting_id');
      return isUuid(meeting) ? `/meetings/${meeting}` : null;
    }
    default:
      return null;
  }
}

/** The in-app path a click on `n` opens, or null to open nothing. */
export function notificationTarget(
  n: NotificationTargetRow,
  role: AccountRole | null | undefined
): string | null {
  const href = hrefFor(n, role);
  if (!href) return null;
  if (isBankGuest(role) && !isGuestPath(href.split('?')[0])) return null;
  return href;
}

/** Where the reader is working, as the bell page knows it. */
export interface BellContext {
  activeWorkspaceId: string | null;
  /** The reader's role in the active workspace. */
  activeRole: AccountRole | null | undefined;
  /** Every workspace the reader belongs to (`my_workspaces()`). */
  workspaces: readonly Pick<
    Workspace,
    'accountId' | 'name' | 'shortName' | 'role'
  >[];
}

/** How the bell page shows and opens one row. */
export interface NotificationRowPlan {
  /** Where a click goes, or null to open nothing (it is still marked read). */
  href: string | null;
  /**
   * Set for a row of another of the reader's workspaces, which the bell
   * lists too (083's `my_live_account_ids()`): the row is labelled with
   * that workspace, and opening it switches there first. `name` is null
   * when the reader's workspace list does not have it (still loading, or
   * joined since the page loaded).
   */
  otherWorkspace: { accountId: string; name: string | null } | null;
}

/**
 * Plan one bell row. Its screen is chosen with the reader's role in the
 * row's OWN workspace: an admin there may be an agent here, and the
 * screen opens there, after the switch. A row is another workspace's
 * only when both ids are known and differ, so a row read before the
 * active workspace is known opens in place, as every row did before.
 */
export function notificationRow(
  n: NotificationTargetRow,
  ctx: BellContext
): NotificationRowPlan {
  const rowAccount =
    typeof n.account_id === 'string' && n.account_id ? n.account_id : null;
  if (
    !rowAccount ||
    !ctx.activeWorkspaceId ||
    rowAccount === ctx.activeWorkspaceId
  ) {
    return {
      href: notificationTarget(n, ctx.activeRole),
      otherWorkspace: null,
    };
  }
  const workspace = ctx.workspaces.find((w) => w.accountId === rowAccount);
  return {
    href: notificationTarget(n, workspace?.role ?? null),
    otherWorkspace: {
      accountId: rowAccount,
      name: workspace ? workspace.name || workspace.shortName || null : null,
    },
  };
}
