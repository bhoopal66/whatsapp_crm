// ============================================================
// /api/v1/deals/{id}
//
// GET   (scope deals:read)  — read one deal.
// PATCH (scope deals:write) — change the fields given: title, status
//       (open/won/lost), stage_id (with pipeline_id to move pipelines),
//       value, currency, expected_close_date, notes, owner (a user id,
//       or null to unassign). `if_updated_at` refuses the write with
//       409 when the deal changed since that time, so a client showing
//       a before/after cannot write over a colleague's change.
//
// Account-scoped: a foreign or malformed id → 404. The service role
// skips deals_link_guard (286), so the checks it makes for a person
// are made here: a stage of the deal's (or the new) pipeline in this
// workspace, and an owner who is staff of this workspace.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import {
  DEAL_COLUMNS,
  loadPeople,
  loadStageNames,
  serializeDeal,
  type ApiDeal,
} from '@/lib/api/v1/deals';
import { dealUpdateRow, parseDealPatch } from '@/lib/api/v1/deal-patch';
import { isUuid } from '@/lib/chat/mentions';
import { STAFF_ROLES } from '@/lib/auth/roles';

type Params = { params: Promise<{ id: string }> };

async function readDeal(
  db: SupabaseClient,
  accountId: string,
  id: string
): Promise<{ row: Record<string, unknown>; deal: ApiDeal } | null> {
  const { data, error } = await db
    .from('deals')
    .select(DEAL_COLUMNS)
    .eq('id', id)
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  const row = data as Record<string, unknown>;
  const [stageNames, people] = await Promise.all([
    loadStageNames(db, accountId, row.stage_id ? [row.stage_id as string] : []),
    loadPeople(db, accountId, {
      profileIds: row.assigned_to ? [row.assigned_to as string] : [],
      userIds: row.user_id ? [row.user_id as string] : [],
    }),
  ]);
  return { row, deal: serializeDeal(row, stageNames, people) };
}

export async function GET(request: Request, { params }: Params) {
  try {
    const ctx = await requireApiKey(request, 'deals:read');
    const { id } = await params;
    if (!isUuid(id)) return fail('not_found', 'Deal not found', 404);
    const found = await readDeal(ctx.supabase, ctx.accountId, id);
    if (!found) return fail('not_found', 'Deal not found', 404);
    return ok(found.deal);
  } catch (err) {
    console.error(
      '[api/v1/deals] read error:',
      (err as { code?: string })?.code
    );
    return toApiErrorResponse(err);
  }
}

export async function PATCH(request: Request, { params }: Params) {
  try {
    const ctx = await requireApiKey(request, 'deals:write');
    const { id } = await params;
    if (!isUuid(id)) return fail('not_found', 'Deal not found', 404);
    const parsed = parseDealPatch(await request.json().catch(() => null));
    if (!parsed.ok) return fail('bad_request', parsed.message, 400);
    const { patch } = parsed;
    const db = ctx.supabase;

    const current = await readDeal(db, ctx.accountId, id);
    if (!current) return fail('not_found', 'Deal not found', 404);

    // The stage must be one of the target pipeline's, in this workspace.
    if (patch.stage_id) {
      const pipelineId =
        patch.pipeline_id ?? (current.row.pipeline_id as string);
      const { data, error } = await db
        .from('pipeline_stages')
        .select('id, pipelines!inner(account_id)')
        .eq('id', patch.stage_id)
        .eq('pipeline_id', pipelineId)
        .eq('pipelines.account_id', ctx.accountId)
        .maybeSingle();
      if (error) throw error;
      if (!data)
        return fail(
          'bad_request',
          "'stage_id' is not a stage of the deal's pipeline",
          400
        );
    }

    // The owner, as the profile the deal stores.
    let ownerProfileId: string | null | undefined;
    if (patch.owner) {
      const { data, error } = await db
        .from('profiles')
        .select('id')
        .eq('account_id', ctx.accountId)
        .eq('user_id', patch.owner)
        .in('account_role', [...STAFF_ROLES])
        .is('deactivated_at', null)
        .maybeSingle();
      if (error) throw error;
      if (!data)
        return fail(
          'bad_request',
          "'owner' must be an active staff member of this workspace",
          400
        );
      ownerProfileId = data.id as string;
    } else if (patch.owner === null) ownerProfileId = null;

    if (patch.if_updated_at) {
      // Compared as instants: the client may send a differently
      // formatted copy of the same time.
      if (
        Date.parse(patch.if_updated_at) !==
        Date.parse(current.row.updated_at as string)
      )
        return fail(
          'conflict',
          'The deal changed since if_updated_at; read it again',
          409
        );
    }
    let update = db
      .from('deals')
      .update(dealUpdateRow(patch, ownerProfileId))
      .eq('id', id)
      .eq('account_id', ctx.accountId);
    if (patch.if_updated_at)
      update = update.eq('updated_at', current.row.updated_at as string);
    // A stage alone is a stage of the pipeline just read: a concurrent
    // move to another pipeline must not leave a foreign stage behind.
    if (patch.stage_id && !patch.pipeline_id)
      update = update.eq('pipeline_id', current.row.pipeline_id as string);
    const { data: written, error } = await update.select('id');
    if (error) {
      if (
        error.code === '23514' ||
        error.code === '23503' ||
        error.code === '22003'
      )
        return fail(
          'bad_request',
          'The change was refused: check its values',
          400
        );
      throw error;
    }
    if (!written || written.length === 0) {
      // No row matched: deleted meanwhile, or changed since it was read.
      if (!(await readDeal(db, ctx.accountId, id)))
        return fail('not_found', 'Deal not found', 404);
      return fail(
        'conflict',
        'The deal changed since it was read; read it again',
        409
      );
    }

    const after = await readDeal(db, ctx.accountId, id);
    if (!after) return fail('not_found', 'Deal not found', 404);
    return ok(after.deal);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
