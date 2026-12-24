// ============================================================
// POST /api/assist/staff/run — save ONE note the staff assistant
// prepared, once the person pressed Save on it.
//
// Body: { pendingId, tool: 'add_contact_note', args: { contactId, note } },
// the note exactly as its card showed it. The panel first confirms
// through POST /api/assist/pending/[id]; here the note's customer and
// fingerprint go back through 019a's guarded router with the pending id,
// which consumes it only if confirmed, the caller's own, unexpired,
// unused and the same note. Anything else is refused and writes nothing.
// The insert runs on the caller's own client, so the database decides
// whether they may write on this customer.
// ============================================================

import { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/ai/admin-client';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { staffAssistRefusal } from '@/lib/staff-assist/access';
import { ADD_NOTE_TOOL } from '@/lib/staff-assist/note-card';
import { parseNoteRequest } from '@/lib/staff-assist/note-request';
import {
  createStaffAssistRouter,
  staffAssistContext,
} from '@/lib/staff-assist/router';
import { staffAssistHandlers } from '@/lib/staff-assist/tools';
import { heldNoteArgs } from '@/lib/staff-assist/tools/add-contact-note';

/** What the tool itself says; any other failure is answered as `failed`. */
const TOLD: Readonly<Record<string, number>> = {
  not_found: 404,
  refused: 409,
  /** The database's answer was lost: the note may have been saved. */
  unsure: 503,
};

const fail = (code: string, status: number, error = code) =>
  NextResponse.json({ error, code }, { status });

export async function POST(request: Request) {
  try {
    const account = await getCurrentAccount();
    const refusal = await staffAssistRefusal(account);
    if (refusal) return fail(refusal.code, 403, refusal.error);
    const { supabase, accountId, userId } = account;

    const body = parseNoteRequest(await request.json().catch(() => null));
    if (!body) return fail('bad_request', 400, 'Invalid request.');

    const admin = supabaseAdmin();
    const { router } = createStaffAssistRouter(
      admin,
      staffAssistHandlers(
        { userId, accountId, rls: supabase, admin },
        body.note.note
      )
    );
    const res = await router.execute(
      staffAssistContext({ userId, accountId }),
      {
        tool: ADD_NOTE_TOOL,
        args: heldNoteArgs(body.note),
        pendingId: body.pendingId,
      }
    );
    switch (res.status) {
      case 'ok':
        return NextResponse.json({ ok: true, result: res.result });
      case 'denied':
        // Another person's held note answers like a missing one.
        return fail(
          res.reason === 'WRONG_USER' ? 'NOT_FOUND' : res.reason,
          res.reason === 'RATE_LIMITED' ? 429 : 409
        );
      case 'needs_confirmation':
        return fail('NOT_CONFIRMED', 409);
      case 'error':
        return Object.hasOwn(TOLD, res.message)
          ? fail(res.message, TOLD[res.message])
          : fail('failed', 500);
    }
  } catch (err) {
    return toErrorResponse(err);
  }
}
