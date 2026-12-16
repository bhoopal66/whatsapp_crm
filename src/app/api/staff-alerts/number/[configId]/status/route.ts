import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { answerOpenWAStatus } from '@/lib/whatsapp/channel-health';
import { wantsFreshStatus } from '@/lib/whatsapp/openwa-connect';
import { loadOpenWARow } from '@/lib/whatsapp/openwa-number';
import { personalNumbersAdmin } from '@/lib/whatsapp/personal-numbers';

/**
 * GET /api/staff-alerts/number/[configId]/status[?fresh=1] — what the
 * connect dialog of the number for automatic messages (443) polls (and,
 * with `fresh`, its close-check): `{ status, qrCode?, phone? }`, as the
 * company status route. Owners and admins; any id but their active
 * workspace's own one answers 404.
 */
export async function GET(
  request: Request,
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
  return answerOpenWAStatus(db, ctx.accountId, row, {
    fresh: wantsFreshStatus(request.url),
  });
}
