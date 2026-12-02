// ============================================================
// POST /api/brain/replaced/undo — undoes a staff "replaced" mark on a
// second brain item (migration 387, brain_item_unmark_replaced). Agent
// and up, sales access, brain switched on; bucket `brain:mark:<userId>`
// (adminAction), shared with the mark route. Body `{ itemId: uuid }`.
// Allowed for the mark's author or an admin who can read the item; the
// undone mark is kept as history. -> 200 `{ changed }`, false when the
// item carries no active mark. Refusals `{ error: <hint> }`:
// ITEM_NOT_FOUND 404 (missing, forgotten or unreadable, marked or not),
// NOT_ALLOWED 403 (another person's mark, or no brain role).
// ============================================================

import { NextResponse } from 'next/server';

import {
  ForbiddenError,
  assertSalesAccess,
  getCurrentAccount,
} from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { readObject } from '@/lib/cases/http';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import {
  BRAIN_MARK_STATUS,
  brainErrorResponse,
  brainStore,
  requireBrain,
  requiredUuid,
} from '@/lib/brain/server';

export async function POST(request: Request) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    await requireBrain(ctx);
    if (!hasMinRole(ctx.role, 'agent')) throw new ForbiddenError();
    const limit = checkRateLimit(
      `brain:mark:${ctx.userId}`,
      RATE_LIMITS.adminAction
    );
    if (!limit.success) return rateLimitResponse(limit);
    const body = await readObject(request);
    const itemId = requiredUuid(body.itemId, 'itemId');
    const changed = await brainStore().unmarkReplaced(
      ctx.userId,
      ctx.accountId,
      itemId
    );
    return NextResponse.json({ changed });
  } catch (err) {
    return brainErrorResponse(err, 'replaced/undo', BRAIN_MARK_STATUS);
  }
}
