// ============================================================
// GET /api/contacts/[id]/documents/readings — the text read from the
// customer's documents (migration 386), for the Documents card.
//
// Read with the CALLER's RLS client: a reading is visible exactly when
// its document is. The contact is read first, so one they cannot see is
// 404. An enhanced copy is linked through /api/media with a pass for the
// caller (doc-enhanced/ opens only with one), minted only for a reading
// RLS just showed them.
//
// -> `{ enabled, readings: ReadingView[] }`: `enabled` is the workspace's
//    switch, so the card offers "Read text" for older documents only
//    while reading is on.
// ============================================================

import { NextResponse } from 'next/server';

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { DOCUMENTS_LIST_MAX } from '@/lib/customer-docs/view';
import { READING_COLUMNS, readingView } from '@/lib/doc-reading/view';
import { withMediaGrant } from '@/lib/media/media-grant';
import { encodedObjectPath } from '@/lib/media/own-object';
import { isUuid } from '@/lib/memory/contact-http';

type Params = { params: Promise<{ id: string }> };

const NO_STORE = { 'Cache-Control': 'no-store' };

/** The app link to an enhanced copy, with the caller's pass. */
function enhancedLink(
  path: unknown,
  accountId: string,
  userId: string
): string | null {
  if (typeof path !== 'string') return null;
  // Only the shape 386's CHECK allows, in the caller's own workspace.
  if (!path.startsWith(`account-${accountId}/doc-enhanced/`)) return null;
  return withMediaGrant(
    `/api/media/${encodedObjectPath({ bucket: 'chat-media', path })}`,
    userId
  );
}

export async function GET(_request: Request, { params }: Params) {
  try {
    const ctx = await getCurrentAccount();
    const { id } = await params;
    if (!isUuid(id))
      return NextResponse.json(
        { error: 'Invalid contact id' },
        { status: 400 }
      );

    const { data: contact, error: contactError } = await ctx.supabase
      .from('contacts')
      .select('id, account_id')
      .eq('id', id)
      .maybeSingle();
    if (contactError) throw new Error(`contacts read: ${contactError.code}`);
    if (!contact || contact.account_id !== ctx.accountId)
      return NextResponse.json({ error: 'Contact not found' }, { status: 404 });

    const settingsRead = ctx.supabase
      .from('doc_reading_settings')
      .select('enabled')
      .eq('account_id', ctx.accountId)
      .maybeSingle();
    const { data, error } = await ctx.supabase
      .from('customer_doc_readings')
      .select(`${READING_COLUMNS}, customer_documents!inner(contact_id)`)
      .eq('account_id', ctx.accountId)
      .eq('customer_documents.contact_id', id)
      .order('created_at', { ascending: false })
      .limit(DOCUMENTS_LIST_MAX);
    if (error) throw new Error(`customer_doc_readings read: ${error.code}`);
    const settings = await settingsRead;
    if (settings.error)
      throw new Error(`doc_reading_settings read: ${settings.error.code}`);

    const readings = (Array.isArray(data) ? data : [])
      .map((row) =>
        readingView(
          row,
          enhancedLink(
            (row as { enhanced_path?: unknown }).enhanced_path,
            ctx.accountId,
            ctx.userId
          )
        )
      )
      .filter((r) => r !== null);
    return NextResponse.json(
      {
        enabled:
          (settings.data as { enabled?: boolean } | null)?.enabled === true,
        readings,
      },
      { headers: NO_STORE }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
