/**
 * GET /api/server-monitor (admin+): the server's CPU, memory, disks and
 * services, and the memory each of the workspace's OpenWA numbers uses.
 * Backs Settings → Server monitor. Read only: nothing here can change the
 * server.
 *
 * Two gates, in this order. The role, as for every admin setting. Then the
 * workspace: the page shows the machine, so the server's operator names
 * the workspaces that may see it (SERVER_MONITOR_ACCOUNT_IDS,
 * `lib/server-monitor/access.ts`); any other workspace's admin gets the
 * same 404 whether the monitor is on for someone else or for nobody, and
 * neither the file nor the database is touched for them.
 *
 * The figures come from one file a host service writes
 * (`scripts/server-monitor.mjs`); this process never reads /proc, runs a
 * command or reaches Docker. The file is read as untrusted input
 * (`read-snapshot.ts`, `snapshot.ts`). The gateway's browsers are shown as
 * the workspace's own numbers, read under the caller's row-level security
 * with no credential column selected; a browser that matches none of them
 * is only counted (`view.ts`).
 *
 * 404 `not_available`, 503 `no_snapshot` (allowed, but the collector has
 * written nothing usable), else the view. Never cached.
 */
import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  RATE_LIMITS,
  checkRateLimit,
  rateLimitResponse,
} from '@/lib/rate-limit';
import {
  serverMonitorAllowed,
  serverMonitorFile,
} from '@/lib/server-monitor/access';
import { readSnapshot } from '@/lib/server-monitor/read-snapshot';
import {
  NUMBER_COLUMNS,
  buildView,
  type NumberRow,
} from '@/lib/server-monitor/view';
import type { ServerMonitorError } from '@/lib/server-monitor/view-types';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/** A workspace holds at most 200 numbers (migration 322). */
const NUMBERS_MAX = 200;

const refuse = (error: ServerMonitorError, status: 404 | 503) =>
  NextResponse.json({ error }, { status, headers: NO_STORE });

export async function GET() {
  try {
    const { supabase, accountId, userId } = await requireRole('admin');
    if (!serverMonitorAllowed(accountId)) return refuse('not_available', 404);

    const limit = checkRateLimit(
      `server-monitor:${userId}`,
      RATE_LIMITS.serverMonitor
    );
    if (!limit.success) return rateLimitResponse(limit);

    const snapshot = await readSnapshot(serverMonitorFile());
    if (!snapshot) return refuse('no_snapshot', 503);

    const { data, error } = await supabase
      .from('whatsapp_config')
      .select(NUMBER_COLUMNS)
      .eq('account_id', accountId)
      .eq('provider', 'openwa')
      .order('created_at', { ascending: true })
      .limit(NUMBERS_MAX);
    if (error) {
      // The code only: a message can quote the statement.
      const code = typeof error.code === 'string' ? error.code : 'unknown';
      console.error(`[server-monitor] numbers load failed: ${code}`);
      return NextResponse.json(
        { error: 'Failed to load WhatsApp numbers' },
        { status: 500, headers: NO_STORE }
      );
    }

    return NextResponse.json(
      buildView(snapshot, (data ?? []) as NumberRow[], Date.now()),
      { headers: NO_STORE }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
