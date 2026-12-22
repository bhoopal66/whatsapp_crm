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

/** Ticked or unticked by hand; everyone else counts as they are now. */
export type KeepChanges = Readonly<Record<string, boolean>>;
type Inside = readonly Pick<ChannelMember, 'userId'>[];
const insideOf = (members: Inside) =>
  new Set(members.map((m) => m.userId.toLowerCase()));

/**
 * Who stays, and which members go. A member who is on neither list is one
 * the admin was not shown: chat_set_channel_kind stops the change then.
 */
export function keepSplit(
  candidates: readonly ChatPerson[],
  members: Inside,
  changes: KeepChanges
): { staying: string[]; leaving: string[] } {
  const inside = insideOf(members);
  const staying: string[] = [];
  const leaving: string[] = [];
  for (const { userId } of candidates) {
    const isIn = inside.has(userId.toLowerCase());
    if (changes[userId] ?? isIn) staying.push(userId);
    else if (isIn) leaving.push(userId);
  }
  return { staying, leaving };
}

/**
 * Members who are bank guests: somebody who was staff when they joined. They
 * are no choice in the form and never stay, so the call names them with those
 * who go, or chat_set_channel_kind would stop at them.
 */
export function guestsInside(
  people: readonly ChatPerson[],
  members: Inside
): string[] {
  const inside = insideOf(members);
  return people
    .filter((p) => isGuestPerson(p) && inside.has(p.userId.toLowerCase()))
    .map((p) => p.userId);
}

/**
 * What a list of ticked people changes. Kept instead of the list itself, so
 * that somebody who joins while the window is open shows up ticked, not
 * among those who go.
 */
export function keepChanges(
  candidates: readonly ChatPerson[],
  members: Inside,
  ticked: readonly string[]
): KeepChanges {
  const inside = insideOf(members);
  const on = new Set(ticked);
  return Object.fromEntries(
    candidates
      .filter((p) => on.has(p.userId) !== inside.has(p.userId.toLowerCase()))
      .map((p) => [p.userId, on.has(p.userId)])
  );
}
