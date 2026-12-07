// ============================================================
// /api/contacts/[id]/wa-history/imports/[importId]/upload-token — a new
// signed upload token for one staged part of a queued WhatsApp history
// import (owner/admin, migration 400).
//
// POST { part: 'backup' | 'key_file' | 'wa_db' | 'media' }
//   → 200 { path, token }
// storage-api re-checks the `createSignedUploadUrl` token on every TUS
// request and it expires (`UPLOAD_SIGNED_URL_EXPIRATION_TIME`, 2 h), so a
// long upload on a slow line asks for a new one (lib/wa-history/upload.ts).
//
// Order, as in /start and /cancel: the contact through the CALLER's RLS
// client (404) before any service-role call, then the import by id +
// account + contact (404 import_not_found), only while it is `queued`
// (409 not_queued: once /start has run, nothing more is uploaded). The
// path is rebuilt here from the import, exactly as the create route
// builds it (`stagingPrefix`/<part>); nothing the client sends names it.
// The token is signed with the create route's options (no upsert), so it
// grants nothing the first one did not. No rate limit beyond owner/admin
// and `queued`: a queued import lives at most 3 h (stale sweep), and a
// token reaches only its own staging object, removed with the import.
// ============================================================

import { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/ai/admin-client';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { canImportWhatsAppHistory } from '@/lib/auth/roles';
import { isUuid } from '@/lib/memory/contact-http';
import { WA_HISTORY_STAGING_BUCKET } from '@/lib/wa-history/housekeeping';
import {
  loadVisibleContact,
  NO_STORE,
  refuse,
  STAGED_SIZE_MAX,
} from '@/lib/wa-history/http';
import { stagingPrefix } from '@/lib/wa-history/run-import';

type Params = { params: Promise<{ id: string; importId: string }> };
type Part = keyof typeof STAGED_SIZE_MAX;

const PARTS = Object.keys(STAGED_SIZE_MAX) as Part[];

function isPart(value: unknown): value is Part {
  return (PARTS as unknown[]).includes(value);
}

export async function POST(request: Request, { params }: Params) {
  try {
    const ctx = await requireRole('viewer');
    if (!canImportWhatsAppHistory(ctx.role)) return refuse('forbidden', 403);
    const { id, importId } = await params;
    if (!isUuid(id) || !isUuid(importId)) return refuse('invalid_request', 400);

    let body: { part?: unknown } | null;
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return refuse('invalid_request', 400);
    }
    const part = body && typeof body === 'object' ? body.part : undefined;
    if (!isPart(part)) return refuse('invalid_part', 400);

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

    const path = `${stagingPrefix(ctx.accountId, importId)}/${part}`;
    const { data, error: signError } = await admin.storage
      .from(WA_HISTORY_STAGING_BUCKET)
      .createSignedUploadUrl(path);
    if (signError || !data?.token)
      throw new Error(`wa-history signed upload url: ${part}`);

    return NextResponse.json(
      { path, token: data.token },
      { status: 200, headers: NO_STORE }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
