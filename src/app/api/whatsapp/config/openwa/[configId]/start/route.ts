import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { loadOpenWARow, startOpenWANumber } from '@/lib/whatsapp/openwa-number';

/**
 * POST /api/whatsapp/config/openwa/[configId]/start — "Scan again" for a
 * number whose phone was logged out: starts its stopped gateway session
 * so the status poll gets a QR. Admin+.
 *
 * Answers `{ started, status }`; only a `disconnected` / `failed` session
 * is started, never a linked one (`startOpenWANumber`).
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
  const { supabase, accountId } = ctx;
  const { configId } = await context.params;

  let row;
  try {
    // Shared numbers only: a personal number is linked again by its owner,
    // from their own profile, never by an admin's "Scan again".
    row = await loadOpenWARow(supabase, { accountId, configId });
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
  return startOpenWANumber(accountId, row);
}
