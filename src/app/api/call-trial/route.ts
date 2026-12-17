// ============================================================
// /api/call-trial — the call analysis trial (migration 448,
// docs/call-trial.md): Together AI's speech model on the recordings of two
// people. Owners and admins only, in every method. No words here: a call's
// text is opened by /api/call-trial/calls/{id}, after the access-log row.
//
// GET   → TrialOverview: whether a key is saved, who has recorded calls,
//         the month's volume, and every call in the trial (figures only);
//         503 { code: 'not_migrated' } before migration 448.
// POST  { action: 'preview' | 'start', users: [id, id], each }
//         preview → TrialPreview, what a start would take; nothing changes
//         start   → { added, rows }: the calls are in line; nothing is sent
//                   until /api/call-trial/step is asked for
//       { action: 'retry' } → { changed, rows }: the failed ones once more
//       { action: 'clear' } → { changed, rows }: the waiting ones taken out
// ============================================================

import { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/ai/admin-client';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { loadTrialRows } from '@/lib/call-trial/rows';
import {
  clearWaiting,
  loadTrialOverview,
  previewTrial,
  queueTrial,
  retryFailed,
} from '@/lib/call-trial/server';
import { EACH_OPTIONS, TRIAL_MAX_CALLS } from '@/lib/call-trial/types';
import { UUID, fail, jsonObject } from '@/lib/pbx/calls';
import { isMissingObject } from '@/lib/team-activity/db-errors';

const NO_STORE = { headers: { 'Cache-Control': 'no-store' } };

export async function GET() {
  try {
    const { accountId } = await requireRole('admin');
    return NextResponse.json(
      await loadTrialOverview(supabaseAdmin(), accountId),
      NO_STORE
    );
  } catch (err) {
    if (isMissingObject(err as { code?: string } | null))
      return fail('The trial needs database migration 448', 503, {
        code: 'not_migrated',
      });
    return toErrorResponse(err);
  }
}

/** One or two different people, or null. */
function readUsers(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const ids = [...new Set(raw)];
  return ids.length >= 1 &&
    ids.length <= 2 &&
    ids.every((x): x is string => typeof x === 'string' && UUID.test(x))
    ? ids
    : null;
}

export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin');
    const body = await jsonObject(request);
    const db = supabaseAdmin();
    switch (body?.action) {
      case 'retry':
      case 'clear': {
        const changed =
          body.action === 'retry'
            ? await retryFailed(db, accountId)
            : await clearWaiting(db, accountId);
        return NextResponse.json(
          { changed, rows: await loadTrialRows(db, accountId) },
          NO_STORE
        );
      }
      case 'preview':
      case 'start': {
        const users = readUsers(body.users);
        if (!users) return fail('users must be one or two member ids');
        const each = EACH_OPTIONS.find((n) => n === body.each);
        if (!each)
          return fail(`each must be one of ${EACH_OPTIONS.join(', ')}`);
        if (body.action === 'preview')
          return NextResponse.json(
            await previewTrial(db, accountId, users, each),
            NO_STORE
          );
        const added = await queueTrial(db, accountId, userId, users, each);
        if (added === 'full')
          return fail(`The trial holds at most ${TRIAL_MAX_CALLS} calls`, 409, {
            code: 'full',
          });
        return NextResponse.json(
          { added, rows: await loadTrialRows(db, accountId) },
          NO_STORE
        );
      }
      default:
        return fail("action must be 'preview', 'start', 'retry' or 'clear'");
    }
  } catch (err) {
    return toErrorResponse(err);
  }
}
