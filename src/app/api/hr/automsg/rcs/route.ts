import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { rcsSendConfig, rcsWebhookConfig } from '@/lib/hr/automsg/rcs-config';

/**
 * GET /api/hr/automsg/rcs  (signed-in staff, viewer and up)
 *
 * Returns: { connected, webhook }
 *
 * Whether RCS sending and the RCS receipt webhook are configured on this
 * server (release 030b). Only the two flags leave the server, never a
 * value: no URL, token, sender id, secret or workspace id.
 */
export async function GET() {
  try {
    const ctx = await requireRole('viewer');
    const cfg = rcsSendConfig();
    return NextResponse.json({
      // Sending is one workspace's: another's admin sees it off, as its
      // rows are held channel_not_connected.
      connected: cfg !== null && cfg.accountId === ctx.accountId,
      webhook: rcsWebhookConfig() !== null,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
