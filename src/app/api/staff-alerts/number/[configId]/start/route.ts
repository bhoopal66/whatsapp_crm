import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { loadOpenWARow, startOpenWANumber } from '@/lib/whatsapp/openwa-number';
import { personalNumbersAdmin } from '@/lib/whatsapp/personal-numbers';

/**
 * POST /api/staff-alerts/number/[configId]/start — "Scan again" on the
 * number for automatic messages (443): starts its stopped gateway session
 * so the status poll gets a QR, as the company start route. Owners and
 * admins; any id but their active workspace's own one answers 404.
 */
export async function POST(
  _request: Request,
  context: { params: Promise<{ configId: string }> }
) {
  let ctx;
  try {
    ctx = await requireRole('admin');
  } catch (err) {
    return toErrorResponse(err);
  }
  const { configId } = await context.params;

  const db = personalNumbersAdmin();
  let row;
  try {
    row = await loadOpenWARow(db, {
      accountId: ctx.accountId,
      configId,
      automation: true,
    });
  } catch (err) {
    console.error('Error loading OpenWA number:', err);
    return NextResponse.json(
      { error: 'Failed to read the number' },
      { status: 500 }
    );
  }
  if (!row) {
    return NextResponse.json({ error: 'Number not found' }, { status: 404 });
  }
  return startOpenWANumber(ctx.accountId, row);
}
