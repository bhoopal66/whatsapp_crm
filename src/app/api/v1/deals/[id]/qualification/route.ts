// ============================================================
// /api/v1/deals/{id}/qualification (migration 478)
//
// GET   (scope deals:read)  — the deal's checklist: all six criteria
//       (budget, authority, need, timeline, eligibility, documents) in
//       order, each yes / no / unknown with a note, or status null when
//       not assessed yet.
// PATCH (scope deals:write) — set or clear the criteria given:
//       { "budget": { "status": "yes", "note": "…" }, "need": null }.
//       Answers the whole checklist after the change.
//
// Account-scoped: a foreign or malformed deal id is 404. The service
// role skips the row rules, so the workspace check is made here.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { loadPeople } from '@/lib/api/v1/deals';
import {
  QUALIFICATION_COLUMNS,
  parseQualificationPatch,
  serializeQualification,
} from '@/lib/api/v1/qualification';
import { isUuid } from '@/lib/chat/mentions';

type Params = { params: Promise<{ id: string }> };
type Row = Record<string, unknown>;
type Ctx = Awaited<ReturnType<typeof requireApiKey>>;

async function dealExists(ctx: Ctx, id: string): Promise<boolean> {
  const { data, error } = await ctx.supabase
    .from('deals')
    .select('id')
    .eq('id', id)
    .eq('account_id', ctx.accountId)
    .maybeSingle();
  if (error) throw error;
  return !!data;
}

async function readChecklist(ctx: Ctx, id: string) {
  const { data, error } = await ctx.supabase
    .from('deal_qualification')
    .select(QUALIFICATION_COLUMNS)
    .eq('deal_id', id)
    .eq('account_id', ctx.accountId);
  if (error) throw error;
  const rows = (data ?? []) as Row[];
  const people = await loadPeople(ctx.supabase, ctx.accountId, {
    userIds: rows
      .map((r) => r.updated_by as string | null)
      .filter((v): v is string => !!v),
  });
  return serializeQualification(rows, people);
}

export async function GET(request: Request, { params }: Params) {
  try {
    const ctx = await requireApiKey(request, 'deals:read');
    const { id } = await params;
    if (!isUuid(id) || !(await dealExists(ctx, id)))
      return fail('not_found', 'Deal not found', 404);
    return ok(await readChecklist(ctx, id));
  } catch (err) {
    return toApiErrorResponse(err);
  }
}

export async function PATCH(request: Request, { params }: Params) {
  try {
    const ctx = await requireApiKey(request, 'deals:write');
    const { id } = await params;
    if (!isUuid(id)) return fail('not_found', 'Deal not found', 404);
    const parsed = parseQualificationPatch(
      await request.json().catch(() => null)
    );
    if (!parsed.ok) return fail('bad_request', parsed.message, 400);
    if (!(await dealExists(ctx, id)))
      return fail('not_found', 'Deal not found', 404);

    const db = ctx.supabase;
    // A note left out keeps the one stored.
    const keep = parsed.changes
      .filter((c) => !c.clear && c.note === undefined)
      .map((c) => c.criterion);
    const stored = new Map<string, string | null>();
    if (keep.length) {
      const { data, error } = await db
        .from('deal_qualification')
        .select('criterion, note')
        .eq('deal_id', id)
        .eq('account_id', ctx.accountId)
        .in('criterion', keep);
      if (error) throw error;
      for (const r of (data ?? []) as Row[])
        stored.set(r.criterion as string, (r.note as string | null) ?? null);
    }
    const set = parsed.changes.flatMap((c) =>
      c.clear
        ? []
        : [
            {
              deal_id: id,
              account_id: ctx.accountId,
              criterion: c.criterion,
              status: c.status,
              note:
                c.note === undefined
                  ? (stored.get(c.criterion) ?? null)
                  : c.note,
            },
          ]
    );
    const clear = parsed.changes.filter((c) => c.clear).map((c) => c.criterion);
    if (set.length) {
      const { error } = await db
        .from('deal_qualification')
        .upsert(set, { onConflict: 'deal_id,criterion' });
      if (error) {
        // The deal deleted meanwhile.
        if (error.code === '23503')
          return fail('not_found', 'Deal not found', 404);
        throw error;
      }
    }
    if (clear.length) {
      const { error } = await db
        .from('deal_qualification')
        .delete()
        .eq('deal_id', id)
        .eq('account_id', ctx.accountId)
        .in('criterion', clear);
      if (error) throw error;
    }
    return ok(await readChecklist(ctx, id));
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
