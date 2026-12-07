// ============================================================
// GET /api/v1/calls/{id} — one customer call (scope calls:read), with
// `transcript`: whether its transcript can be read (none, working,
// done, failed). The text itself is POST …/{id}/transcript, a separate,
// logged read under calls:transcripts. A call of another workspace, a
// call between colleagues or an erased call is 404.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { readApiCall, transcriptStatus } from '@/lib/api/v1/call-read';
import { loadPeople } from '@/lib/api/v1/deals';
import { personalConversationIds, serializeCall } from '@/lib/api/v1/calls';
import { isUuid } from '@/lib/chat/mentions';

type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
  try {
    const ctx = await requireApiKey(request, 'calls:read');
    const { id } = await params;
    if (!isUuid(id)) return fail('not_found', 'Call not found', 404);
    const row = await readApiCall(ctx.supabase, ctx.accountId, id);
    if (!row) return fail('not_found', 'Call not found', 404);
    const people = await loadPeople(ctx.supabase, ctx.accountId, {
      userIds: row.user_id ? [row.user_id as string] : [],
    });
    const personal = await personalConversationIds(
      ctx.supabase,
      ctx.accountId,
      [row.conversation_id as string | null]
    );
    const status = await transcriptStatus(ctx.supabase, ctx.accountId, id);
    return ok({ ...serializeCall(row, people, personal), transcript: status });
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
