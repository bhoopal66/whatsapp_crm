// /api/desk/cases/[id]/rescans — Jev's "this file looks like a re-scan
// of an earlier version" hints on a case's files (J9, migration 386).
//
//   GET  readers of the case -> `{ rescans: FileRescan[] }`: the shown
//        answers while the case's bank has Jev on, each with the band the
//        current thresholds give it and the decision recorded so far.
//        Advice only. NOT_ALLOWED for a case the caller may not read.
//   POST `{ fileId, comparedFileId, decision: 'yes' | 'no' }` -> `{ decided }`:
//        a person's answer, what Jev's precision is measured on. Who may
//        change the case (the database decides: NOT_ALLOWED, also for a
//        file of another case); FILE_NOT_FOUND when no hint is shown there.
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import {
  DeskBadRequest,
  deskErrorResponse,
  readJson,
  requireUuid,
} from '@/lib/desk/http';
import { isRescanDecision } from '@/lib/desk/rescans';
import { DeskStore } from '@/lib/desk/store';
import { supabaseAdmin } from '@/lib/submission-groups/server';

type Params = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Params) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const caseId = requireUuid((await params).id, 'id');
    const rescans = await new DeskStore(supabaseAdmin()).fileRescans(
      ctx.userId,
      ctx.accountId,
      caseId
    );
    return NextResponse.json({ rescans });
  } catch (err) {
    return deskErrorResponse(err, 're-scan hints');
  }
}

export async function POST(request: Request, { params }: Params) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const caseId = requireUuid((await params).id, 'id');
    const body = await readJson(request);
    const fileId = requireUuid(body.fileId, 'fileId');
    const comparedFileId = requireUuid(body.comparedFileId, 'comparedFileId');
    if (!isRescanDecision(body.decision))
      throw new DeskBadRequest('decision must be yes or no');
    const decided = await new DeskStore(supabaseAdmin()).decideFileRescan(
      ctx.userId,
      ctx.accountId,
      caseId,
      fileId,
      comparedFileId,
      body.decision
    );
    return NextResponse.json({ decided });
  } catch (err) {
    return deskErrorResponse(err, 're-scan answer');
  }
}
