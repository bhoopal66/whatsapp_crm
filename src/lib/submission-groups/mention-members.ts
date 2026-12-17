/**
 * A submission group's members for the composer's "@" picker. There is no
 * stored member list (module 018a), so the numbers are read live from
 * WhatsApp through the group's own Whapi number. Names come from the
 * account's saved staff numbers (`coordinator_phones` → `profiles`,
 * migration 219) and from the caller's contacts under their RLS, so a
 * customer they cannot see stays a bare number. A staff member they may
 * not see (449) is left out: this is a list to pick from. The route checks access
 * and the account before calling this. Numbers are never logged.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { maySee, visiblePeople } from '@/lib/auth/people-visibility';
import {
  toMentionMembers,
  type MentionMember,
} from '@/lib/groups/mention-members';
import { loadChannels } from '@/lib/whatsapp/channels';
import { normalizePhone, phoneVariants } from '@/lib/whatsapp/phone-utils';

import type { SubmissionGroup } from './store';
import { createWhapiGroupsApi } from './whapi-groups-api';

const MAX_IN = 200;

function chunks<T>(list: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += MAX_IN) {
    out.push(list.slice(i, i + MAX_IN));
  }
  return out;
}

async function staffNames(
  admin: SupabaseClient,
  accountId: string,
  waIds: readonly string[],
  visible: ReadonlySet<string>
): Promise<{ names: Map<string, string>; hidden: Set<string> }> {
  const userOf = new Map<string, string>();
  for (const part of chunks(waIds)) {
    const { data, error } = await admin
      .from('coordinator_phones')
      .select('phone, user_id')
      .eq('account_id', accountId)
      .in('phone', part);
    if (error) throw error;
    for (const r of (data ?? []) as Array<{ phone: string; user_id: string }>) {
      if (!userOf.has(r.phone)) userOf.set(r.phone, r.user_id);
    }
  }
  const hidden = new Set(
    [...userOf].filter(([, u]) => !maySee(visible, u)).map(([phone]) => phone)
  );
  const users = [...new Set(userOf.values())].filter((u) => maySee(visible, u));
  const nameOf = new Map<string, string>();
  for (const part of chunks(users)) {
    const { data, error } = await admin
      .from('profiles')
      .select('user_id, full_name')
      .eq('account_id', accountId)
      .is('deactivated_at', null)
      .in('user_id', part);
    if (error) throw error;
    for (const r of (data ?? []) as Array<{
      user_id: string;
      full_name: string | null;
    }>) {
      if (r.full_name?.trim()) nameOf.set(r.user_id, r.full_name);
    }
  }
  const out = new Map<string, string>();
  for (const [phone, user] of userOf) {
    const name = nameOf.get(user);
    if (name) out.set(phone, name);
  }
  return { names: out, hidden };
}

async function contactNames(
  rls: SupabaseClient,
  accountId: string,
  waIds: readonly string[]
): Promise<Map<string, string>> {
  const variantsOf = new Map(waIds.map((w) => [w, phoneVariants(w)]));
  const all = [...new Set([...variantsOf.values()].flat())];
  const byPhone = new Map<string, string>();
  for (const part of chunks(all)) {
    const { data, error } = await rls
      .from('contacts')
      .select('name, phone_normalized')
      .eq('account_id', accountId)
      .in('phone_normalized', part);
    if (error) throw error;
    for (const r of (data ?? []) as Array<{
      name: string | null;
      phone_normalized: string | null;
    }>) {
      if (
        r.phone_normalized &&
        r.name?.trim() &&
        !byPhone.has(r.phone_normalized)
      )
        byPhone.set(r.phone_normalized, r.name);
    }
  }
  const out = new Map<string, string>();
  for (const [waId, variants] of variantsOf) {
    const hit = variants.find((v) => byPhone.has(v));
    if (hit) out.set(waId, byPhone.get(hit)!);
  }
  return out;
}

/**
 * The group's members, or null when WhatsApp no longer has the group (or
 * its number is disconnected). Throws when WhatsApp could not be asked.
 */
export async function submissionMentionMembers(args: {
  admin: SupabaseClient;
  rls: SupabaseClient;
  accountId: string;
  group: Pick<SubmissionGroup, 'accountId' | 'channelId' | 'waGroupId'>;
}): Promise<MentionMember[] | null> {
  const { admin, rls, accountId, group } = args;
  if (group.accountId !== accountId) throw new Error('account mismatch');
  if (!group.channelId || !group.waGroupId) return [];
  const api = createWhapiGroupsApi(admin, accountId);
  const [raw, channels] = await Promise.all([
    api.getParticipants(group.channelId, group.waGroupId),
    loadChannels(admin, accountId),
  ]);
  if (raw === null) return null;
  const own = channels.find((c) => c.id === group.channelId)?.wabaId;
  // The same number rule as a sent mention (normalizeMentions): 8–15 digits.
  const waIds = raw.filter((w) => /^\d{8,15}$/.test(w));
  const [staff, contacts] = await Promise.all([
    staffNames(admin, accountId, waIds, await visiblePeople(rls)),
    contactNames(rls, accountId, waIds),
  ]);
  return toMentionMembers(
    waIds.filter((w) => !staff.hidden.has(w)),
    { staff: staff.names, contacts },
    own ? [normalizePhone(own)] : []
  );
}
