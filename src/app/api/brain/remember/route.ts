// ============================================================
// POST /api/brain/remember — a staff member's "remember this" (022b,
// migration 194). Agent and up. Body `{ text (1-4000), caseId?,
// contactId? }`: a case must be readable by the caller (404 otherwise), a
// contact visible through the caller's RLS client (404 otherwise). The
// text is redacted before it is stored; a redaction refusal is 422
// `{ error: 'REDACTION_REFUSED' }`. -> 201 `{ itemIds, duplicate }`, where
// `duplicate` means every chunk was already stored. Text is never logged.
// The pages built from the new items are then marked dirty (022d-2),
// best-effort: a failure is counted in brain_page_dirty_failures only.
// 392 "Replace…": an optional `replacesItemId` (uuid) marks that item
// replaced by the new note's first item (brain_item_mark_replaced) once
// the note is stored. The answer stays 201 and adds `replaced` (true when
// the mark changed something) and, on a refusal, `replaceError: <hint>`
// (ITEM_NOT_FOUND, NOT_ALLOWED, SCOPE_INVALID, TARGET_REPLACED,
// ALREADY_REPLACED). There is no mark, `replaced: false`, when nothing was
// stored, and when any chunk was already stored (notes de-duplicate
// across cases, so the item would not be this case's newer version):
// then `replaceError: 'DUPLICATE_NOTE'`. A retry of a Replace whose mark
// failed therefore needs changed text. Without `replacesItemId` the
// answer is exactly as above.
// ============================================================

import { NextResponse } from 'next/server';

import {
  ForbiddenError,
  assertSalesAccess,
  getCurrentAccount,
} from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { loadCaseForCaller, readObject, requiredText } from '@/lib/cases/http';
import { caseStore } from '@/lib/cases/server';
import { ingestRemember } from '@/lib/brain/ingest';
import { markPagesDirty } from '@/lib/brain/sink';
import { BrainError } from '@/lib/brain/store';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import {
  BrainHttpError,
  brainDeps,
  brainStore,
  brainPages,
  brainErrorResponse,
  optionalUuid,
  requireBrain,
  requireVisibleContact,
} from '@/lib/brain/server';

const TEXT_MAX = 4000;

export async function POST(request: Request) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    await requireBrain(ctx);
    if (!hasMinRole(ctx.role, 'agent')) throw new ForbiddenError();
    // Each note is redacted and embedded here.
    const limit = checkRateLimit(
      `brain:remember:${ctx.userId}`,
      RATE_LIMITS.adminAction
    );
    if (!limit.success) return rateLimitResponse(limit);
    const body = await readObject(request);
    const text = requiredText(body.text, 'text', TEXT_MAX);
    const caseId = optionalUuid(body.caseId, 'caseId');
    const contactId = optionalUuid(body.contactId, 'contactId');
    const replacesItemId = optionalUuid(body.replacesItemId, 'replacesItemId');
    if (caseId) await loadCaseForCaller(ctx, caseId, caseStore(ctx.accountId));
    if (contactId) await requireVisibleContact(ctx, contactId);
    const r = await ingestRemember(brainDeps(), ctx.userId, text, {
      accountId: ctx.accountId,
      caseId,
      contactId,
    });
    if (!r.ok) throw new BrainHttpError(422, 'REDACTION_REFUSED');
    // 022d-2: pages built from these items go dirty; never fails the call.
    await markPagesDirty(brainPages(), ctx.accountId, r.itemIds);
    // Remember items de-duplicate on (actor, text) whatever the case, so
    // a chunk that was already stored (r.existing, counted by
    // ingestRemember) may be an older note of another case: the old item
    // is marked only when every stored chunk is new.
    const replace = !replacesItemId
      ? {}
      : r.existing > 0
        ? { replaced: false, replaceError: 'DUPLICATE_NOTE' }
        : await markReplacedBy(ctx, replacesItemId, r.itemIds[0] ?? null);
    return NextResponse.json(
      {
        itemIds: r.itemIds,
        // Nothing new saved: every chunk was already stored (live), or
        // none could be stored (forgotten before, contact marked).
        duplicate:
          r.itemIds.length === 0
            ? r.skipped > 0
            : r.existing === r.itemIds.length,
        ...replace,
      },
      { status: 201 }
    );
  } catch (err) {
    return brainErrorResponse(err, 'remember');
  }
}

/**
 * The note is already stored, so a failed mark never fails the call: a
 * refusal is reported as `replaceError`, anything else logged (RPC name
 * and code only) and reported as `replaced: false`.
 */
async function markReplacedBy(
  ctx: { userId: string; accountId: string },
  oldId: string,
  newId: string | null
): Promise<{ replaced: boolean; replaceError?: string }> {
  if (newId === null) return { replaced: false };
  try {
    const replaced = await brainStore().markReplaced(
      ctx.userId,
      ctx.accountId,
      oldId,
      newId
    );
    return { replaced };
  } catch (err) {
    if (err instanceof BrainError && err.reason !== null)
      return { replaced: false, replaceError: err.reason };
    console.error(
      '[brain] remember replace failure:',
      err instanceof BrainError ? `${err.fn} ${err.code}` : 'unexpected'
    );
    return { replaced: false };
  }
}
