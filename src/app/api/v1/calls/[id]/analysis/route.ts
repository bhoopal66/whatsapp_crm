// ============================================================
// POST /api/v1/calls/{id}/analysis — a call's saved analysis (migration
// 402, scope calls:transcripts).
//   → { status: 'done', analysis }   (see lib/api/v1/call-analysis.ts)
//   → { status: 'none' }             not analysed yet (run it in the app)
//
// An analysis is the transcript in other words, so it is opened as the
// transcript is (../transcript/route.ts, and the app's analysis route):
//  1. the call is this workspace's customer call, not erased: else 404;
//  2. the key's creator still sees every call (an active owner, admin
//     or call reviewer): else 403;
//  3. only when there is an analysis, the read is written first to
//     call_access_log (action 'transcript', user_id = the creator,
//     api_key_id = this key). The guard refuses a recording that is not
//     playable: 409, nothing sent;
//  4. the row is read again (an erasure since takes it), answered,
//     never cached.
// Coaching (our team member's score and advice) is included only for a
// key that also holds calls:coaching, and never when the key's creator
// is the agent on the call. The API reads analyses; it never runs one.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { creatorSeesAllCalls, readApiCall } from '@/lib/api/v1/call-read';
import { apiCallAnalysis, keyMaySeeCoaching } from '@/lib/api/v1/call-analysis';
import { hasCallAnalysis, readCallAnalysis } from '@/lib/call-analysis/store';
import { isUuid } from '@/lib/chat/mentions';

type Params = { params: Promise<{ id: string }> };

const noStore = (res: Response) => {
  res.headers.set('Cache-Control', 'no-store');
  return res;
};

export async function POST(request: Request, { params }: Params) {
  try {
    const ctx = await requireApiKey(request, 'calls:transcripts');
    const { id } = await params;
    if (!isUuid(id)) return fail('not_found', 'Call not found', 404);
    const db = ctx.supabase;

    const call = await readApiCall(db, ctx.accountId, id);
    if (!call) return fail('not_found', 'Call not found', 404);
    if (!(await creatorSeesAllCalls(db, ctx.accountId, ctx.createdBy)))
      return fail(
        'forbidden',
        'This key reads call analyses on behalf of the member who created it, who must still be an active owner, admin or call reviewer of this workspace',
        403
      );

    const ref = { id, account_id: ctx.accountId };
    // Nothing saved logs no read. Asked without loading the analysis:
    // its content is read only after the log row.
    if (!(await hasCallAnalysis(db, ref)))
      return noStore(ok({ status: 'none' }));

    const { error } = await db.from('call_access_log').insert({
      call_id: id,
      account_id: ctx.accountId,
      user_id: ctx.createdBy,
      action: 'transcript',
      api_key_id: ctx.keyId,
    });
    if (error) {
      if (error.code === '55000')
        return fail(
          'conflict',
          'The recording of this call cannot be opened (held, erased or past retention), so neither can its analysis',
          409
        );
      if (error.code === '42501')
        return fail(
          'forbidden',
          "The key's creator may no longer open this call's recording",
          403
        );
      throw error;
    }

    const row = await readCallAnalysis(db, ref);
    const analysis =
      row &&
      apiCallAnalysis(
        row,
        keyMaySeeCoaching({
          scopes: ctx.scopes,
          createdBy: ctx.createdBy,
          callAgent: (call.user_id as string | null) ?? null,
        })
      );
    if (!analysis) return noStore(ok({ status: 'none' }));
    return noStore(ok({ status: 'done', analysis }));
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
