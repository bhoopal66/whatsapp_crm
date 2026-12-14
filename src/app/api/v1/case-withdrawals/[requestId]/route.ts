// ============================================================
// POST /api/v1/case-withdrawals/{id} — Compass's answer for one pulled
// withdrawal (migration 429; scope case_withdrawals:sync, so only the
// key given to Compass can mark a withdrawal done, not any key that can
// write submission groups):
//   { "applied": true }                     recorded: the request is done
//   { "applied": false, "error": "..." }    refused: kept, pulled again
// 404 `not_found` for an unknown id, another workspace's, or one no
// longer waiting.
// ============================================================
import { requireApiKey } from '@/lib/auth/api-context';
import { badRequest, fail, ok, toApiErrorResponse } from '@/lib/api/v1/respond';

type Params = { params: Promise<{ requestId: string }> };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: Request, { params }: Params) {
  try {
    const ctx = await requireApiKey(request, 'case_withdrawals:sync');
    const id = (await params).requestId;
    if (!UUID.test(id)) return fail('not_found', 'Withdrawal not found', 404);
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      throw badRequest('Body must be JSON');
    }
    const applied = (body as { applied?: unknown })?.applied;
    const reason = (body as { error?: unknown })?.error;
    if (typeof applied !== 'boolean')
      throw badRequest('applied must be true or false');
    const { data, error } = await ctx.supabase.rpc(
      'case_withdrawal_mark_synced',
      {
        p_account: ctx.accountId,
        p_request: id,
        p_ok: applied,
        p_error: typeof reason === 'string' ? reason.slice(0, 300) : null,
      }
    );
    if (error) {
      console.error('[v1 case-withdrawals] ack failure:', error.code);
      return fail('internal', 'Internal server error', 500);
    }
    if (data !== true) return fail('not_found', 'Withdrawal not found', 404);
    return ok({ id, applied });
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
