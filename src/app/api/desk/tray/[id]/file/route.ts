// POST /api/desk/tray/[id]/file — `{ caseId, confirmCompany? }` files a
// tray document to an open desk case of the caller's banks (migration
// 230). The sender's own document is registered at once; another
// person's (a PRO's) is copied through the desk intake in the caller's
// name and the tray item points at that upload. A case of a company the
// sender does not act for needs its legal name typed (CONFIRM_COMPANY).
// -> `{ outcome: 'filed', caseNumber, item? }`.
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import {
  deskErrorResponse,
  optionalText,
  readJson,
  requireUuid,
} from '@/lib/desk/http';
import { copyIntoIntake } from '@/lib/desk/route-inbound';
import { DeskRefusedError, DeskStore } from '@/lib/desk/store';
import { recordTrayJudgeDecision } from '@/lib/judge/decision';
import { supabaseAdmin } from '@/lib/submission-groups/server';

type Params = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Params) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const trayId = requireUuid((await params).id, 'id');
    const body = await readJson(request);
    const caseId = requireUuid(body.caseId, 'caseId');
    const confirm = optionalText(body.confirmCompany, 200, 'confirmCompany');
    const admin = supabaseAdmin();
    const store = new DeskStore(admin);
    const r = await store.trayFile(
      ctx.userId,
      ctx.accountId,
      trayId,
      caseId,
      confirm
    );
    if (r.outcome === 'filed') {
      // Jev's precision learns what the person chose (250); never throws.
      await recordTrayJudgeDecision(admin, ctx.userId, ctx.accountId, trayId);
      return NextResponse.json({ outcome: 'filed', caseNumber: r.caseNumber });
    }
    if (!r.mediaUrl || !r.caseNumber)
      throw new DeskRefusedError('FILE_INVALID');
    // The tray item's id is the upload's: filing it twice replays.
    const item = await copyIntoIntake(admin, store, {
      actor: ctx.userId,
      accountId: ctx.accountId,
      itemId: trayId,
      idemKey: `tray:${trayId}`,
      tags: {
        kind: 'pending_doc',
        bankCode: null,
        caseRef: r.caseNumber,
        companyName: null,
        tradeLicence: null,
        product: null,
        contactId: null,
        docKey: null,
        note: null,
      },
      media: {
        mediaUrl: r.mediaUrl,
        mime: r.mime,
        originalName: r.originalName,
      },
    });
    await store.trayResolve(
      ctx.userId,
      ctx.accountId,
      trayId,
      caseId,
      item.itemId
    );
    await recordTrayJudgeDecision(admin, ctx.userId, ctx.accountId, trayId);
    return NextResponse.json({
      outcome: 'filed',
      caseNumber: r.caseNumber,
      item,
    });
  } catch (err) {
    return deskErrorResponse(err, 'tray file');
  }
}
