/**
 * Server-only. What a staff member writes in a submission group goes out from
 * their own WhatsApp number when it is linked and in the group (the product
 * owner's rule, 2026-12-22): the message is theirs, and the hosting number
 * being disconnected does not stop them. Everybody else's, and every automatic
 * message, goes out from the hosting number.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { loadChannels, type WhatsAppChannel } from '@/lib/whatsapp/channels';
import { isInGroup } from '@/lib/whatsapp/groups';
import { loadNumberLoads } from '@/lib/whatsapp/number-load';
import { isDefiniteSendRefusal } from '@/lib/whatsapp/provider';
import { isNumberDown } from '@/lib/whatsapp/stand-in';

import type { OwnNumberUse } from './rules';
import { unconfirmedCreate } from './service';
import type { SubmissionGroup } from './store';

type Group = Pick<
  SubmissionGroup,
  'accountId' | 'channelId' | 'status' | 'waGroupId'
>;

/** A send waits this long for the phone to say whether it is in the group. */
export const MEMBERSHIP_TIMEOUT_MS = 5_000;

/** The id of the person's own number their message goes out from; null: the hosting number. */
export async function ownNumberIn(
  db: SupabaseClient,
  group: Group,
  userId: string
): Promise<string | null> {
  const numbers = await loadChannels(db, group.accountId);
  const own = numbers.find(
    (c) =>
      c.isPersonal && c.personalUserId === userId && c.status === 'connected'
  );
  if (!own || !group.waGroupId) return null;
  const answer = await askPhone(own, group.waGroupId);
  if (typeof answer === 'boolean') return answer ? own.id : null;

  // The phone does not say. While the hosting number can send it is the safe
  // way; without it our own records decide.
  const host = numbers.find((c) => c.id === group.channelId);
  const hostDown = !host || isNumberDown(host);
  const seen = (await seenOn(db, group, [own.id])).get(own.id);
  const use =
    answer === 'unsure'
      ? seen === 'in' || (hostDown && !seen)
      : hostDown && seen === 'in';
  return use ? own.id : null;
}

/**
 * Whether the number is in the group, by its phone: 'unsure' when it knows the
 * group but hides who is in it, 'silent' when it gave no answer. A phone that
 * does not have the group, or cannot send now, refuses.
 */
async function askPhone(
  own: WhatsAppChannel,
  waGroupId: string
): Promise<boolean | 'unsure' | 'silent'> {
  try {
    const answer = await isInGroup({
      channel: own,
      groupId: waGroupId,
      timeoutMs: MEMBERSHIP_TIMEOUT_MS,
    });
    return answer ?? 'unsure';
  } catch (err) {
    return isDefiniteSendRefusal(err) ? false : 'silent';
  }
}

/**
 * What the CRM saw of the group on these numbers (their hidden copies in
 * `whatsapp_groups`, 299); one that never had it is not in the answer.
 */
async function seenOn(
  db: SupabaseClient,
  group: Group,
  channelIds: readonly string[]
): Promise<Map<string, 'in' | 'left'>> {
  if (channelIds.length === 0) return new Map();
  const { data, error } = await db
    .from('whatsapp_groups')
    .select('channel_id, our_role')
    .eq('account_id', group.accountId)
    .eq('wa_group_id', group.waGroupId)
    .in('channel_id', channelIds);
  if (error) throw new Error(`whatsapp_groups: ${error.message}`);
  return new Map(
    (data ?? []).map((g) => [
      String(g.channel_id),
      g.our_role === 'left' ? 'left' : 'in',
    ])
  );
}

export interface SendingFrom {
  /** The hosting number is known to be disconnected; of a group WhatsApp has not made yet: every number it can wait for. */
  numberDown: boolean;
  /**
   * A connected number of ours is in the group: while the hosting one is down,
   * what people write still shows (own-phones.ts).
   */
  phoneInGroup: boolean;
  /** The caller's messages. */
  ownNumber: OwnNumberUse;
}

/**
 * What the group's page says before a send. From our own records: the phone is
 * asked at the send only. A failed read says nothing, never a failed page.
 */
export async function sendingFrom(
  db: SupabaseClient,
  group: Group & Pick<SubmissionGroup, 'waCreateError'>,
  userId: string
): Promise<SendingFrom> {
  const unknown: SendingFrom = {
    numberDown: false,
    phoneInGroup: false,
    ownNumber: 'no',
  };
  if (group.status !== 'ACTIVE' || !group.channelId) return unknown;
  try {
    const { data, error } = await db
      .from('whatsapp_config')
      .select('id, status, is_personal, user_id')
      .eq('account_id', group.accountId)
      .eq('automation_only', false);
    if (error) throw new Error(`whatsapp_config: ${error.message}`);
    const numbers = (data ?? []) as {
      id: string;
      status: string | null;
      is_personal: boolean | null;
      user_id: string | null;
    }[];
    const host = numbers.find((n) => n.id === group.channelId);
    // Nobody writes in a group WhatsApp has not made yet.
    const phones = group.waGroupId
      ? numbers.filter((n) => n.status === 'connected')
      : [];
    const own = phones.find(
      (n) => n.is_personal === true && n.user_id === userId
    );
    const seen = await seenOn(
      db,
      group,
      phones.map((n) => n.id)
    );
    let numberDown = !!host && isNumberDown(host);
    // While the phones take turns (476) any of them makes a group that WhatsApp has not made yet. After an attempt
    // without an answer it waits for its own.
    if (
      numberDown &&
      !group.waGroupId &&
      !unconfirmedCreate(group.waCreateError)
    ) {
      const inTurn = await loadNumberLoads(db, group.accountId);
      numberDown = !numbers.some((n) => inTurn?.has(n.id) && !isNumberDown(n));
    }
    return {
      numberDown,
      phoneInGroup: [...seen.values()].includes('in'),
      ownNumber: !own ? 'no' : seen.get(own.id) === 'in' ? 'yes' : 'maybe',
    };
  } catch (err) {
    console.error(
      '[submission-groups] the sending number could not be read',
      err instanceof Error ? err.message : 'unknown'
    );
    return unknown;
  }
}
