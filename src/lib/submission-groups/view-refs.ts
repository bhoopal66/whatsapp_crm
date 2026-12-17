/**
 * Server-side lookups behind the Submission Groups read routes: contact,
 * number and staff names for groups the caller has already been shown.
 * They run on the service role (an agent's RLS may hide the contact or the
 * number row) and every query is pinned to the caller's account.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { onlyVisible, visiblePeople } from '@/lib/auth/people-visibility';
import type { ToSubmitReminder } from '@/lib/staff-alerts/reminder-line';

import type { SubmissionGroup } from './store';
import {
  toChannelRef,
  toContactRef,
  type BankRef,
  type ChannelRef,
  type ContactRef,
} from './views';

/** How many contacts a name search may widen the list to. */
export const SEARCH_CONTACT_MAX = 200;

const unique = (ids: (string | null)[]): string[] => [
  ...new Set(ids.filter((x): x is string => x !== null)),
];

export async function loadRefs(
  admin: SupabaseClient,
  accountId: string,
  groups: readonly SubmissionGroup[]
): Promise<{
  contacts: Map<string, ContactRef>;
  channels: Map<string, ChannelRef>;
}> {
  const contactIds = unique(groups.map((g) => g.contactId));
  const channelIds = unique(groups.map((g) => g.channelId));
  const [contacts, channels] = await Promise.all([
    contactIds.length
      ? admin
          .from('contacts')
          .select('id, name, phone')
          .eq('account_id', accountId)
          .in('id', contactIds)
      : { data: [], error: null },
    channelIds.length
      ? admin
          .from('whatsapp_config')
          .select('id, label, waba_id')
          .eq('account_id', accountId)
          .in('id', channelIds)
      : { data: [], error: null },
  ]);
  if (contacts.error) throw new Error(`contacts: ${contacts.error.message}`);
  if (channels.error)
    throw new Error(`whatsapp_config: ${channels.error.message}`);
  const rows = (d: unknown) => (d ?? []) as Record<string, unknown>[];
  return {
    contacts: new Map(
      rows(contacts.data).map((r) => [String(r.id), toContactRef(r)])
    ),
    channels: new Map(
      rows(channels.data).map((r) => [String(r.id), toChannelRef(r)])
    ),
  };
}

/**
 * The bank of each group's case (one case per group, 122), by group id:
 * the case's `bank_code` and the workspace's name for it in `case_banks`
 * (the code when the name is blank). A group with no case yet, or whose
 * case has no bank, is absent. Both reads are pinned to the account.
 */
export async function loadBanks(
  admin: SupabaseClient,
  accountId: string,
  groupIds: readonly string[]
): Promise<Map<string, BankRef>> {
  const banks = new Map<string, BankRef>();
  if (!groupIds.length) return banks;
  const cases = await admin
    .from('cases')
    .select('group_id, bank_code')
    .eq('account_id', accountId)
    .in('group_id', [...groupIds]);
  if (cases.error) throw new Error(`cases: ${cases.error.message}`);
  const codeByGroup = new Map<string, string>();
  for (const r of (cases.data ?? []) as Record<string, unknown>[])
    if (r.group_id && r.bank_code)
      codeByGroup.set(String(r.group_id), String(r.bank_code));
  const codes = [...new Set(codeByGroup.values())];
  if (!codes.length) return banks;
  const named = await admin
    .from('case_banks')
    .select('code, name')
    .eq('account_id', accountId)
    .in('code', codes);
  if (named.error) throw new Error(`case_banks: ${named.error.message}`);
  const names = new Map<string, string>();
  for (const r of (named.data ?? []) as Record<string, unknown>[]) {
    const name = typeof r.name === 'string' ? r.name.trim() : '';
    if (name) names.set(String(r.code), name);
  }
  for (const [groupId, code] of codeByGroup)
    banks.set(groupId, { code, name: names.get(code) ?? code });
  return banks;
}

/**
 * The caller's unread count per group: ACTIVE (migration 173), and ENDED
 * with a customer's message they may read (267, 308). Unlike the
 * lookups here it takes the caller's RLS client: `sg_unread_by_group`
 * answers for `auth.uid()`, which the service role does not have. A count
 * is a decoration on the row, so any failure (the migration not applied
 * yet included) is an empty map, never a failed list.
 */
export async function loadUnread(
  rlsClient: SupabaseClient
): Promise<Map<string, number>> {
  try {
    const { data, error } = await rlsClient.rpc('sg_unread_by_group');
    if (error) throw error;
    return new Map(
      ((data ?? []) as Record<string, unknown>[]).map((r) => [
        String(r.group_id),
        Number(r.unread),
      ])
    );
  } catch {
    return new Map();
  }
}

/**
 * Of these groups, the ones whose case's agent `userId` leads (173). The
 * function is granted to the service role only. A label is a decoration on
 * the row, so an error (the migration not applied yet included) counts as
 * not led, never a failed list.
 */
