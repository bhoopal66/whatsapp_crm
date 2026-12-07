// ============================================================
// /api/contacts/[id]/wa-history/imports/[importId]/start — run a queued
// WhatsApp history import (owner/admin, migration 400).
//
// POST { key?: string } → 202 { status: 'running' }; the work (sidecar
// extraction, rows, media) runs in `after()` via `runImport`, which
// never throws and finishes the import done or failed itself.
//
// Order: the contact through the CALLER's RLS client (404), the
// extractor configured (503 extractor_not_configured), the import by
// id + account + contact with the service role (404; 409 not_queued),
// the key rules and the contact's number (400), then
// `wa_history_import_start` (queued → running) BEFORE the response.
//
// Key rules:
//   android_crypt15  the staged key_file (encrypted_backup.key), or else
//                    a body key of exactly 64 hex (key_required/bad_key);
//                    never both (key_not_allowed)
//   android_crypt12/14  the staged key_file only (key_not_allowed)
//   android_plain    no key (key_not_allowed)
// The key is held only in memory: it is never logged, stored, put in an
// error or a response, and the `after()` closure lets go of it as soon
// as runImport has it (runImport drops it after the sidecar call).
// ============================================================

import { after, NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/ai/admin-client';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { canImportWhatsAppHistory } from '@/lib/auth/roles';
import { isUuid } from '@/lib/memory/contact-http';
import {
  extractorConfig,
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
import { runImport, stagingPrefix } from '@/lib/wa-history/run-import';

// How long `after()` may run. An import (extractor call bounded at 30
// min, then rows and media) runs only where the extractor sidecar is
// reachable: our self-hosted Docker image, whose `next start` runs
// `after()` to completion in the server process and ignores this value.
// A shutdown drains pending `after()` callbacks only for the drain
// period, so an import cut off by a restart stays `running` until the
// stale sweep marks it failed. Serverless hosts (Vercel) reject a value
// over their plan's limit at deploy, and have no sidecar to reach, so
// this stays at the repository's usual ceiling.
export const maxDuration = 300;

type Params = { params: Promise<{ id: string; importId: string }> };

const HEX_KEY = /^[0-9a-fA-F]{64}$/;

interface ContactRow {
  id: string;
  account_id: string;
  phone: string | null;
}

export async function POST(request: Request, { params }: Params) {
  try {
    const ctx = await requireRole('viewer');
    if (!canImportWhatsAppHistory(ctx.role)) return refuse('forbidden', 403);
    const { id, importId } = await params;
    if (!isUuid(id) || !isUuid(importId)) return refuse('invalid_request', 400);

    let body: unknown = {};
    const text = await request.text();
    if (text.trim()) {
      try {
        body = JSON.parse(text);
      } catch {
        return refuse('invalid_request', 400);
      }
    }
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return refuse('invalid_request', 400);
    const rawKey = (body as { key?: unknown }).key;
    if (rawKey !== undefined && rawKey !== null && typeof rawKey !== 'string')
      return refuse('bad_key', 400);
    const bodyKey = typeof rawKey === 'string' && rawKey !== '' ? rawKey : null;

    const contact = await loadVisibleContact<ContactRow>(
      ctx,
      id,
      'id, account_id, phone'
    );
    if (!contact) return refuse('not_found', 404);

    const config = extractorConfig(process.env);
    if (!config) return refuse('extractor_not_configured', 503);

    const admin = supabaseAdmin();
    const { data: row, error } = await admin
      .from('wa_history_imports')
      .select('id, status, source')
      .eq('id', importId)
      .eq('account_id', ctx.accountId)
      .eq('contact_id', id)
      .maybeSingle();
    if (error) throw new Error(`wa_history_imports read: ${error.code}`);
    const imp = row as { status: string; source: WaHistorySource } | null;
    if (!imp) return refuse('import_not_found', 404);
    if (imp.status !== 'queued') return refuse('not_queued', 409);

    // From here every refusal, and every failure, closes the queued
    // import (failed, with its code): left queued, it would block the
    // contact (ZWH01) until the 3 h stale sweep. Through
    // `wa_history_import_cancel`, which ends only a still-queued import:
    // if a duplicate /start has made it `running` meanwhile, that run is
    // left alone. Best effort: the answer stands either way.
    let closed = false;
    const finish = async (code: string) => {
      closed = true;
      await admin
        .rpc('wa_history_import_cancel', {
          p_import: importId,
          p_error: code,
        })
        .then(
          () => undefined,
          () => undefined
        );
    };
    const close = async (code: string, status: number) => {
      await finish(code);
      return refuse(code, status);
    };

    let key: string | null = null;
    const phoneDigits = phoneDigitsOf(contact.phone);
    try {
      // Is a key file staged? (crypt15 takes it instead of a typed key.)
      const { data: staged, error: listError } = await admin.storage
        .from(WA_HISTORY_STAGING_BUCKET)
        .list(stagingPrefix(ctx.accountId, importId), { limit: 100 });
      if (listError) {
        await finish('staging_download_failed');
        throw new Error('wa-history staging list');
      }
      // The signed upload URLs cannot bound a size, so the staged objects
      // are held to the sidecar's limits here. The sizes declared at
      // create are not stored, so only the maximum is enforced.
      for (const o of staged ?? []) {
        const max = STAGED_SIZE_MAX[o.name as keyof typeof STAGED_SIZE_MAX];
        const size = (o.metadata as { size?: unknown } | null)?.size;
        if (max !== undefined && typeof size === 'number' && size > max)
          return await close('too_large', 400);
      }
      const names = new Set((staged ?? []).map((o) => o.name));
      if (!names.has('backup')) return await close('backup_missing', 400);
      const keyFile = names.has('key_file');

      if (imp.source === 'android_crypt15' && !keyFile) {
        if (bodyKey === null) return await close('key_required', 400);
        if (!HEX_KEY.test(bodyKey)) return await close('bad_key', 400);
        key = bodyKey.toLowerCase();
      } else if (bodyKey !== null) {
        return await close('key_not_allowed', 400);
      } else if (imp.source !== 'android_plain' && !keyFile) {
        return await close('key_required', 400);
      }

      if (!phoneDigits) return await close('no_phone', 400);

      const { error: startError } = await admin.rpc('wa_history_import_start', {
        p_import: importId,
      });
      if (startError) {
        // Another request started it: that import is running, leave it.
        if (startError.code === 'ZWH02') return refuse('not_queued', 409);
        await finish('internal');
        throw new Error(`wa_history_import_start: ${startError.code}`);
      }
    } catch (err) {
      // Anything thrown before the import is running closes it too.
      if (!closed) await finish('internal');
      throw err;
    }

    const { accountId } = ctx;
    const source = imp.source;
    let heldKey = key;
    after(async () => {
      const k = heldKey;
      heldKey = null;
      const result = await runImport({
        admin,
        accountId,
        contactId: id,
        importId,
        source,
        phoneDigits,
        key: k,
        config,
      });
      console.info(`[wa-history] import=${importId} ${result.status}`);
    });

    return NextResponse.json(
      { status: 'running' },
      { status: 202, headers: NO_STORE }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
