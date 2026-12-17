// GET /api/cases/ages — the home Cases card's age bar over ALL the open
// cases the caller may read, bar the snoozed ones (as on that card and on
// the list each part of the bar opens). The card's own list is one page of 200, most
// overdue first, so beyond 200 it is a biased sample; this pages through
// case_inbox on the server (the same rows, the same visibility rules as
// GET /api/cases) and counts them into CASE_AGE_BOUNDS with the card's own
// rule (countCaseAges). `{ counts, truncated }`: truncated when the page cap
// stopped the read, so every count is then a floor.
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import { caseErrorResponse } from '@/lib/cases/http';
import { CaseInbox } from '@/lib/cases/inbox';
import { CASE_AGE_BOUNDS, countCaseAges } from '@/lib/dashboard/home/case-age';
import { supabaseAdmin } from '@/lib/submission-groups/server';

/** One page; case_inbox's own maximum. */
const PAGE_LIMIT = 200;
/** At most 5,000 cases are read; past that the counts are floors. */
export const MAX_PAGES = 25;

export async function GET() {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const inbox = new CaseInbox(supabaseAdmin());
    // One clock for the whole read: the first page's, which every cursor
    // carries on, and which the days are counted from.
    const now = new Date();
    const counts = CASE_AGE_BOUNDS.map(() => 0);
    let after: string | null = null;
    let truncated = false;
    for (let page = 1; ; page += 1) {
      const res = await inbox.list(
        ctx.userId,
        ctx.accountId,
        {},
        after === null
          ? { now, limit: PAGE_LIMIT }
          : { limit: PAGE_LIMIT, after }
      );
      countCaseAges(res.rows, now).forEach((n, i) => (counts[i] += n));
      if (res.nextCursor === null) break;
      if (page >= MAX_PAGES) {
        truncated = true;
        break;
      }
      after = res.nextCursor;
    }
    return NextResponse.json(
      { counts, truncated },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    return caseErrorResponse(err, 'case ages');
  }
}
