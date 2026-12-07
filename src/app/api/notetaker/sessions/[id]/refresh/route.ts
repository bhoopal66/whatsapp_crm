/**
 * POST /api/notetaker/sessions/[id]/refresh: reads the transcript and
 * status now (the background job does it every 2 minutes), and writes the
 * notes once the meeting is over, or again after a failed try.
 */
import { NextResponse } from 'next/server';

import { assertSalesAccess, requireRole } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/ai/admin-client';
import { notetakerError } from '@/lib/notetaker/http';
import { refreshSession } from '@/lib/notetaker/sessions';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';

import { loadVisibleSession } from '../load';

type Params = { params: Promise<{ id: string }> };

export const maxDuration = 60;

export async function POST(_request: Request, { params }: Params) {
  try {
    const ctx = assertSalesAccess(await requireRole('agent'));
    const limit = checkRateLimit(
      `notetaker-refresh:${ctx.userId}`,
      RATE_LIMITS.notetakerRefresh
    );
    if (!limit.success) return rateLimitResponse(limit);
    const row = await loadVisibleSession(ctx, (await params).id);
    if (!row) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    const next = await refreshSession({ admin: supabaseAdmin() }, row);
    return NextResponse.json({ session: next });
  } catch (err) {
    return notetakerError(err);
  }
}
