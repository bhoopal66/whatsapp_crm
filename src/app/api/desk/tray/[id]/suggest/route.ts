// POST /api/desk/tray/[id]/suggest — a suggested case for a tray
// document (migration 235, design 035 D12): `{ suggestion }`, one of
// suggested (caseId, p) | off | failed | unsure | tie. Advice only:
// nothing is filed, linked, sent or changed; the Tray tab never
// pre-selects it. Only someone who may sort the item asks. A suggestion
// shown is recorded best-effort for the agreement figure (341).
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import {
  checkRateLimit,
  RATE_LIMITS,
  rateLimitResponse,
} from '@/lib/rate-limit';
import { deskErrorResponse, requireUuid } from '@/lib/desk/http';
import {
  DeskRefusedError,
  DeskStoreError,
  DESK_REFUSALS,
  type DeskRefusal,
} from '@/lib/desk/store';
import { suggestTrayCase } from '@/lib/desk/suggest';
import { recordSuggestionShown } from '@/lib/desk/suggestion-agreement';
import { supabaseAdmin } from '@/lib/submission-groups/server';

type Params = { params: Promise<{ id: string }> };

export async function POST(_request: Request, { params }: Params) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const trayId = requireUuid((await params).id, 'id');
    // One Jev request per click: bound a held-down button or a script.
    const limit = checkRateLimit(
      `desk-suggest:${ctx.userId}`,
      RATE_LIMITS.deskSuggestUser
    );
    if (!limit.success) return rateLimitResponse(limit);
    const admin = supabaseAdmin();
    let out;
    try {
      out = await suggestTrayCase(
        admin,
        ctx.userId,
        ctx.accountId,
        trayId
      );
    } catch (err) {
      const e = err as { hint?: unknown; code?: string };
      if (
        typeof e.hint === 'string' &&
        (DESK_REFUSALS as readonly string[]).includes(e.hint)
      )
        throw new DeskRefusedError(e.hint as DeskRefusal);
      throw new DeskStoreError('desk_tray_suggest_input', e.code ?? null);
    }
    if (out.suggestion.status === 'suggested')
      await recordSuggestionShown(
        admin,
        ctx.userId,
        ctx.accountId,
        trayId,
        out.suggestion.caseId
      );
    return NextResponse.json({ suggestion: out.suggestion });
  } catch (err) {
    return deskErrorResponse(err, 'tray suggest');
  }
}
