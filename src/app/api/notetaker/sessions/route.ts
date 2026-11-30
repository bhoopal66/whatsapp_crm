/**
 * /api/notetaker/sessions
 *
 * GET  (any member): the sessions the caller may read (RLS: their own;
 *      owners/admins every one of the workspace), newest first, without
 *      transcripts.
 * POST (agent+): `{ meetingLink, title?, contactId? }` sends the note
 *      taker to a Google Meet meeting. A customer, when named, must be
 *      one the caller can see.
 */
import { NextResponse } from 'next/server';

import {
  assertSalesAccess,
  getCurrentAccount,
  requireRole,
} from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/ai/admin-client';
import { badRequest, LIST_COLUMNS, notetakerError } from '@/lib/notetaker/http';
import { parseMeetCode } from '@/lib/notetaker/meet-link';
import { startSession } from '@/lib/notetaker/sessions';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET() {
  try {
    const { supabase, accountId } = await getCurrentAccount();
    const { data, error } = await supabase
      .from('notetaker_sessions')
      .select(LIST_COLUMNS)
      .eq('account_id', accountId)
      .order('created_at', { ascending: false })
      .limit(100);
    if (error) throw error;
    return NextResponse.json({ sessions: data ?? [] });
  } catch (err) {
    return notetakerError(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = assertSalesAccess(await requireRole('agent'));
    const body = (await request.json().catch(() => null)) as {
      meetingLink?: unknown;
      title?: unknown;
      contactId?: unknown;
    } | null;
    const code =
      typeof body?.meetingLink === 'string'
        ? parseMeetCode(body.meetingLink)
        : null;
    if (!code)
      return badRequest(
        'invalid_link',
        'Paste a Google Meet link, like https://meet.google.com/abc-defg-hij'
      );
    const title =
      typeof body?.title === 'string' && body.title.trim()
        ? body.title.trim().slice(0, 200)
        : null;
    let contactId: string | null = null;
    if (
      body?.contactId !== undefined &&
      body.contactId !== null &&
      body.contactId !== ''
    ) {
      if (typeof body.contactId !== 'string' || !UUID.test(body.contactId))
        return badRequest('invalid_contact', 'That customer was not found');
      // Through the caller's RLS: a customer they cannot see is refused.
      const { data, error } = await ctx.supabase
        .from('contacts')
        .select('id')
        .eq('account_id', ctx.accountId)
        .eq('id', body.contactId)
        .maybeSingle();
      if (error) throw error;
      if (!data)
        return badRequest('invalid_contact', 'That customer was not found');
      contactId = body.contactId;
    }
    const row = await startSession(
      { admin: supabaseAdmin() },
      { accountId: ctx.accountId, userId: ctx.userId, code, title, contactId }
    );
    // A new session has no transcript or notes yet: answer the list row.
    const listed = Object.fromEntries(
      Object.entries(row).filter(([k]) => k !== 'transcript' && k !== 'notes')
    );
    return NextResponse.json({ session: listed }, { status: 201 });
  } catch (err) {
    return notetakerError(err);
  }
}
