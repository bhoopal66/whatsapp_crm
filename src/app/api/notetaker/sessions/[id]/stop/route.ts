/** POST /api/notetaker/sessions/[id]/stop: takes the bot out of the meeting. */
import { NextResponse } from 'next/server';

import { assertSalesAccess, requireRole } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/ai/admin-client';
import { notetakerError } from '@/lib/notetaker/http';
import { stopSession } from '@/lib/notetaker/sessions';

import { loadVisibleSession } from '../load';

type Params = { params: Promise<{ id: string }> };

export async function POST(_request: Request, { params }: Params) {
  try {
    const ctx = assertSalesAccess(await requireRole('agent'));
    const row = await loadVisibleSession(ctx, (await params).id);
    if (!row) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    const next = await stopSession({ admin: supabaseAdmin() }, row);
    return NextResponse.json({ session: next });
  } catch (err) {
    return notetakerError(err);
  }
}
