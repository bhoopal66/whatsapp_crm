/**
 * Server-only. Which number makes a submission's WhatsApp group: while the
 * phones share new work (466) the one whose turn it is, else the group's own,
 * and while that is disconnected the one a new submission of its filing agent
 * would get today.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { loadChannels } from '@/lib/whatsapp/channels';
import { loadNumberLoads } from '@/lib/whatsapp/number-load';
import { groupTurn } from '@/lib/whatsapp/spread';
import { isNumberDown } from '@/lib/whatsapp/stand-in';

import { chooseHostingNumber, type ChannelMemberRow } from './api-input';
import type { CreateTurn } from './service';
import type { SubmissionGroup, SubmissionGroupStore } from './store';

/**
 * The connected phones in turn, whoever may start chats from them: a group
 * belongs to its case, not to a number's people. `failed`: numbers not to
 * offer. Null while they do not share new work, or none of them takes part.
 */
export async function createTurn(
  db: SupabaseClient,
  accountId: string,
  failed: ReadonlySet<string>
): Promise<CreateTurn | null> {
  const loads = await loadNumberLoads(db, accountId);
  if (!loads?.size) return null;
  const channels = await loadChannels(db, accountId);
  const { ready, pace, restsUntil } = groupTurn(
    channels.filter((c) => !failed.has(c.id)),
    loads,
    new Date()
  );
  return { numbers: ready.map((c) => c.id), pace, restsUntil };
}

/**
 * Without turns. Null when the group's number is not down, nobody filed it, or
 * the agent may use no other connected phone. `failed`: numbers not to offer.
 */
export async function standInNumber(
  db: SupabaseClient,
  store: Pick<SubmissionGroupStore, 'listAccess'>,
  group: SubmissionGroup,
  failed: ReadonlySet<string>
): Promise<string | null> {
  const channels = await loadChannels(db, group.accountId);
  const own = channels.find((c) => c.id === group.channelId);
  if (!own || !isNumberDown(own)) return null;
  const agent = (await store.listAccess(group)).find(
    (a) => a.label === 'agent'
  );
  if (!agent) return null;

  const [profile, allocations] = await Promise.all([
    db
      .from('profiles')
      .select('account_role')
      .eq('user_id', agent.userId)
      .eq('account_id', group.accountId)
      .maybeSingle(),
    db
      .from('whatsapp_channel_members')
      .select('config_id, user_id')
      .eq('account_id', group.accountId),
  ]);
  if (profile.error) throw new Error(`profiles: ${profile.error.message}`);
  if (allocations.error)
    throw new Error(`whatsapp_channel_members: ${allocations.error.message}`);
  if (!profile.data) return null;

  const choice = chooseHostingNumber({
    channels: channels.filter((c) => !failed.has(c.id)),
    members: (allocations.data ?? []) as ChannelMemberRow[],
    agentUserId: agent.userId,
    agentRole: String(profile.data.account_role),
    requestedId: null,
  });
  return choice.ok && !isNumberDown(choice.channel) ? choice.channel.id : null;
}
