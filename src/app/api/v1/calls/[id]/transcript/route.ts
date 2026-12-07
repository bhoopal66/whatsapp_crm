// ============================================================
// POST /api/v1/calls/{id}/transcript — a call's transcript (scope
// calls:transcripts).
//   → { status: 'done', text, language }
//   → { status: 'working' | 'failed' | 'none' }   nothing to read yet
//
// The text is the recording in words, so it is opened as the app opens
// it (app/api/pbx/calls/[id]/transcript, migration 357), in order:
//  1. the call is this workspace's customer call, not erased: else 404;
//  2. the key's creator (api_keys.created_by) still sees every call:
//     an active owner or admin, or a call reviewer. A key reads on that
//     person's standing, so a creator who left or was demoted ends it:
//     else 403;
//  3. only when there is text to show, the read is written first to
//     call_access_log (action 'transcript', user_id = the creator,
//     api_key_id = this key, 398). The log's guard refuses a recording
//     that is not playable (held, erased, past retention, a bank's
//     number): 409, and no text is sent;
//  4. the text is read again (an erasure since takes it) and answered,
//     never cached.
// POST, not GET: it writes the access log. Call content leaves the app
// here, to whatever the key's holder runs; the access log is the record.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { creatorSeesAllCalls, readApiCall } from '@/lib/api/v1/call-read';
import { isUuid } from '@/lib/chat/mentions';
import {
  readTranscriptState,
  readTranscriptText,
  transcriptHasBody,
} from '@/lib/pbx/transcript-state';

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
        'This key reads transcripts on behalf of the member who created it, who must still be an active owner, admin or call reviewer of this workspace',
        403
      );

    // Before the log row only the state is read, never the text.
    const state = await readTranscriptState(db, ctx.accountId, id);
    if (!state || (state.status === 'failed' && state.error === 'unplayable'))
      return noStore(ok({ status: 'none' }));
    if (state.status !== 'done') return noStore(ok({ status: state.status }));
    if (!(await transcriptHasBody(db, ctx.accountId, id)))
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
          'The recording of this call cannot be opened (held, erased or past retention), so neither can its transcript',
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
    const now = await readTranscriptText(db, ctx.accountId, id);
    if (!now) return noStore(ok({ status: 'none' }));
    return noStore(
      ok({ status: 'done', text: now.body, language: now.language })
    );
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
