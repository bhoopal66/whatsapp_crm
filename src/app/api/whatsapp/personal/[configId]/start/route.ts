import { NextResponse } from 'next/server';

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { loadOpenWARow, startOpenWANumber } from '@/lib/whatsapp/openwa-number';
import { personalNumbersAdmin } from '@/lib/whatsapp/personal-numbers';

/**
 * POST /api/whatsapp/personal/[configId]/start — "Scan again" on the
 * caller's own number: starts its stopped gateway session so the status
 * poll gets a QR, as the admin start route. Only the caller's own
 * personal number in their active account; any other id answers 404.
 */
export async function POST(
  _request: Request,
  context: { params: Promise<{ configId: string }> }
) {
  let ctx;
  try {
    ctx = await getCurrentAccount();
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
      ownerId: ctx.userId,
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
