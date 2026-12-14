// ============================================================
// GET /api/v1/case-withdrawals — customer withdrawals approved and
// submitted in the CRM, not yet recorded by Compass (migration 429;
// scope case_withdrawals:sync, Compass's key alone: it carries the
// submitter's and approver's emails). Compass's taamul-connect service pulls
// these, records Customer Withdrawn as the submitter, then acks each one
// with POST /api/v1/case-withdrawals/{id}.
//
// `{ data: [{ id, submission_id, reason, submitted_at,
//   submitted_by_email, approved_by_email, last_error }] }`, oldest first, at most 50.
// ============================================================
import { requireApiKey } from '@/lib/auth/api-context';
import { fail, ok, toApiErrorResponse } from '@/lib/api/v1/respond';

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'case_withdrawals:sync');
    // ctx.supabase is the service-role client (requireApiKey).
    const { data, error } = await ctx.supabase.rpc(
      'case_withdrawal_pending_sync',
      {
        p_account: ctx.accountId,
        p_limit: 50,
      }
    );
    if (error) {
      console.error('[v1 case-withdrawals] list failure:', error.code);
      return fail('internal', 'Internal server error', 500);
    }
    const rows = (data as Array<Record<string, unknown>> | null) ?? [];
    return ok(
      rows.map((r) => ({
        id: r.request_id,
        submission_id: r.submission_ref,
        reason: r.reason,
        submitted_at: r.submitted_at,
        submitted_by_email: r.submitted_by_email ?? null,
        approved_by_email: r.approved_by_email ?? null,
        last_error: r.sync_error ?? null,
      }))
    );
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
