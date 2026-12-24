// ============================================================
// POST /api/assist/staff/revise — Edit before Save on a note the staff
// assistant prepared (its text only; the customer stays).
//
// Body: { pendingId, nonce, tool: 'add_contact_note', args: { contactId,
// note } } with the changed text. The old proposal is denied and the
// changed one held as a NEW pending action (`lib/chat-assist/revise.ts`);
// answers { pendingId, nonce } for the panel to confirm as usual. Nothing
// is written here.
// ============================================================

import { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/ai/admin-client';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { editRunId, reviseHeld } from '@/lib/chat-assist/revise';
import { staffAssistRefusal } from '@/lib/staff-assist/access';
import { ADD_NOTE_TOOL } from '@/lib/staff-assist/note-card';
import { parseNoteRequest } from '@/lib/staff-assist/note-request';
import {
  createStaffAssistRouter,
  staffAssistContext,
} from '@/lib/staff-assist/router';
import { staffAssistHandlers } from '@/lib/staff-assist/tools';
import { heldNoteArgs } from '@/lib/staff-assist/tools/add-contact-note';

/** assist_pending_request hands out 20 lowercase hex characters. */
const NONCE = /^[0-9a-f]{20}$/;

const fail = (code: string, status: number, error = code) =>
  NextResponse.json({ error, code }, { status });

export async function POST(request: Request) {
  try {
    const account = await getCurrentAccount();
    const refusal = await staffAssistRefusal(account);
    if (refusal) return fail(refusal.code, 403, refusal.error);
    const { supabase, accountId, userId } = account;

    const body = parseNoteRequest(await request.json().catch(() => null));
    if (!body || typeof body.nonce !== 'string' || !NONCE.test(body.nonce))
      return fail('bad_request', 400, 'Invalid request.');

    const admin = supabaseAdmin();
    const out = await reviseHeld(
      admin,
      createStaffAssistRouter(
        admin,
        staffAssistHandlers({ userId, accountId, rls: supabase, admin })
      ),
      staffAssistContext({
        userId,
        accountId,
        runId: editRunId('staff-assist'),
      }),
      {
        pendingId: body.pendingId,
        nonce: body.nonce,
        tool: ADD_NOTE_TOOL,
        args: heldNoteArgs(body.note),
      }
    );
    return out.ok
      ? NextResponse.json({ pendingId: out.pendingId, nonce: out.nonce })
      : fail(out.code, out.status);
  } catch (err) {
    return toErrorResponse(err);
  }
}
