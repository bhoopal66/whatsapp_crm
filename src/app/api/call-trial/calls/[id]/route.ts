// ============================================================
// /api/call-trial/calls/{callId} — one call of the trial (migration 448).
// Owners and admins only.
//
// POST  → TrialWords: the text by speaker and the analysis. They are the
//       recording in other words, so they are opened as a transcript is
//       (the transcript route's steps, in order): the call is read on the
//       caller's client (one they cannot see is 404), then, only when
//       there are words, the read is written to call_access_log (action
//       'transcript'), whose guard refuses a recording that is not
//       playable (409), and only then are the words read. POST, not GET:
//       it writes the log.
// PATCH { verdict: 'good' | 'partly' | 'poor' | null } → what the admin
//       says of the text after listening.
// ============================================================

import { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/ai/admin-client';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  hasTrialWords,
  readTrialWords,
  saveVerdict,
} from '@/lib/call-trial/server';
import { VERDICTS } from '@/lib/call-trial/types';
import {
  UUID,
  fail,
  jsonObject,
  logRecordingAccess,
  visibleCall,
} from '@/lib/pbx/calls';

type Context = { params: Promise<{ id: string }> };

export async function POST(_request: Request, context: Context) {
  try {
    const ctx = await requireRole('admin');
    const { id } = await context.params;
    if (!UUID.test(id)) return fail('Call not found', 404);
    const call = await visibleCall(ctx.supabase, id);
    if (!call || call.account_id !== ctx.accountId)
      return fail('Call not found', 404);
    const db = supabaseAdmin();
    if (!(await hasTrialWords(db, ctx.accountId, id)))
      return fail('This call has no text yet', 404, { code: 'none' });
    const refused = await logRecordingAccess(
      db,
      call,
      ctx.userId,
      'transcript'
    );
    if (refused) return refused;
    // Read after the log: an erasure since takes the words.
    const words = await readTrialWords(db, ctx.accountId, id);
    if (!words) return fail('This call has no text yet', 404, { code: 'none' });
    return NextResponse.json(words, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PATCH(request: Request, context: Context) {
  try {
    const { accountId, userId } = await requireRole('admin');
    const { id } = await context.params;
    if (!UUID.test(id)) return fail('Call not found', 404);
    const raw = (await jsonObject(request))?.verdict;
    const verdict = raw === null ? null : VERDICTS.find((v) => v === raw);
    if (verdict === undefined)
      return fail(`verdict must be ${VERDICTS.join(', ')} or null`);
    const saved = await saveVerdict(
      supabaseAdmin(),
      accountId,
      id,
      userId,
      verdict
    );
    return saved ? NextResponse.json({ verdict }) : fail('Call not found', 404);
  } catch (err) {
    return toErrorResponse(err);
  }
}
