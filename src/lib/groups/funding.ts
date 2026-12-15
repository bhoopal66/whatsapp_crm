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
import { phoneVariants } from '@/lib/whatsapp/phone-utils';

const rowsOf = <T>(res: { data: unknown; error: unknown }): T[] => {
  if (res.error) throw res.error;
  return (res.data ?? []) as T[];
};

/**
 * Ids of the work groups to list under "Funded or unfunded". A failed read
 * is logged and answers none: every group then stays in the main section.
 */
export async function groupsAwaitingFunding(
  rls: SupabaseClient,
  admin: SupabaseClient,
  accountId: string
): Promise<Set<string>> {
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
      customers.flat().flatMap((c) => phoneVariants(c.phone_normalized ?? ''))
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
    return new Set(members.flat().map((m) => m.group_id));
  } catch (err) {
    console.error('[groups] groups awaiting funding not read', err);
    return new Set();
  }
}
