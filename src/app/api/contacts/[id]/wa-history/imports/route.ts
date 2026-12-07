// ============================================================
// /api/contacts/[id]/wa-history/imports — queue a WhatsApp history
// import of the customer (owner/admin, migration 400).
//
// POST { source, files: { backup: {size}, key_file?, wa_db?, media? } }
//   → 201 { importId, uploads: { <part>: { path, token, signedUrl } } }
// The browser then uploads each part to `wa-history-staging` with
// `uploadToSignedUrl(path, token, file)` and calls .../start.
//
// The contact is read through the CALLER's RLS client first (404 when
// hidden or in another account); only then does the service role create
// the import (`wa_history_import_create`, which re-checks owner/admin
// and the contact's account) and sign the upload URLs. Declared sizes
// are the sidecar's limits; the start route's import reads the real ones.
// 409 import_running while another import of the contact is open.
// 503 extractor_not_configured when the sidecar is not set up: without
// it, start can never run, and the queued import would block the contact
// (ZWH01) until the stale sweep.
// ============================================================

import { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/ai/admin-client';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { canImportWhatsAppHistory } from '@/lib/auth/roles';
import { isUuid } from '@/lib/memory/contact-http';
import {
  extractorConfig,
  WA_HISTORY_SOURCES,
  type WaHistorySource,
} from '@/lib/wa-history/extractor-client';
import { WA_HISTORY_STAGING_BUCKET } from '@/lib/wa-history/housekeeping';
import {
  loadVisibleContact,
  NO_STORE,
  phoneDigitsOf,
  refuse,
  STAGED_SIZE_MAX,
} from '@/lib/wa-history/http';
import { stagingPrefix } from '@/lib/wa-history/run-import';

type Params = { params: Promise<{ id: string }> };
type Part = keyof typeof STAGED_SIZE_MAX;

const PARTS = Object.keys(STAGED_SIZE_MAX) as Part[];

/** The RPC's refusals (SQLSTATE) as the route's answers. */
const CREATE_REFUSALS: Record<string, [string, number]> = {
  ZWH01: ['import_running', 409],
  '42501': ['forbidden', 403],
  '22023': ['invalid_source', 400],
  P0002: ['not_found', 404],
};

/** The declared parts, or the refusal code. */
function parseFiles(
  source: WaHistorySource,
  files: unknown
): Partial<Record<Part, number>> | string {
  if (!files || typeof files !== 'object' || Array.isArray(files))
    return 'invalid_files';
  const sizes: Partial<Record<Part, number>> = {};
  for (const [name, value] of Object.entries(files)) {
    if (!(PARTS as string[]).includes(name)) return 'invalid_files';
    const size = (value as { size?: unknown } | null)?.size;
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0)
      return 'invalid_size';
    if (size > STAGED_SIZE_MAX[name as Part]) return 'too_large';
    sizes[name as Part] = size;
  }
  if (sizes.backup === undefined) return 'backup_required';
  const crypt1214 =
    source === 'android_crypt12' || source === 'android_crypt14';
  if (crypt1214 && sizes.key_file === undefined) return 'key_file_required';
  if (source === 'android_plain' && sizes.key_file !== undefined)
    return 'key_file_not_allowed';
  return sizes;
}

export async function POST(request: Request, { params }: Params) {
  try {
    const ctx = await requireRole('viewer');
    if (!canImportWhatsAppHistory(ctx.role)) return refuse('forbidden', 403);
    const { id } = await params;
    if (!isUuid(id)) return refuse('invalid_request', 400);

    let body: { source?: unknown; files?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return refuse('invalid_request', 400);
    }
    if (!body || typeof body !== 'object')
      return refuse('invalid_request', 400);
    const source = body.source;
    if (!(WA_HISTORY_SOURCES as readonly unknown[]).includes(source))
      return refuse('invalid_source', 400);
    const sizes = parseFiles(source as WaHistorySource, body.files);
    if (typeof sizes === 'string') return refuse(sizes, 400);

    const contact = await loadVisibleContact<{
      id: string;
      account_id: string;
      phone: string | null;
    }>(ctx, id, 'id, account_id, phone');
    if (!contact) return refuse('not_found', 404);
    // Before the import exists: a queued import blocks the contact.
    if (!phoneDigitsOf(contact.phone)) return refuse('no_phone', 400);
    if (!extractorConfig(process.env))
      return refuse('extractor_not_configured', 503);

    const admin = supabaseAdmin();
    const create = () =>
      admin.rpc('wa_history_import_create', {
        p_account: ctx.accountId,
        p_contact: id,
        p_user: ctx.userId,
        p_source: source,
      });
    let { data: importId, error } = await create();
    if (error?.code === 'ZWH01') {
      // A dead import (a restart cut it off) blocks the contact until the
      // cron sweep: close the stale ones now and try once more. A failing
      // sweep is ignored: the original 409 stands.
      const { error: sweepError } = await admin.rpc(
        'wa_history_import_fail_stale'
      );
      if (!sweepError) ({ data: importId, error } = await create());
    }
    if (error) {
      const refusal = CREATE_REFUSALS[error.code ?? ''];
      if (refusal) return refuse(refusal[0], refusal[1]);
      throw new Error(`wa_history_import_create: ${error.code}`);
    }
    if (typeof importId !== 'string')
      throw new Error('wa_history_import_create: no id');

    const prefix = stagingPrefix(ctx.accountId, importId);
    const uploads: Record<
      string,
      { path: string; token: string; signedUrl: string }
    > = {};
    for (const part of PARTS) {
      if (sizes[part] === undefined) continue;
      const path = `${prefix}/${part}`;
      const { data, error: signError } = await admin.storage
        .from(WA_HISTORY_STAGING_BUCKET)
        .createSignedUploadUrl(path);
      if (signError || !data) {
        // Close the import, or it blocks the contact (ZWH01) until the
        // stale sweep three hours later. It is still queued (nobody has
        // its id yet), and wa_history_import_cancel ends only a queued one.
        await admin
          .rpc('wa_history_import_cancel', {
            p_import: importId,
            p_error: 'storage_upload_failed',
          })
          .then(
            () => undefined,
            () => undefined
          );
        throw new Error(`wa-history signed upload url: ${part}`);
      }
      uploads[part] = {
        path: data.path,
        token: data.token,
        signedUrl: data.signedUrl,
      };
    }
    return NextResponse.json(
      { importId, uploads },
      { status: 201, headers: NO_STORE }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
