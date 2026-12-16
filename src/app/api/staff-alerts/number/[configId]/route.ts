import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  disconnectOpenWANumber,
  loadOpenWARow,
} from '@/lib/whatsapp/openwa-number';
import { wantsForce } from '@/lib/whatsapp/waiting-messages';
import { personalNumbersAdmin } from '@/lib/whatsapp/personal-numbers';

/**
 * DELETE /api/staff-alerts/number/[configId] — disconnect the number for
 * automatic messages (443; also the Cancel of a QR never scanned). Owners
 * and admins, and only their active workspace's own one: any other id, a
 * company or personal number included, answers 404. Same teardown and
 * answer as the company route (`{ ok: true, gatewayCleanup }`).
 */
export async function DELETE(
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
  return disconnectOpenWANumber(db, ctx.accountId, row, {
    force: wantsForce(request),
  });
}
