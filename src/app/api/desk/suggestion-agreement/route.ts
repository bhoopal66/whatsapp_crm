// GET /api/desk/suggestion-agreement — how often the tray's suggested
// case matched what the sorter did, the last 7 days (migration 341):
// `{ agreement }` with counts (shown, sameCase, differentCase, newCase,
// rejected). Owners and admins only (SQL refuses NOT_ALLOWED).
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import { deskErrorResponse } from '@/lib/desk/http';
import { readSuggestionAgreement } from '@/lib/desk/suggestion-agreement';
import { supabaseAdmin } from '@/lib/submission-groups/server';

export async function GET() {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const agreement = await readSuggestionAgreement(
      supabaseAdmin(),
      ctx.userId,
      ctx.accountId
    );
    return NextResponse.json({ agreement });
  } catch (err) {
    return deskErrorResponse(err, 'suggestion agreement');
  }
}
