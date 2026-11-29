/** GET /api/notetaker/sessions/[id]: one session with its transcript and notes. */
import { NextResponse } from 'next/server';

import { getCurrentAccount } from '@/lib/auth/account';
import { notetakerError } from '@/lib/notetaker/http';

import { loadVisibleSession } from './load';

type Params = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Params) {
  try {
    const ctx = await getCurrentAccount();
    const row = await loadVisibleSession(ctx, (await params).id);
    if (!row) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    return NextResponse.json({ session: row });
  } catch (err) {
    return notetakerError(err);
  }
}
