// ============================================================
// /api/cases/[id]/ready — the case's "Ready check" (181's case_file_ready).
//
//   GET  case readers -> 200 `{ files, ready, spec, signOff, canSignOff }`:
//        the same files / ready / spec as /files, plus the newest
//        coordinator sign-off (a case note, null when none) and whether
//        THIS caller may sign off.
//   POST case writers who may sign off (owner, admin, team lead, the
//        named coordinator) -> 201 `{ noteId, signOff }`. Records the
//        case note "Ready for submission - signed off by <name>" through
//        the notes writer. Refused 409 FILE_NOT_READY while 181 says the
//        case is not file ready, 409 CASE_CLOSED on a closed case, 403
//        NOT_ALLOWED for anyone else. Nothing is sent, no stage moves.
//
// TENANCY: loadCaseForCaller before any service-role call. The name comes
// from the caller's own profile, never from the request.
// ============================================================

import { after, NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import { brainSink } from '@/lib/brain/sink';
import { caseFilesErrorResponse, refused } from '@/lib/case-files/http';
import { CaseFilesStore } from '@/lib/case-files/store';
import { loadCaseForCaller } from '@/lib/cases/http';
import {
  canSignOffCase,
  latestSignOff,
  signOffBody,
  signOffName,
} from '@/lib/cases/ready-check';
import { caseNotesStore, caseStore } from '@/lib/cases/server';
import { supabaseAdmin } from '@/lib/submission-groups/server';

type Params = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Params) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const { id } = await params;
    const { case: c, role } = await loadCaseForCaller(
      ctx,
      id,
      caseStore(ctx.accountId)
    );
    const store = new CaseFilesStore(supabaseAdmin());
    const [files, ready, spec, notes] = await Promise.all([
      store.listFiles(c.id),
      store.fileReady(c.id),
      store.specRows(c.id),
      caseNotesStore().list(c.id),
    ]);
    return NextResponse.json({
      files,
      ready,
      spec,
      signOff: latestSignOff(notes),
      canSignOff: canSignOffCase(role) && c.closedAt === null,
    });
  } catch (err) {
    return caseFilesErrorResponse(err, 'ready get');
  }
}

export async function POST(_request: Request, { params }: Params) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const { id } = await params;
    const { case: c, role } = await loadCaseForCaller(
      ctx,
      id,
      caseStore(ctx.accountId),
      { write: true }
    );
    if (!canSignOffCase(role)) throw refused('NOT_ALLOWED');
    if (c.closedAt !== null) throw refused('CASE_CLOSED');
    const ready = await new CaseFilesStore(supabaseAdmin()).fileReady(c.id);
    if (!ready) throw refused('FILE_NOT_READY');

    const { data: profile } = await ctx.supabase
      .from('profiles')
      .select('full_name')
      .eq('user_id', ctx.userId)
      .eq('account_id', ctx.accountId)
      .maybeSingle();
    const name = signOffName(
      (profile as { full_name?: string | null } | null)?.full_name
    );
    const body = signOffBody(name);
    const added = await caseNotesStore().add(c.id, ctx.userId, body);
    after(() =>
      brainSink().record({
        kind: 'note',
        ref: {
          accountId: ctx.accountId,
          caseId: c.id,
          contactId: c.contactId ?? null,
          bankCode: c.bankCode ?? null,
          createdBy: ctx.userId,
        },
        noteId: added.noteId,
        body,
      })
    );
    return NextResponse.json(
      {
        noteId: added.noteId,
        signOff: {
          noteId: added.noteId,
          name,
          at: new Date().toISOString(),
        },
      },
      { status: 201 }
    );
  } catch (err) {
    return caseFilesErrorResponse(err, 'ready sign-off');
  }
}