export async function loadLedGroups(
  admin: SupabaseClient,
  userId: string,
  groupIds: readonly string[]
): Promise<Set<string>> {
  const led = await Promise.all(
    groupIds.map(async (id) => {
      try {
        const { data, error } = await admin.rpc('sg_leads_group_agent', {
          p_group: id,
          p_user: userId,
        });
        return !error && data === true;
      } catch {
        return false;
      }
    })
  );
  return new Set(groupIds.filter((_, i) => led[i]));
}

/** Staff full names in this account (one profile per workspace). */
export async function loadNames(
  admin: SupabaseClient,
  accountId: string,
  userIds: readonly (string | null)[]
): Promise<Map<string, string | null>> {
  const ids = unique([...userIds]);
  if (!ids.length) return new Map();
  const { data, error } = await admin
    .from('profiles')
    .select('user_id, full_name')
    .eq('account_id', accountId)
    .in('user_id', ids);
  if (error) throw new Error(`profiles: ${error.message}`);
  return new Map(
    ((data ?? []) as Record<string, unknown>[]).map((r) => [
      String(r.user_id),
      typeof r.full_name === 'string' ? r.full_name.trim() || null : null,
    ])
  );
}

/**
 * The days staff were reminded on WhatsApp that this group's case waits in
 * To submit (442), oldest first. A decoration on the chat: a failed read
 * is none, never a failed chat. `rlsClient` is the caller's: a person they
 * may not see (449) is null.
 */
export async function loadReminders(
  admin: SupabaseClient,
  rlsClient: SupabaseClient,
  accountId: string,
  groupId: string
): Promise<ToSubmitReminder[]> {
  try {
    const { data, error } = await admin.rpc('to_submit_reminders', {
      p_account: accountId,
      p_group: groupId,
    });
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as Array<{
      at: string;
      since: string;
      people: string[];
    }>;
    if (!rows.length) return [];
    const names = onlyVisible(
      await loadNames(
        admin,
        accountId,
        rows.flatMap((r) => r.people)
      ),
      await visiblePeople(rlsClient)
    );
    return rows.map(({ at, since, people }) => ({
      at,
      since,
      people: people.map((id) => names.get(id) ?? null),
    }));
  } catch (err) {
    console.error(
      '[submission-groups] reminders could not be read',
      groupId,
      err instanceof Error ? err.message : 'unknown'
    );
    return [];
  }
}

/**
 * The embed that keeps only contacts holding a submission group (115's
 * composite contact FK, named so it is never ambiguous). Without it the
 * cap below filled with the workspace's other contacts and a matching
 * group could be missed.
 */
export const GROUP_CONTACT_EMBED =
  'submission_groups!submission_groups_contact_fkey!inner(id)';

/**
 * Ids of this account's contacts that have a submission group and whose
 * name contains the (sanitised) term.
 */
export async function matchingContactIds(
  admin: SupabaseClient,
  accountId: string,
  term: string
): Promise<string[]> {
  const { data, error } = await admin
    .from('contacts')
    .select(`id, ${GROUP_CONTACT_EMBED}`)
    .eq('account_id', accountId)
    .ilike('name', `%${term}%`)
    .order('name')
    .order('id')
    .limit(SEARCH_CONTACT_MAX);
  if (error) throw new Error(`contacts: ${error.message}`);
  return ((data ?? []) as Record<string, unknown>[]).map((r) => String(r.id));
}

/**
 * The banks the caller holds (`coordinator_banks`) and, for the given
 * groups, each one's case bank. Service role, pinned to the account. The
 * case query is skipped without a held bank.
 */
export async function loadBankHolding(
  admin: SupabaseClient,
  accountId: string,
  userId: string,
  groupIds: readonly string[]
): Promise<{ held: Set<string>; bankByGroup: Map<string, string> }> {
  const held = new Set<string>();
  const bankByGroup = new Map<string, string>();
  const mine = await admin
    .from('coordinator_banks')
    .select('bank_code')
    .eq('account_id', accountId)
    .eq('user_id', userId);
  if (mine.error) throw new Error(`coordinator_banks: ${mine.error.message}`);
  for (const r of (mine.data ?? []) as Record<string, unknown>[])
    held.add(String(r.bank_code));
  if (!held.size || !groupIds.length) return { held, bankByGroup };
  const cases = await admin
    .from('cases')
    .select('group_id, bank_code')
    .eq('account_id', accountId)
    .in('group_id', [...groupIds]);
  if (cases.error) throw new Error(`cases: ${cases.error.message}`);
  for (const r of (cases.data ?? []) as Record<string, unknown>[])
    if (r.group_id && r.bank_code)
      bankByGroup.set(String(r.group_id), String(r.bank_code));
  return { held, bankByGroup };
}
