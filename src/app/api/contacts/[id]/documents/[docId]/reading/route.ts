// ============================================================
// POST /api/contacts/[id]/documents/[docId]/reading — act on the
// reading of one customer document (migration 386).
//
//   { action: 'confirm', text?: string }
//     Agent and up who can see the document: confirm the text as read,
//     or as corrected (`text`), from read / needs_check / partly
//     (doc_reading_confirm).
//   { action: 'retry' }
//     Owner/admin: read the document (again) (doc_reading_retry).
//
// The document must belong to the customer in the path, read through
// the caller's RLS client: a mismatch (or a document they cannot see) is
// 404. The functions decide the rest on the caller's client; their hints
// map to NOT_ALLOWED 403, NOT_FOUND 404, STATE 409, INVALID 422.
// Answers `{ status }`.
// ============================================================

import { NextResponse } from 'next/server';

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { isUuid } from '@/lib/memory/contact-http';

type Params = { params: Promise<{ id: string; docId: string }> };

const REFUSALS: Record<string, { status: number; error: string }> = {
  NOT_ALLOWED: { status: 403, error: 'Not allowed' },
  NOT_FOUND: { status: 404, error: 'Document not found' },
  STATE: { status: 409, error: 'The reading cannot do that now' },
  INVALID: { status: 422, error: 'The text is too long' },
};

/** The text a person may send: a string of at most 60,000 characters. */
const MAX_TEXT = 60_000;

export async function POST(request: Request, { params }: Params) {
  try {
    const ctx = await getCurrentAccount();
    const { id, docId } = await params;
    if (!isUuid(id) || !isUuid(docId))
      return NextResponse.json({ error: 'Invalid id' }, { status: 400 });
    const body = (await request.json().catch(() => null)) as {
      action?: unknown;
      text?: unknown;
    } | null;
    const action = body?.action;
    if (action !== 'confirm' && action !== 'retry')
      return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
    const text = body?.text;
    if (
      action === 'confirm' &&
      text !== undefined &&
      text !== null &&
      (typeof text !== 'string' || text.length > MAX_TEXT)
    )
      return NextResponse.json(
        { error: REFUSALS.INVALID.error },
        { status: 422 }
      );

    const { data: doc, error: docError } = await ctx.supabase
      .from('customer_documents')
      .select('id')
      .eq('id', docId)
      .eq('contact_id', id)
      .maybeSingle();
    if (docError) throw new Error(`customer_documents read: ${docError.code}`);
    if (!doc)
      return NextResponse.json(
        { error: REFUSALS.NOT_FOUND.error },
        { status: 404 }
      );

    let reply: {
      data: unknown;
      error: { hint?: string; code?: string } | null;
    };
    if (action === 'retry') {
      reply = await ctx.supabase.rpc('doc_reading_retry', {
        p_document: docId,
      });
    } else {
      const { data: reading, error: readError } = await ctx.supabase
        .from('customer_doc_readings')
        .select('id')
        .eq('document_id', docId)
        .maybeSingle();
      if (readError)
        throw new Error(`customer_doc_readings read: ${readError.code}`);
      if (!reading)
        return NextResponse.json(
          { error: REFUSALS.NOT_FOUND.error },
          { status: 404 }
        );
      reply = await ctx.supabase.rpc('doc_reading_confirm', {
        p_reading: reading.id,
        p_text: typeof text === 'string' ? text : null,
      });
    }
    if (reply.error) {
      const refusal = REFUSALS[reply.error.hint ?? ''];
      if (refusal)
        return NextResponse.json(
          { error: refusal.error },
          { status: refusal.status }
        );
      throw new Error(`doc_reading_${action}: ${reply.error.code}`);
    }
    return NextResponse.json({
      status: typeof reply.data === 'string' ? reply.data : 'pending',
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
