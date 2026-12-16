/**
 * Where `/go/<case>` leads (app/go/[ref]): the short link the To submit
 * summaries carry for each case. The case's own WhatsApp group first, else
 * the customer's chat, else the case itself. Read with the caller's own
 * client, so each person lands on something they may open: a bank's
 * coordinator sees the group but not the sales chat. The summary's label
 * follows the same order (442's private.to_submit_case_links).
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { workspaceMark } from './ref-number';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/**
 * SUB-26-00482, 26-482 or NEW-26-00482: the running number is unique in its
 * workspace, which a link from a message names after it (26-482-96ced2).
 */
const REF = /^(?:(?:NEW|SUB)-)?([0-9]{2})-([0-9]{1,9})(?:-([0-9a-f]{6}))?$/i;

/** Null: no such case, or not one this person may see. Throws on a failed read. */
export async function caseChatPath(
  db: SupabaseClient,
  accountId: string,
  ref: string
): Promise<string | null> {
  const number = REF.exec(ref);
  if (!number && !UUID.test(ref)) return null;
  // Another workspace's case, while this one is open: not our 482.
  const mark = number?.[3]?.toLowerCase();
  if (mark && mark !== workspaceMark(accountId)) return null;
  const cases = db
    .from('cases')
    .select('id, group_id, contact_id')
    .eq('account_id', accountId);
  const { data: found, error } = await (
    number
      ? cases
          .eq('ref_seq', Number(number[2]))
          .eq('ref_year', 2000 + Number(number[1]))
      : cases.eq('id', ref)
  ).maybeSingle();
  if (error) throw new Error(`cases: ${error.message}`);
  if (!found) return null;

  const [group, chat] = await Promise.all([
    found.group_id
      ? db
          .from('submission_groups')
          .select('id')
          .eq('id', found.group_id)
          .eq('status', 'ACTIVE')
          .eq('wa_mode', 'group')
          .filter('wa_group_id', 'not.is', null)
          .maybeSingle()
      : null,
    found.contact_id
      ? db
          .from('conversations')
          .select('id')
          .eq('account_id', accountId)
          .eq('contact_id', found.contact_id)
          .order('last_message_at', { ascending: false, nullsFirst: false })
          .limit(1)
          .maybeSingle()
      : null,
  ]);
  // A read that failed is no reason to strand the person: the case opens.
  if (group?.data) return `/submission-groups/${group.data.id}`;
  if (chat?.data) return `/inbox?c=${chat.data.id}`;
  return `/cases/${found.id}`;
}
