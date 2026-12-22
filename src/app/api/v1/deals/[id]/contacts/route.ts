// ============================================================
// GET /api/v1/deals/{id}/contacts (scope deals:read): the people on a
// deal and their roles (migration 465), oldest first. Each names the
// contact by id (read it with GET /api/v1/contacts/{id}, scope
// contacts:read), its role, who added it (null: the API) and when.
// The deal's own customer is listed only when someone gave them a role.
// Account-scoped: a foreign or malformed deal id is 404.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { loadPeople } from '@/lib/api/v1/deals';
import {
  DEAL_CONTACT_COLUMNS,
  serializeDealContact,
} from '@/lib/api/v1/deal-contacts';
import { isUuid } from '@/lib/chat/mentions';

type Params = { params: Promise<{ id: string }> };
type Row = Record<string, unknown>;

export async function GET(request: Request, { params }: Params) {
  try {
    const ctx = await requireApiKey(request, 'deals:read');
    const { id } = await params;
    if (!isUuid(id)) return fail('not_found', 'Deal not found', 404);
    const db = ctx.supabase;
    const { data: deal, error: dealError } = await db
      .from('deals')
      .select('id')
      .eq('id', id)
      .eq('account_id', ctx.accountId)
      .maybeSingle();
    if (dealError) throw dealError;
    if (!deal) return fail('not_found', 'Deal not found', 404);
    const { data, error } = await db
      .from('deal_contacts')
      .select(DEAL_CONTACT_COLUMNS)
      .eq('deal_id', id)
      .eq('account_id', ctx.accountId)
      .order('created_at', { ascending: true })
      .limit(200);
    if (error) {
      console.error('[api/v1/deals/contacts] read error:', error.code);
      return fail('internal', 'Failed to read the deal contacts', 500);
    }
    const rows = (data ?? []) as Row[];
    const people = await loadPeople(db, ctx.accountId, {
      userIds: rows
        .map((r) => r.added_by as string | null)
        .filter((v): v is string => !!v),
    });
    return ok(rows.map((r) => serializeDealContact(r, people)).filter(Boolean));
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
