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
