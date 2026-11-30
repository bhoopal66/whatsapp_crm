import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/groups/server';
import {
  AGENT_ACTIVITY_ROW_CAP,
  agentActivitySince,
  groupAgentActivity,
  isAgentActivityPeriod,
  parseAuditRows,
  summariseAgentActivity,
} from '@/lib/reports/agent-activity';

/**
 * GET /api/reports/agent-activity?period=7d|30d|90d
 *   → { actions, summary, truncated }
 *
 * Every Assistant proposal and action in the caller's ACTIVE workspace,
 * one line per action (`lib/reports/agent-activity.ts`). Owners and
 * admins only. `assist_audit` has no policy (migration 120: service role
 * only), so the read is the service role's, scoped here to the account
 * requireRole resolved; the table carries no message text or arguments.
 */
export async function GET(request: Request) {
  try {
    const { accountId } = await requireRole('admin');
    const raw = new URL(request.url).searchParams.get('period') ?? '7d';
    if (!isAgentActivityPeriod(raw))
      return NextResponse.json({ error: 'invalid period' }, { status: 400 });
    const since = agentActivitySince(raw, new Date());
    const { data, error } = await supabaseAdmin()
      .from('assist_audit')
      .select('id, at, kind, user_id, run_id, tool, pending_id, outcome')
      .eq('account_id', accountId)
      .gte('at', since.toISOString())
      .order('id', { ascending: false })
      .limit(AGENT_ACTIVITY_ROW_CAP + 1);
    if (error)
      return NextResponse.json(
        { error: 'Could not load the agent activity' },
        { status: 500 }
      );
    const rows = parseAuditRows(data);
    const truncated = rows.length > AGENT_ACTIVITY_ROW_CAP;
    const grouped = groupAgentActivity(
      truncated ? rows.slice(0, AGENT_ACTIVITY_ROW_CAP) : rows
    );
    // The cap cuts audit rows (newest first), not actions: an action whose
    // proposal fell past the cap would show its outcome without its start,
    // and it need not be the last one listed (a late outcome sorts it up).
    // Drop every such action rather than show half of it.
    const actions = truncated ? grouped.filter((a) => a.startSeen) : grouped;
    return NextResponse.json(
      { actions, summary: summariseAgentActivity(actions), truncated },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
