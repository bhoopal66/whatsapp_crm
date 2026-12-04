// ============================================================
// POST /api/brain/replaced — "Mark outdated / Replace…" on a second brain
// item (migration 392, brain_item_mark_replaced). Agent and up, sales
// access, brain switched on; bucket `brain:mark:<userId>` (adminAction).
// Body `{ itemId: uuid, replacedBy?: uuid }`: marks itemId replaced by
// replacedBy, or by nothing stored when it is absent. Both items must be
// readable by the caller; the actor and account come from the session.
// -> 200 `{ changed }`, false when the same mark was already active.
// Refusals `{ error: <hint> }`: ITEM_NOT_FOUND 404 (missing, forgotten or
// unreadable, either item), NOT_ALLOWED 403 (no brain role, or the item
// carries someone else's mark and the caller is not an admin),
// SCOPE_INVALID 400 (an item replacing itself), TARGET_REPLACED 409
// (replacedBy is itself replaced), ALREADY_REPLACED 409 (a newer version
// in its slot already replaces itemId).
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
  optionalUuid,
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
    const replacedBy = optionalUuid(body.replacedBy, 'replacedBy');
    const changed = await brainStore().markReplaced(
      ctx.userId,
      ctx.accountId,
      itemId,
      replacedBy
    );
    return NextResponse.json({ changed });
  } catch (err) {
    return brainErrorResponse(err, 'replaced', BRAIN_MARK_STATUS);
  }
}
