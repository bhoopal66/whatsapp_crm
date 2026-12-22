// ============================================================
// /api/v1/deals/{id}/contacts/{contactId} (scope deals:write, 465)
//
// PUT    { role } — put a contact on the deal with a role, or change
//        its role: champion, decision_maker, influencer, blocker,
//        user, other. 201 when added, 200 when changed.
// DELETE — take the contact off the deal (the deal's own customer
//        stays its customer; only the role goes).
//
// Account-scoped: a deal or contact of another workspace, or a
// malformed id, is 404. The service role skips the row rules, so the
// workspace checks are made here.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { loadPeople } from '@/lib/api/v1/deals';
import {
  DEAL_CONTACT_COLUMNS,
  serializeDealContact,
} from '@/lib/api/v1/deal-contacts';
import {
  DEAL_CONTACT_ROLES,
  isDealContactRole,
} from '@/lib/pipelines/deal-contacts';
import { isUuid } from '@/lib/chat/mentions';

type Params = { params: Promise<{ id: string; contactId: string }> };
type Row = Record<string, unknown>;

async function found(
  db: Awaited<ReturnType<typeof requireApiKey>>['supabase'],
  accountId: string,
  dealId: string,
  contactId: string
): Promise<'deal' | 'contact' | null> {
  const [deal, contact] = await Promise.all([
    db
      .from('deals')
      .select('id')
      .eq('id', dealId)
      .eq('account_id', accountId)
      .maybeSingle(),
    db
      .from('contacts')
      .select('id')
      .eq('id', contactId)
      .eq('account_id', accountId)
      .maybeSingle(),
  ]);
  if (deal.error) throw deal.error;
  if (contact.error) throw contact.error;
  if (!deal.data) return 'deal';
  if (!contact.data) return 'contact';
  return null;
}

export async function PUT(request: Request, { params }: Params) {
  try {
    const ctx = await requireApiKey(request, 'deals:write');
    const { id, contactId } = await params;
    if (!isUuid(id)) return fail('not_found', 'Deal not found', 404);
    if (!isUuid(contactId)) return fail('not_found', 'Contact not found', 404);
    const body = (await request.json().catch(() => null)) as Row | null;
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return fail('bad_request', 'The body must be a JSON object', 400);
    const extra = Object.keys(body).find((k) => k !== 'role');
    if (extra) return fail('bad_request', `'${extra}' is not a field`, 400);
    if (!isDealContactRole(body.role))
      return fail(
        'bad_request',
        `'role' must be one of ${DEAL_CONTACT_ROLES.join(', ')}`,
        400
      );
    const db = ctx.supabase;
    const missing = await found(db, ctx.accountId, id, contactId);
    if (missing === 'deal') return fail('not_found', 'Deal not found', 404);
    if (missing === 'contact')
      return fail('not_found', 'Contact not found', 404);

    const { data: existing, error: readError } = await db
      .from('deal_contacts')
      .select('deal_id')
      .eq('deal_id', id)
      .eq('contact_id', contactId)
      .eq('account_id', ctx.accountId)
      .maybeSingle();
    if (readError) throw readError;
    const write = existing
      ? db
          .from('deal_contacts')
          .update({ role: body.role })
          .eq('deal_id', id)
          .eq('contact_id', contactId)
          .eq('account_id', ctx.accountId)
      : db.from('deal_contacts').insert({
          deal_id: id,
          contact_id: contactId,
          account_id: ctx.accountId,
          role: body.role,
        });
    const { data, error } = await write.select(DEAL_CONTACT_COLUMNS).single();
    if (error) {
      // Added by someone else meanwhile, or the deal or contact deleted.
      if (error.code === '23505' || error.code === '23503')
        return fail(
          'conflict',
          'The deal or contact changed meanwhile; read it again',
          409
        );
      throw error;
    }
    const row = data as Row;
    const by = row.added_by as string | null;
    const people = await loadPeople(db, ctx.accountId, {
      userIds: by ? [by] : [],
    });
    return ok(serializeDealContact(row, people), existing ? 200 : 201);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}

export async function DELETE(request: Request, { params }: Params) {
  try {
    const ctx = await requireApiKey(request, 'deals:write');
    const { id, contactId } = await params;
    if (!isUuid(id)) return fail('not_found', 'Deal not found', 404);
    if (!isUuid(contactId)) return fail('not_found', 'Contact not found', 404);
    const { data, error } = await ctx.supabase
      .from('deal_contacts')
      .delete()
      .eq('deal_id', id)
      .eq('contact_id', contactId)
      .eq('account_id', ctx.accountId)
      .select('deal_id');
    if (error) throw error;
    if (!data || data.length === 0)
      return fail('not_found', 'That contact is not on the deal', 404);
    return ok({ deal_id: id, contact_id: contactId, removed: true });
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
