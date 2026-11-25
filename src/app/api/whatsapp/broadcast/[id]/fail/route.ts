// ============================================================
// POST /api/whatsapp/broadcast/[id]/fail
//
// The wizard could not write all recipients of the campaign it just
// created: it must not be sent as it is. A campaign's status and counters
// are the server's (migration 331). Only a campaign nothing has been sent
// of yet, and no pass is on.
// ============================================================

import { NextResponse } from 'next/server';

import {
  assertSalesAccess,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId } = assertSalesAccess(await requireRole('admin'));
    const { id } = await params;
    const admin = supabaseAdmin();
    const { data: campaign, error } = await admin
      .from('broadcasts')
      .select('total_recipients')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle();
    if (error) throw error;
    if (!campaign) {
      return NextResponse.json({ error: 'Not found' }, { status: 404 });
    }
    const { data, error: failed } = await admin
      .from('broadcasts')
      .update({ status: 'failed', failed_count: campaign.total_recipients })
      .eq('id', id)
      .eq('account_id', accountId)
      .in('status', ['scheduled', 'sending'])
      .eq('sent_count', 0)
      .is('delivery_locked_at', null)
      .select('id');
    if (failed) throw failed;
    if (!data?.length) {
      return NextResponse.json(
        { error: 'This campaign is already being sent' },
        { status: 409 }
      );
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    return toErrorResponse(error);
  }
}
