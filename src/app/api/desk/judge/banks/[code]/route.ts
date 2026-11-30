// PUT /api/desk/judge/banks/[code] — `{ mode }`: off, shadow (Jev answers
// and the answers are stored; nobody sees them) or on (a band shows where
// a threshold is set). Owners and admins (migration 367).
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import { DeskBadRequest, deskErrorResponse, readJson } from '@/lib/desk/http';
import { JUDGE_MODES, type JudgeMode } from '@/lib/desk/judge';
import { DeskStore } from '@/lib/desk/store';
import { supabaseAdmin } from '@/lib/submission-groups/server';

type Params = { params: Promise<{ code: string }> };

export async function PUT(request: Request, { params }: Params) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const { code } = await params;
    const body = await readJson(request);
    if (!(JUDGE_MODES as readonly unknown[]).includes(body.mode))
      throw new DeskBadRequest('mode must be off, shadow or on');
    const settings = await new DeskStore(supabaseAdmin()).setJudgeBank(
      ctx.userId,
      ctx.accountId,
      decodeURIComponent(code),
      body.mode as JudgeMode
    );
    return NextResponse.json({ settings });
  } catch (err) {
    return deskErrorResponse(err, 'judge bank mode');
  }
}
