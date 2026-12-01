// ============================================================
// /api/submission-groups/[id]/archive — a group's message archive (115).
// POST, not GET, because every view writes an audit row. Who may read is
// decided in SQL (sg_rule_can_read via the service); a refusal is 403.
// Answers messages in the detail route's view shape: the page shows both
// through one list, and a raw row has no `created_at` to render.
// ============================================================

import { NextResponse } from 'next/server';

import {
  assertSalesAccess,
  getCurrentAccount,
  toErrorResponse,
} from '@/lib/auth/account';
import { withGroupMediaGrant } from '@/lib/media/media-grant';
import { isUuid, ownGroup, SgHttpError } from '@/lib/submission-groups/http';
import {
  submissionGroupService,
  submissionGroupStore,
  supabaseAdmin,
} from '@/lib/submission-groups/server';
import { loadNames } from '@/lib/submission-groups/view-refs';
import { toMessageView } from '@/lib/submission-groups/views';

type Params = { params: Promise<{ id: string }> };

export async function POST(_request: Request, { params }: Params) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const { id } = await params;
    const group = ownGroup(
      isUuid(id) ? await submissionGroupStore().get(id) : null,
      ctx.accountId
    );
    const result = await submissionGroupService(ctx.accountId).viewArchive({
      groupId: group.id,
      userId: ctx.userId,
    });
    if (!result.allowed)
      throw new SgHttpError(403, "You can't view this group's archive");
    const names = await loadNames(
      supabaseAdmin(),
      ctx.accountId,
      result.messages.map((m) => m.senderUserId)
    );
    // A pass for the caller on each file (382): sg_read_archive admitted
    // them, and an ENDED group's rows are never visible through RLS, which
    // is all /api/media would otherwise ask.
    return NextResponse.json({
      messages: result.messages.map((m) => {
        const view = toMessageView(m, names);
        return { ...view, media: withGroupMediaGrant(view.media, ctx.userId) };
      }),
    });
  } catch (err) {
    if (err instanceof SgHttpError)
      return NextResponse.json(err.body, { status: err.status });
    return toErrorResponse(err);
  }
}
