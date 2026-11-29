// ============================================================
// /api/pbx/transcripts — the workspace's call-transcripts switch
// (migration 335, docs/call-transcripts.md).
//   GET → { enabled, configured }   admin and up
//   PUT { enabled } → { enabled }   admin and up
//
// `configured`: the operator has set up the speech-to-text service
// (CALL_TRANSCRIBE_URL); without it the switch does nothing yet, and
// Settings says so. The switch is written only through
// pbx_set_transcripts_enabled, on the caller's own client.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { fail } from '@/lib/pbx/calls';
import { readTranscribeConfig } from '@/lib/pbx/transcribe';

export async function GET() {
  try {
    const ctx = await requireRole('admin');
    const { data, error } = await ctx.supabase
      .from('pbx_settings')
      .select('transcripts_enabled')
      .eq('account_id', ctx.accountId)
      .maybeSingle();
    return NextResponse.json(
      {
        // Before 335 the column is missing: off.
        enabled:
          !error &&
          (data as { transcripts_enabled?: boolean } | null)
            ?.transcripts_enabled === true,
        available: !error,
        configured: readTranscribeConfig(process.env) !== null,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const body = (await request.json().catch(() => null)) as {
      enabled?: unknown;
    } | null;
    if (typeof body?.enabled !== 'boolean')
      return fail('enabled must be true or false');
    const { data, error } = await ctx.supabase.rpc(
      'pbx_set_transcripts_enabled',
      { p_enabled: body.enabled }
    );
    if (error) {
      if (error.code === '42501') return fail(error.message, 403);
      throw new Error(`pbx_set_transcripts_enabled failed: ${error.message}`);
    }
    return NextResponse.json({ enabled: data === true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
