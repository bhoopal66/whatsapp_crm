// ============================================================
// /api/contacts/[id]/wa-history — the customer's WhatsApp history
// imports (migration 399, docs/agents/wa-history).
//
// GET (viewer+) → `{ imports, canImport, extractorConfigured }`: the
// imports newest first, read through the CALLER's RLS client (staff who
// can view the contact; a bank guest never), whether the caller may
// start one (owner/admin) and whether the extractor sidecar is set up.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { canImportWhatsAppHistory } from '@/lib/auth/roles';
import { isUuid } from '@/lib/memory/contact-http';
import { extractorConfig } from '@/lib/wa-history/extractor-client';
import {
  IMPORT_COLUMNS,
  loadVisibleContact,
  NO_STORE,
  refuse,
} from '@/lib/wa-history/http';

type Params = { params: Promise<{ id: string }> };

const IMPORTS_MAX = 50;

export async function GET(_request: Request, { params }: Params) {
  try {
    const ctx = await requireRole('viewer');
    const { id } = await params;
    if (!isUuid(id)) return refuse('invalid_request', 400);
    if (!(await loadVisibleContact(ctx, id))) return refuse('not_found', 404);

    const { data, error } = await ctx.supabase
      .from('wa_history_imports')
      .select(IMPORT_COLUMNS)
      .eq('account_id', ctx.accountId)
      .eq('contact_id', id)
      .order('created_at', { ascending: false })
      .limit(IMPORTS_MAX);
    if (error) throw new Error(`wa_history_imports read: ${error.code}`);
    return NextResponse.json(
      {
        imports: data ?? [],
        canImport: canImportWhatsAppHistory(ctx.role),
        extractorConfigured: extractorConfig(process.env) !== null,
      },
      { headers: NO_STORE }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
