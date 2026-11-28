import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { smsSendConfig, smsWebhookConfig } from '@/lib/hr/automsg/sms-config';

/**
 * GET /api/hr/automsg/sms  (signed-in staff, viewer and up)
 *
 * Returns: { connected, webhook }
 *
 * Whether SMS sending (the Dinstar gateway) and the SMS receipt webhook
 * are configured on this server (release 032). Only the two flags leave
 * the server, never a value: no URL, username, password, port, secret or
 * workspace id.
 */
export async function GET() {
  try {
    const ctx = await requireRole('viewer');
    const cfg = smsSendConfig();
    return NextResponse.json({
      // Sending is one workspace's: another's admin sees it off, as its
      // rows are held channel_not_connected.
      connected: cfg !== null && cfg.accountId === ctx.accountId,
      webhook: smsWebhookConfig() !== null,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
