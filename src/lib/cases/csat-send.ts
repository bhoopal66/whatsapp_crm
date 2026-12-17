/**
 * Sends one case CSAT rating request (migration 246) to the customer's
 * company chat (whatsapp/company-chat-send.ts, which holds the rules of
 * such a send): the approved wording as text (buildCsatText), "Reply with a
 * number from 1 (not happy) to 5 (very happy)", or on Meta outside the
 * 24-hour window the approved utility template for the trigger with
 * {{1}} = first name, {{2}} = bank and product. A HELD request is retried
 * hourly by the SQL, which keeps only [a-z0-9_] of a reason.
 *
 * The row is stamped (case_csat_handoff, 281) as the last thing before the
 * gateway. A refusal is a CsatRefusal ('failed').
 *
 * Server-only.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  CompanyChatRefusal,
  sendCompanyChatMessage,
} from '@/lib/whatsapp/company-chat-send';

import {
  buildCsatText,
  csatFunctionMissing,
  csatParams,
  CsatRefusal,
  type CsatClaim,
  type CsatSendResult,
} from './csat';

/**
 * Stamps the row as handed over. Null: go ahead (also before 281, which has
 * no stamp). A failed stamp is tried once more, then held: case_csat_mark
 * takes a stamp whose answer was lost back.
 */
async function handOff(
  db: SupabaseClient,
  claim: CsatClaim
): Promise<{ outcome: 'held'; reason: string } | { outcome: 'lost' } | null> {
  for (let i = 0; ; i++) {
    const { data, error } = await db.rpc('case_csat_handoff', {
      p_id: claim.id,
      p_claimed_at: claim.claimedAt,
    });
    if (!error) return data === true ? null : { outcome: 'lost' };
    if (csatFunctionMissing(error)) return null;
    if (i > 0) {
      console.error('[cases] csat handoff read failed', error.code ?? '');
      return { outcome: 'held', reason: 'lookup_failed' };
    }
  }
}

export async function sendCaseCsat(
  db: SupabaseClient,
  claim: CsatClaim
): Promise<CsatSendResult> {
  const input = {
    trigger: claim.trigger,
    contactName: claim.contactName,
    bankName: claim.bankName,
    product: claim.product,
    language: claim.language,
  };
  try {
    return await sendCompanyChatMessage(db, {
      accountId: claim.accountId,
      conversationId: claim.conversationId,
      contactId: claim.contactId,
      text: buildCsatText(input),
      template: {
        name: claim.templateName,
        language: claim.language,
        params: csatParams(input),
        usable: (t) =>
          String(t.status ?? '').toLowerCase() === 'approved' &&
          String(t.category ?? '').toLowerCase() === 'utility' &&
          String(t.body_text ?? '').includes('{{1}}') &&
          String(t.body_text ?? '').includes('{{2}}'),
      },
      handOff: () => handOff(db, claim),
      logAs: '[cases] csat',
    });
  } catch (err) {
    if (err instanceof CompanyChatRefusal) throw new CsatRefusal(err.code);
    throw err;
  }
}
