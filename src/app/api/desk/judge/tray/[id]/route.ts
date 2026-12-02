// POST /api/desk/judge/tray/[id] — Jev's suggestions for one OPEN tray
// document (a customer's WhatsApp file the router could not place;
// migrations 230 and 250). Only someone who may sort the item asks (the
// SQL refuses anyone else, another workspace and a sorted item with
// TRAY_NOT_FOUND). Answers, as the queue's item route:
//   501 { code: 'NOT_CONFIGURED' }         Jev is not set up on this server
//   404 { code: 'TRAY_NOT_FOUND' }         not yours to sort, or sorted
//   200 { status: 'off' }                  the workspace switch is off
//   200 { status: 'shadow' }               answers stored, nothing shown
//   200 { status: 'unavailable' }          Jev did not answer in time
//   200 { status: 'live', suggestions }    TraySuggestions (lib/judge/run.ts)
// ADVICE ONLY: nothing is filed, linked, dismissed, sent or changed, and
// the Tray tab never pre-selects a suggestion.
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import { requireUuid } from '@/lib/desk/http';
import { judgeErrorResponse, notConfigured } from '@/lib/judge/http';
import { jevPort } from '@/lib/judge/jev';
import { judgeTray } from '@/lib/judge/run';
import { JudgeStore } from '@/lib/judge/store';
import { NO_TEXT, readDocumentText, readStoredText } from '@/lib/judge/text';
import { supabaseAdmin } from '@/lib/submission-groups/server';

type Params = { params: Promise<{ id: string }> };

export async function POST(_request: Request, { params }: Params) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const trayId = requireUuid((await params).id, 'id');
    const port = jevPort();
    if (!port) return notConfigured();
    const admin = supabaseAdmin();
    const out = await judgeTray(
      {
        store: new JudgeStore(admin),
        port,
        trayText: (input) =>
          readDocumentText(
            admin.storage,
            {
              mediaUrl: input.tray.mediaUrl,
              storageBucket: input.tray.storageBucket,
              storagePath: input.tray.storagePath,
            },
            input.tray.mime
          ),
        versionText: (v) =>
          v.storageBucket
            ? readStoredText(admin, v.storageBucket, v.storagePath, v.mime)
            : Promise.resolve(NO_TEXT),
      },
      ctx.userId,
      ctx.accountId,
      trayId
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
    return judgeErrorResponse(err, 'tray suggestions');
  }
}
