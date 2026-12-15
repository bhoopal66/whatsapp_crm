/**
 * "Funded or unfunded" on Work groups: the groups that hold a customer
 * whose case the bank approved and which still waits for Funded or Unfunded
 * (422). A work group has no case of its own, so the link is the customer's
 * phone number among its members, read when the list is asked for: a group
 * comes and goes by itself and nothing is stored.
 *
 * Both the cases and the members are read through the caller's own RLS, so
 * nobody learns from this list of a case they may not see. Only the
 * customers' numbers come from the service role (a coordinator may see a
 * case without its contact), and they never leave the server.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { chunkIds } from '@/lib/contacts/fuzzy-search';
import { internationalForms } from '@/lib/contacts/phone-match';

const rowsOf = <T>(res: { data: unknown; error: unknown }): T[] => {
  if (res.error) throw res.error;
  return (res.data ?? []) as T[];
};

/** With no read marker, an older message counts as read (146). */
const NEW_FOR_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Those of the groups that hold an incoming message the caller has not
 * read, by the rule of the sidebar's count (`whatsapp_group_unread_count`,
 * 146). Asked for this section's few groups only. A failed read is logged
 * and marks none.
 */
async function withNewMessages(
  rls: SupabaseClient,
  groupIds: string[]
): Promise<Set<string>> {
  try {
    const pages = await Promise.all(
      chunkIds(groupIds).map(async (ids) =>
        rowsOf<{
          id: string;
          newest: { received_at: string }[];
          marker: { last_read_at: string }[];
        }>(
          await rls
            .from('whatsapp_groups')
            .select(
              'id, newest:whatsapp_group_messages!whatsapp_group_messages_group_fkey(received_at), marker:whatsapp_group_reads!whatsapp_group_reads_group_fkey(last_read_at)'
            )
            .in('id', ids)
            .neq('our_role', 'left')
            .eq('newest.direction', 'in')
            .order('received_at', {
              referencedTable: 'newest',
              ascending: false,
            })
            .limit(1, { referencedTable: 'newest' })
        )
      )
    );
    const unread = pages.flat().filter(({ newest, marker }) => {
      const since = marker[0]
        ? Date.parse(marker[0].last_read_at)
        : Date.now() - NEW_FOR_MS;
      return newest.some((m) => Date.parse(m.received_at) > since);
    });
    return new Set(unread.map((g) => g.id));
  } catch (err) {
    console.error('[groups] new messages of groups awaiting funding', err);
    return new Set();
  }
}

/**
 * The work groups to list under "Funded or unfunded", each with whether it
 * holds a message the caller has not read. A failed read is logged and
 * answers none: every group then stays in the main section.
 */
export async function groupsAwaitingFunding(
  rls: SupabaseClient,
  admin: SupabaseClient,
  accountId: string
): Promise<Map<string, boolean>> {
  try {
    const waiting = rowsOf<{ contact_id: string }>(
      await rls
        .from('submission_groups')
        .select('contact_id')
        .eq('account_id', accountId)
        .eq('status', 'ACTIVE')
        .not('approved_at', 'is', null)
        .not('contact_id', 'is', null)
    );
    const customers = await Promise.all(
      chunkIds([...new Set(waiting.map((w) => w.contact_id))]).map(
        async (ids) =>
          rowsOf<{ phone_normalized: string | null }>(
            await admin
              .from('contacts')
              .select('phone_normalized')
              .eq('account_id', accountId)
              .in('id', ids)
          )
      )
    );
    // The number, not `contact_id`: a member who joined since the last full
    // read of the group has no link yet (`applyParticipants`).
    const waIds = new Set(
      customers
        .flat()
        .flatMap((c) => internationalForms(c.phone_normalized ?? ''))
    );
    const members = await Promise.all(
      chunkIds([...waIds]).map(async (ids) =>
        rowsOf<{ group_id: string }>(
          await rls
            .from('whatsapp_group_participants')
            .select('group_id')
            .eq('account_id', accountId)
            .in('wa_id', ids)
        )
      )
    );
    const groups = [...new Set(members.flat().map((m) => m.group_id))];
    const unread = await withNewMessages(rls, groups);
    return new Map(groups.map((id) => [id, unread.has(id)]));
  } catch (err) {
    console.error('[groups] groups awaiting funding not read', err);
    return new Map();
  }
}
