// ============================================================
// /api/contacts/[id]/wa-history/imports/[importId]/cancel — close a
// queued WhatsApp history import the dialog abandoned (owner/admin,
// migration 400).
//
// POST → 200 { status: 'failed' }. The import dialog calls it when an
// upload fails or the dialog closes after the import was created and
// before /start: left queued, the import would block the contact
// (ZWH01 import_running) until the 3 h stale sweep.
//
// Order, as in /start: the contact through the CALLER's RLS client
// (404) before any service-role call, then the import by id + account +
// contact (404 import_not_found), then only a `queued` one is closed via
// `wa_history_import_finish` (queued → failed, error `cancelled`);
// anything else is 409 not_queued. Its staged files are removed by the
// hourly sweep, as for any ended import.
// ============================================================

import { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/ai/admin-client';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { canImportWhatsAppHistory } from '@/lib/auth/roles';
import { isUuid } from '@/lib/memory/contact-http';
import { loadVisibleContact, NO_STORE, refuse } from '@/lib/wa-history/http';

type Params = { params: Promise<{ id: string; importId: string }> };

export async function POST(_request: Request, { params }: Params) {
  try {
    const ctx = await requireRole('viewer');
    if (!canImportWhatsAppHistory(ctx.role)) return refuse('forbidden', 403);
    const { id, importId } = await params;
    if (!isUuid(id) || !isUuid(importId)) return refuse('invalid_request', 400);

    const contact = await loadVisibleContact(ctx, id);
    if (!contact) return refuse('not_found', 404);

    const admin = supabaseAdmin();
    const { data: row, error } = await admin
      .from('wa_history_imports')
      .select('id, status')
      .eq('id', importId)
      .eq('account_id', ctx.accountId)
      .eq('contact_id', id)
      .maybeSingle();
    if (error) throw new Error(`wa_history_imports read: ${error.code}`);
    const imp = row as { status: string } | null;
    if (!imp) return refuse('import_not_found', 404);
    if (imp.status !== 'queued') return refuse('not_queued', 409);

    const { error: finishError } = await admin.rpc('wa_history_import_finish', {
      p_import: importId,
      p_status: 'failed',
      p_error: 'cancelled',
      p_counts: {},
      p_sha256: null,
    });
    if (finishError) {
      // Ended meanwhile (ZWH04 already finished, or another ZWH refusal).
      if (finishError.code?.startsWith('ZWH')) return refuse('not_queued', 409);
      throw new Error(`wa_history_import_finish: ${finishError.code}`);
    }

    return NextResponse.json(
      { status: 'failed' },
      { status: 200, headers: NO_STORE }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
