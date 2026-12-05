// ============================================================
// POST /api/contacts/[id]/opt-out/clear — take back a customer whose
// opt-out was stamped by mistake (the bot, a STOP message, or an API
// key: POST /api/v1/contacts/{id}/opt-out). Owners and admins only, from
// the customer page's More menu. Body: none.
//
// The write goes through the caller's own RLS client, never the
// service role, so `contacts_opt_out_guard` (migration 076) still
// decides: a member below admin gets 42501, answered 403. A contact the
// caller cannot see, or a malformed id, is 404. A contact that is not
// opted out answers 200 as it is, without a write (safe to repeat).
// Answers `{ contact: { id, opted_out_at } }`.
//
// Never log the contact's name or phone: the id and the acting user.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isUuid } from '@/lib/chat/mentions';

type Params = { params: Promise<{ id: string }> };

const COLS = 'id, opted_out_at';
const notFound = () =>
  NextResponse.json({ error: 'Contact not found' }, { status: 404 });
const failed = () =>
  NextResponse.json({ error: 'Failed to clear the opt-out' }, { status: 500 });

export async function POST(_request: Request, { params }: Params) {
  try {
    const ctx = await requireRole('admin');
    const { id } = await params;
    if (!isUuid(id)) return notFound();

    const read = () =>
      ctx.supabase
        .from('contacts')
        .select(COLS)
        .eq('id', id)
        .eq('account_id', ctx.accountId)
        .maybeSingle();

    const before = await read();
    if (before.error) {
      console.error('[contacts/opt-out/clear] read error:', before.error.code);
      return failed();
    }
    if (!before.data) return notFound();
    if (!before.data.opted_out_at)
      return NextResponse.json({ contact: before.data });

    const { data, error } = await ctx.supabase
      .from('contacts')
      .update({ opted_out_at: null })
      .eq('id', id)
      .eq('account_id', ctx.accountId)
      .not('opted_out_at', 'is', null)
      .select(COLS)
      .maybeSingle();
    if (error) {
      // contacts_opt_out_guard: only an admin of the contact's account.
      if (error.code === '42501')
        return NextResponse.json(
          { error: 'Only an owner or admin can clear an opt-out' },
          { status: 403 }
        );
      console.error('[contacts/opt-out/clear] update error:', error.code);
      return failed();
    }
    if (data) {
      console.info(
        `[contacts/opt-out/clear] contact ${id} cleared by ${ctx.userId}`
      );
      return NextResponse.json({ contact: data });
    }

    // No row came back: cleared by someone else meanwhile, or gone.
    const after = await read();
    if (after.error) return failed();
    if (!after.data) return notFound();
    if (after.data.opted_out_at) return failed();
    return NextResponse.json({ contact: after.data });
  } catch (err) {
    return toErrorResponse(err);
  }
}
