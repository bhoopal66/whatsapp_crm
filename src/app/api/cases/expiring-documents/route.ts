// GET /api/cases/expiring-documents — the home page's "Documents expiring
// soon" card (migration 440): the customer documents on open cases the
// caller may read (case_can_read: an agent their own cases, a team leader
// their team's, owners and admins all) that have expired or expire within
// EXPIRY_WINDOW_DAYS, expired first. `{ rows, truncated, unavailable }`;
// `unavailable` while 440 is not applied, so the card hides itself.
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import { contactNames } from '@/lib/cases/contact-names';
import { caseErrorResponse } from '@/lib/cases/http';
import { CaseStoreError } from '@/lib/cases/store';
import {
  addDays,
  EXPIRING_LIMIT,
  EXPIRY_WINDOW_DAYS,
  isoDay,
  parseExpiringRows,
} from '@/lib/dashboard/home/expiring';
import { supabaseAdmin } from '@/lib/submission-groups/server';

/** The function is not there yet: 440 not applied. */
const MISSING = new Set(['42883', 'PGRST202']);

export async function GET() {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const db = supabaseAdmin();
    const { data, error } = await db.rpc('case_documents_expiring', {
      p_actor: ctx.userId,
      p_account: ctx.accountId,
      p_until: addDays(isoDay(new Date()), EXPIRY_WINDOW_DAYS),
      // One more than shown, to know there are others.
      p_limit: EXPIRING_LIMIT + 1,
    });
    if (error) {
      if (MISSING.has(error.code ?? ''))
        return NextResponse.json({
          rows: [],
          truncated: false,
          unavailable: true,
        });
      throw new CaseStoreError('case_documents_expiring', error.code ?? null);
    }
    const all = parseExpiringRows(data);
    const rows = all.slice(0, EXPIRING_LIMIT);
    // The function already kept only cases the caller may read.
    const names = await contactNames(
      db,
      ctx.accountId,
      rows.map((r) => r.contactId)
    );
    return NextResponse.json({
      rows: rows.map((r) => ({
        ...r,
        customer: r.contactId ? (names.get(r.contactId) ?? null) : null,
      })),
      truncated: all.length > EXPIRING_LIMIT,
      unavailable: false,
    });
  } catch (err) {
    return caseErrorResponse(err, 'expiring documents');
  }
}
