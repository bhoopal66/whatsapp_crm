// GET /api/desk/tray[?state=open|filed|dismissed][&limit=1..1000][&q=name or number] — WhatsApp documents
// the desk router could not place (migration 230): `{ items, total,
// hasMore }`, open ones oldest first, resolved ones newest first. Team leaders and up see every item; a bank's holders the items
// with a candidate case at their bank; anyone else none. `q` (348) narrows
// that list to the customer's name or phone digits, never widens it.
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import { DeskBadRequest, deskErrorResponse } from '@/lib/desk/http';
import { DeskStore } from '@/lib/desk/store';
import {
  normaliseTraySearch,
  TRAY_PAGE,
  TRAY_PAGE_MAX,
  type TrayState,
} from '@/lib/desk/tray';
import { withMediaGrant } from '@/lib/media/media-grant';
import { supabaseAdmin } from '@/lib/submission-groups/server';

const STATES: readonly TrayState[] = ['open', 'filed', 'dismissed'];

export async function GET(request: Request) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const params = new URL(request.url).searchParams;
    const state = params.get('state') ?? 'open';
    const limit = Number(params.get('limit') ?? TRAY_PAGE);
    if (!Number.isInteger(limit) || limit < 1 || limit > TRAY_PAGE_MAX)
      throw new DeskBadRequest('limit is not valid');
    if (!STATES.includes(state as TrayState))
      throw new DeskBadRequest('state is not valid');
    const page = await new DeskStore(supabaseAdmin()).tray(
      ctx.userId,
      ctx.accountId,
      state as TrayState,
      limit,
      normaliseTraySearch(params.get('q'))
    );
    // A pass for the caller on each file (migration 380): the desk's SQL
    // admitted them to the item, and the chat it came from may not be one
    // they can see, which is what /api/media would otherwise ask.
    return NextResponse.json({
      ...page,
      items: page.items.map((item) => ({
        ...item,
        mediaUrl: item.mediaUrl && withMediaGrant(item.mediaUrl, ctx.userId),
      })),
    });
  } catch (err) {
    return deskErrorResponse(err, 'tray');
  }
}
