/**
 * Server-only. The connected number a submission group still waiting for its
 * WhatsApp group can be made on instead of its own disconnected one: the same
 * choice a new submission of its filing agent would get today.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { loadChannels } from '@/lib/whatsapp/channels';
import { loadNumberLoads } from '@/lib/whatsapp/number-load';
import { isNumberDown } from '@/lib/whatsapp/stand-in';

import { chooseHostingNumber, type ChannelMemberRow } from './api-input';
import type { SubmissionGroup, SubmissionGroupStore } from './store';

/**
 * Null when the group's number is not down, nobody filed it, or the agent may
 * use no other connected Whapi number. `failed`: numbers not to offer.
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
    loads: await loadNumberLoads(db, group.accountId),
  });
  return choice.ok && !isNumberDown(choice.channel) ? choice.channel.id : null;
}
