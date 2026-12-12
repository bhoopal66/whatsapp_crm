// Which actions a Settings → Members row offers, in menu order.
//
// Each condition is transcribed from the icon buttons the row showed
// before they moved into one menu (2026-12-07); the routes, RPCs and RLS
// decide again, so this only keeps the menu from offering what the
// screen never offered. Change a condition here, not in the component.
//
// Edit details is on every row a superadmin or admin sees (their own,
// the superadmin's, a deactivated member's): it holds the personal
// WhatsApp number (migration 414), which any manager may set. Its name
// and login email stay editable only where `canEditIdentityOf` says
// (migration 167); elsewhere the dialog shows the number alone.

import {
  canChangePasswordOf,
  canEditDetailsOf,
  canHavePersonalWhatsapp,
  canManageMembers,
  canRemoveMember,
  canViewAllCalls,
  isBankGuest,
  type AccountRole,
} from '@/lib/auth/roles';
import { canHoldCoordinatorBanks } from '@/lib/coordinators/ui';

export type MemberActionKey =
  | 'coordinatorBanks'
  | 'personalWhatsapp'
  | 'reviewAllCalls'
  | 'editDetails'
  | 'setPassword'
  | 'handover'
  | 'deactivate'
  | 'reactivate'
  | 'remove';

export interface MemberAction {
  key: MemberActionKey;
  /** toggle: an on/off switch; action: one shot; danger: destructive. */
  kind: 'toggle' | 'action' | 'danger';
  /** A toggle's current state. */
  checked?: boolean;
  disabled?: boolean;
}

export interface MemberActionInput {
  /** The signed-in person's role in the active workspace. */
  viewerRole: AccountRole | null | undefined;
  /** The signed-in person's auth id. */
  viewerId: string | null | undefined;
  member: {
    user_id: string;
    role: AccountRole;
    deactivated_at: string | null;
    may_connect_personal_whatsapp?: boolean;
    may_review_all_calls?: boolean;
  };
  /** A deactivated member still holds work (`leftWork` has them). */
  holdsLeftWork: boolean;
  /** Live API keys this member made are listed (`keysByMaker` has them). */
  holdsKeys: boolean;
  /** A request for this row is in flight. */
  busy: boolean;
}

/** Deactivate / reactivate and remove sit last, after a separator. */
const END_GROUP: ReadonlySet<MemberActionKey> = new Set([
  'deactivate',
  'reactivate',
  'remove',
]);

export function memberActions(input: MemberActionInput): MemberAction[] {
  const { viewerRole, viewerId, member, busy } = input;
  const isSelf = member.user_id === viewerId;
  const isOwnerRow = member.role === 'owner';
  const isInactive = !!member.deactivated_at;
  const manages = !!viewerRole && canManageMembers(viewerRole);
  const out: MemberAction[] = [];
  const disabled = busy;

  // No viewer check before the move either: the dialog's save is gated
  // by the coordinators API.
  if (canHoldCoordinatorBanks(member.role) && !isInactive) {
    out.push({ key: 'coordinatorBanks', kind: 'action', disabled });
  }
  if (manages && canHavePersonalWhatsapp(member.role) && !isInactive) {
    out.push({
      key: 'personalWhatsapp',
      kind: 'toggle',
      checked: !!member.may_connect_personal_whatsapp,
      disabled,
    });
  }
  // Migration 198: staff below admin only; admins see every call anyway.
  if (
    manages &&
    !isBankGuest(member.role) &&
    !canViewAllCalls(member.role) &&
    !isInactive
  ) {
    out.push({
      key: 'reviewAllCalls',
      kind: 'toggle',
      checked: !!member.may_review_all_calls,
      disabled,
    });
  }
  // The number is on every row a manager sees, so the dialog is too;
  // `canEditIdentityOf` decides whether it also shows name and email.
  if (manages) {
    out.push({ key: 'editDetails', kind: 'action', disabled });
  }
  if (!isSelf && !!viewerRole && canChangePasswordOf(viewerRole, member.role)) {
    out.push({ key: 'setPassword', kind: 'action', disabled });
  }
  if ((isInactive && input.holdsLeftWork) || input.holdsKeys) {
    out.push({ key: 'handover', kind: 'action', disabled });
  }
  // The owner can't be deactivated (someone must be able to turn people
  // back on) and neither can you.
  if (!isOwnerRow && !isSelf) {
    out.push({
      key: isInactive ? 'reactivate' : 'deactivate',
      kind: 'action',
      disabled,
    });
  }
  if (!isSelf && !!viewerRole && canRemoveMember(viewerRole, member.role)) {
    out.push({ key: 'remove', kind: 'danger', disabled });
  }
  return out;
}

/**
 * Whether Edit details may change this member's name and login email:
 * someone else the viewer strictly outranks (`canEditDetailsOf`, the 167
 * rule). Otherwise the dialog offers only the WhatsApp number.
 */
export function canEditIdentityOf(
  viewerRole: AccountRole | null | undefined,
  viewerId: string | null | undefined,
  member: { user_id: string; role: AccountRole }
): boolean {
  return (
    member.user_id !== viewerId &&
    !!viewerRole &&
    canEditDetailsOf(viewerRole, member.role)
  );
}

/** Whether the menu draws a separator above `actions[index]`. */
export function separatorBefore(
  actions: readonly MemberAction[],
  index: number
): boolean {
  if (index <= 0 || index >= actions.length) return false;
  return (
    END_GROUP.has(actions[index].key) && !END_GROUP.has(actions[index - 1].key)
  );
}
