// ============================================================
// POST /api/pbx/calls/{callId}/transcript — a call's transcript
// (migration 357, docs/call-transcripts.md).
//   → { status: 'done', text, language }
//   → { status: 'working' | 'failed' | 'none' }   nothing to read yet
//
// A transcript is the recording in words, so it is opened exactly as a
// recording is played (the recording route's steps, in order):
//  1. the call is read on the caller's client: one they cannot see is
//     404 and nothing below runs;
//  2. an agent and up, or a call reviewer (198), else 403;
//  3. only when there is text to show, the read is written to
//     call_access_log (action 'transcript') on the service role first.
//     The log's guard refuses a recording that is not playable (held,
//     erased, past retention): that is the recording route's 409, and
//     no text is sent;
//  4. then the text is read and answered, never cached.
// POST, not GET: it writes the access log.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { pbxServiceDb } from '@/lib/pbx/admin';
import { seesAllCalls } from '@/lib/pbx/call-reviewers';
import { UUID, fail, logRecordingAccess, visibleCall } from '@/lib/pbx/calls';
import {
  readTranscriptState,
  readTranscriptText,
  transcriptHasBody,
} from '@/lib/pbx/transcript-state';

const NO_STORE = { 'Cache-Control': 'no-store' };

export async function POST(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireRole('viewer');
    const { id } = await context.params;
    if (!UUID.test(id)) return fail('Call not found', 404);

    const call = await visibleCall(ctx.supabase, id);
    if (!call) return fail('Call not found', 404);
    if (!hasMinRole(ctx.role, 'agent') && !(await seesAllCalls(ctx)))
      return fail('Only an agent or above can read a transcript', 403);

    const service = pbxServiceDb();
    // Before the log row only the state is read, never the text.
    const state = await readTranscriptState(service, call.account_id, call.id);
    // A recording playback refuses (held, a bank's number) gets a rotating
    // 'unplayable' row so the worker's queue moves on (transcribe.ts); to
    // the person it is still a call with no transcript, not a failure.
    if (!state || (state.status === 'failed' && state.error === 'unplayable'))
      return NextResponse.json({ status: 'none' }, { headers: NO_STORE });
    if (
      state.status !== 'done' ||
      !(await transcriptHasBody(service, call.account_id, call.id))
    )
      return NextResponse.json({ status: state.status }, { headers: NO_STORE });

    const refused = await logRecordingAccess(
      service,
      call,
      ctx.userId,
      'transcript'
    );
    if (refused) return refused;
    // Read again after the log: an erasure since takes the text.
    const now = await readTranscriptText(service, call.account_id, call.id);
    if (!now)
      return NextResponse.json({ status: 'none' }, { headers: NO_STORE });
    return NextResponse.json(
      { status: 'done', text: now.body, language: now.language },
      { headers: NO_STORE }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
