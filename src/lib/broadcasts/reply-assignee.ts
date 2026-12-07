import { canReceiveBroadcastReplies } from '@/lib/auth/roles';
import type { Profile } from '@/types';

/**
 * The person a broadcast's replies go to (`broadcasts.reply_assignee_id`,
 * migration 404): each recipient's first reply is assigned to them. The
 * database refuses anyone but live staff of the workspace, so the wizard
 * offers no one else.
 */
export interface ReplyAssigneeOption {
  /** Auth user id (`profiles.user_id`), the kind the column holds. */
  userId: string;
  name: string;
}

type MemberLike = Pick<
  Profile,
  'user_id' | 'full_name' | 'email' | 'account_role' | 'deactivated_at'
>;

/**
 * Live staff of the workspace, sorted by name: not deactivated, and a
 * role that can work a chat (agent and up). A viewer and a bank guest
 * are never offered.
 */
export function replyAssigneeOptions(
  profiles: readonly MemberLike[]
): ReplyAssigneeOption[] {
  return profiles
    .filter(
      (p) =>
        !!p.user_id &&
        !p.deactivated_at &&
        !!p.account_role &&
        canReceiveBroadcastReplies(p.account_role)
    )
    .map((p) => ({
      userId: p.user_id,
      name: p.full_name?.trim() || p.email,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The chosen id while it is still on offer, else null: a saved draft
 * may name someone who has since left or been made a viewer.
 */
export function keepReplyAssignee(
  id: string | null | undefined,
  options: readonly ReplyAssigneeOption[]
): string | null {
  if (!id) return null;
  return options.some((o) => o.userId === id) ? id : null;
}

/**
 * The person the wizard holds, read against the members list. Always
 * through the list, so the picker and what is written never disagree:
 *
 *  - someone on offer is kept;
 *  - someone no longer on offer (left, or a viewer now) reads as nobody,
 *    and `dropped` says so, so the screen can tell the admin;
 *  - while the list is not in (still loading, or its read failed) the
 *    answer is nobody and nothing is called dropped: the picker cannot
 *    name them, so no broadcast is created for them either. A signed-in
 *    member always reads at least their own profile, so an empty list
 *    is never the real answer.
 *
 * `draft` is what a saved draft keeps: what the screen shows once the
 * list is in, and the stored choice untouched while it is not (a save
 * before the list arrived, or after its read failed, must not wipe a
 * person who may be perfectly able to take chats).
 */
export function resolveReplyAssignee(
  chosen: string | null | undefined,
  members: readonly MemberLike[]
): { id: string | null; dropped: boolean; draft: string | null } {
  const id = keepReplyAssignee(chosen, replyAssigneeOptions(members));
  const listIn = members.length > 0;
  return {
    id,
    dropped: !!chosen && !id && listIn,
    draft: listIn ? id : chosen || null,
  };
}

/** Migration 404's row rule. Postgres names a RESTRICTIVE policy in its
 *  refusal, which tells this one from the admin-only rule beside it. */
const REPLY_ASSIGNEE_RULE = 'broadcasts_reply_assignee_insert';

/**
 * Did the database refuse a new broadcast because of the person it
 * names? They were live staff when the wizard listed them and are not
 * any more (deactivated or made a viewer in between).
 */
export function isReplyAssigneeRefusal(
  error: { code?: string | null; message?: string | null } | null | undefined
): boolean {
  return (
    error?.code === '42501' && !!error.message?.includes(REPLY_ASSIGNEE_RULE)
  );
}

/** Thrown by the send for {@link isReplyAssigneeRefusal}: the wizard
 *  shows its own translated message and asks for the team list again. */
export class ReplyAssigneeRefusedError extends Error {
  constructor() {
    super('The person chosen for the replies can no longer take chats.');
    this.name = 'ReplyAssigneeRefusedError';
  }
}
