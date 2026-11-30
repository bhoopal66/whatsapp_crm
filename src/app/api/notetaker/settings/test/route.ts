/**
 * POST /api/notetaker/settings/test (admin+): asks the saved Vexa server
 * whether it answers the saved key. `{ ok: true }`, or an error with its
 * code (vexa_unauthorized, vexa_unreachable, …).
 */
import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/ai/admin-client';
import { notetakerError } from '@/lib/notetaker/http';
import { NotetakerError } from '@/lib/notetaker/sessions';
import { loadNotetakerSettings } from '@/lib/notetaker/settings';
import { checkVexa } from '@/lib/notetaker/vexa';

export async function POST() {
  try {
    const { accountId } = await requireRole('admin');
    const s = await loadNotetakerSettings(supabaseAdmin(), accountId);
    if (!s.vexaUrl || !s.apiKey) throw new NotetakerError('not_set_up', 409);
    await checkVexa({ baseUrl: s.vexaUrl, apiKey: s.apiKey });
    return NextResponse.json({ ok: true });
  } catch (err) {
    return notetakerError(err);
  }
}
