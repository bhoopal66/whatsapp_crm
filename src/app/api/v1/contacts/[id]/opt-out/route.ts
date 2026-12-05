// ============================================================
// POST /api/v1/contacts/{id}/opt-out — record that the customer asked
// not to be messaged (scope: contacts:opt_out). Body: none, or {}.
//
// One way only. It stamps contacts.opted_out_at, as the AI bot and the
// TypeSafe watch do (lib/ai/opt-out.ts, migration 076), and never
// clears it: taking a customer back is an admin's decision in the app,
// not something an API client decides from a chat. A contact already
// opted out keeps its stamp and answers 200 as it is (safe to repeat).
//
// What follows is the database's, as for every other writer: every
// broadcast leaves the customer out, a single send to them is refused
// (customer_opted_out), and 134's trigger sends the contact.opted_out
// webhook once, on the change. The service role passes
// contacts_opt_out_guard; the write is scoped to the key's account.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { getContactById } from '@/lib/api/v1/contacts';
import { isUuid } from '@/lib/chat/mentions';

type Params = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Params) {
  try {
    const ctx = await requireApiKey(request, 'contacts:opt_out');
    const { id } = await params;
    if (!isUuid(id)) return fail('not_found', 'Contact not found', 404);
    const raw = await request.text();
    if (raw.trim()) {
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        body = null;
      }
      if (
        !body ||
        typeof body !== 'object' ||
        Array.isArray(body) ||
        Object.keys(body).length > 0
      )
        return fail(
          'bad_request',
          'The body must be empty: this records an opt-out and takes no fields',
          400
        );
    }

    const before = await getContactById(ctx.supabase, ctx.accountId, id);
    if (!before) return fail('not_found', 'Contact not found', 404);
    if (before.opted_out_at) return ok(before);

    const { error } = await ctx.supabase
      .from('contacts')
      .update({ opted_out_at: new Date().toISOString() })
      .eq('id', id)
      .eq('account_id', ctx.accountId)
      // Never moves a stamp another writer set meanwhile.
      .is('opted_out_at', null);
    if (error) {
      console.error('[api/v1/contacts] opt-out error:', error.code);
      return fail('internal', 'Failed to record the opt-out', 500);
    }
    const after = await getContactById(ctx.supabase, ctx.accountId, id);
    if (!after) return fail('not_found', 'Contact not found', 404);
    return ok(after);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
