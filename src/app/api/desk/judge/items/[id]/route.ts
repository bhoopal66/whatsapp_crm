// POST /api/desk/judge/items/[id] — Jev's suggestions for one upload in
// the sorting queue (migration 247, spec v2 section 7). Only a sorter in
// scope of the item's queue asks (the SQL refuses anyone else with
// ITEM_NOT_FOUND). Answers:
//   501 { code: 'NOT_CONFIGURED' }         Jev is not set up on this server
//   200 { status: 'off' }                  the workspace switch is off
//   200 { status: 'shadow' }               answers stored, nothing shown
//   200 { status: 'unavailable' }          Jev did not answer in time
//   200 { status: 'live', suggestions }    DeskSuggestions (lib/judge/run.ts)
// ADVICE ONLY: nothing is filed, linked, rejected, sent or changed, and
// the screens never pre-select a suggestion.
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import { requireUuid } from '@/lib/desk/http';
import { judgeErrorResponse, notConfigured } from '@/lib/judge/http';
import { jevPort } from '@/lib/judge/jev';
import { judgeItem } from '@/lib/judge/run';
import { JudgeStore } from '@/lib/judge/store';
import { NO_TEXT, readStoredText } from '@/lib/judge/text';
import { supabaseAdmin } from '@/lib/submission-groups/server';

type Params = { params: Promise<{ id: string }> };

const CASE_FILES_BUCKET = 'case-files';

export async function POST(_request: Request, { params }: Params) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const itemId = requireUuid((await params).id, 'id');
    const port = jevPort();
    if (!port) return notConfigured();
    const admin = supabaseAdmin();
    const out = await judgeItem(
      {
        store: new JudgeStore(admin),
        port,
        itemText: (input) =>
          input.item.storagePath
            ? readStoredText(
                admin,
                CASE_FILES_BUCKET,
                input.item.storagePath,
                input.item.mime
              )
            : Promise.resolve(NO_TEXT),
        versionText: (v) =>
          v.storageBucket
            ? readStoredText(admin, v.storageBucket, v.storagePath, v.mime)
            : Promise.resolve(NO_TEXT),
      },
      ctx.userId,
      ctx.accountId,
      itemId
    );
    switch (out.status) {
      case 'not_configured':
        return notConfigured();
      case 'live':
        return NextResponse.json({
          status: 'live',
          suggestions: out.suggestions,
        });
      default:
        // shadow shows nothing: not even how much was stored
        return NextResponse.json({ status: out.status });
    }
  } catch (err) {
    return judgeErrorResponse(err, 'item suggestions');
  }
}
