/**
 * Changing a channel's type (468), free of React: who is offered it and
 * whom the form starts with. chat_set_channel_kind decides.
 */
import { hasMinRole, isAccountRole } from '@/lib/auth/roles';

import { isGuestPerson } from './membership';
import {
  allowedChannelKinds,
  privateMemberCandidates,
  type NewChannelType,
} from './new-channel';
import type { ChannelMember, ChatPerson } from './types';
import { canManageChannel, type ManageCtx } from './view';

/**
 * The type the channel's settings offer to change to; null = not offered.
 * For a workspace owner or admin who may manage the channel, so never a
 * private one they are not in, and only to a type their role may create.
 */
export function channelTypeOffer(
  c: ManageCtx,
  can: Parameters<typeof allowedChannelKinds>[0]
): NewChannelType | null {
  if (c.archived || !canManageChannel(c)) return null;
  if (!isAccountRole(c.accountRole) || !hasMinRole(c.accountRole, 'admin'))
    return null;
  const to = c.kind === 'team' ? 'private' : 'team';
  return allowedChannelKinds(can).includes(to) ? to : null;
}

/**
 * Whom a channel that becomes private can keep: anyone a new private
 * channel could start with, but no bank guest. What was written for staff
 * is not theirs to read; one is added under Members afterwards.
 */
export function keepCandidates(
  people: readonly ChatPerson[],
  userId: string | null,
  accountRole: string | null
): ChatPerson[] {
  return privateMemberCandidates(people, userId, accountRole).filter(
    (p) => !isGuestPerson(p)
  );
}

/** Ticked at first: the candidates who are in the channel now. */
export function keptAtFirst(
  candidates: readonly ChatPerson[],
  members: readonly Pick<ChannelMember, 'userId'>[]
): string[] {
  const inside = new Set(members.map((m) => m.userId.toLowerCase()));
  return candidates
    .filter((p) => inside.has(p.userId.toLowerCase()))
    .map((p) => p.userId);
}
