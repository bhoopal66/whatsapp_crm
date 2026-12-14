// ============================================================
// /api/agent-work/trust — Settings → AI → Agent tools (admin and up).
//
// GET: every catalogue tool with its level in the ACTIVE workspace, its
// track record over the raise window (proposals decided by a person,
// read through the caller's RLS, counted as agent_tool_trust_set counts
// them) and whether a raise to 'auto' would pass (`raiseBlock`, which
// mirrors `canSetTrust`). The database still decides the raise.
// POST { tool, level }: agent_tool_trust_set through `setTrust`.
// docs/agents/agent-work.md, migration 428.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { agentCatalogue } from '@/lib/agent-work/catalogue';
import { setTrust } from '@/lib/agent-work/proposals';
import { isTrustLevel, RAISE_RULE } from '@/lib/agent-work/trust';
import {
  approvedRatio,
  daysBefore,
  effectiveLevel,
  raiseBlock,
  trackRecords,
} from '@/lib/agent-work/view';

/** PostgREST's page; the record is read page by page up to READ_MAX. */
const PAGE = 1000;
const READ_MAX = 20_000;

export async function GET() {
  try {
    const { supabase, accountId, role } = await requireRole('admin');
    const now = new Date();

    const trust = await supabase
      .from('agent_tool_trust')
      .select('tool, level')
      .eq('account_id', accountId);
    if (trust.error) throw trust.error;
    const stored = new Map(
      ((trust.data ?? []) as { tool: string; level: unknown }[]).map((t) => [
        t.tool,
        t.level,
      ])
    );

    const since = daysBefore(now, RAISE_RULE.windowDays);
    const rows: { tool: unknown; status: unknown; decided_at: unknown }[] = [];
    let truncated = false;
    for (let from = 0; ; from += PAGE) {
      const page = await supabase
        .from('agent_proposals')
        .select('tool, status, decided_at')
        .eq('account_id', accountId)
        .gte('decided_at', since)
        .order('decided_at', { ascending: false })
        .range(from, from + PAGE - 1);
      if (page.error) throw page.error;
      const got = (page.data ?? []) as typeof rows;
      rows.push(...got);
      if (got.length < PAGE) break;
      if (rows.length >= READ_MAX) {
        truncated = true;
        break;
      }
    }
    const records = trackRecords(rows, now);

    return NextResponse.json({
      rule: RAISE_RULE,
      truncated,
      tools: agentCatalogue().map((t) => {
        const record = records.get(t.name) ?? { decided: 0, approved: 0 };
        return {
          name: t.name,
          surface: t.surface,
          effect: t.effect,
          risk: t.risk,
          queueExecutable: t.queueExecutable,
          level: effectiveLevel(t.name, stored.get(t.name)),
          decided: record.decided,
          approved: record.approved,
          approvedRatio: approvedRatio(record),
          raiseBlock: raiseBlock(role, t.name, record),
        };
      }),
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

const REFUSALS: Record<string, { status: number; error: string }> = {
  UNKNOWN_TOOL: { status: 400, error: 'Unknown tool' },
  AGENT_TRUST_INVALID: { status: 400, error: 'Unknown level' },
  AGENT_TRUST_ROLE: {
    status: 403,
    error: 'Only a Superadmin or an admin can change a tool’s trust',
  },
  AGENT_TRUST_NEVER_AUTO: {
    status: 400,
    error: 'This tool always waits for a person',
  },
  AGENT_TRUST_TRACK_RECORD: {
    status: 400,
    error: `This tool has not yet earned “Do it and report”: it needs ${RAISE_RULE.minDecided} decided proposals in ${RAISE_RULE.windowDays} days, ${Math.round(RAISE_RULE.minApprovedRatio * 100)}% of them approved`,
  },
  FAILED: { status: 500, error: 'The level could not be saved' },
};

export async function POST(request: Request) {
  try {
    const { supabase } = await requireRole('admin');
    const body = (await request.json().catch(() => null)) as {
      tool?: unknown;
      level?: unknown;
    } | null;
    if (typeof body?.tool !== 'string')
      return NextResponse.json(
        { error: REFUSALS.UNKNOWN_TOOL.error, code: 'UNKNOWN_TOOL' },
        { status: 400 }
      );
    if (!isTrustLevel(body.level))
      return NextResponse.json(
        {
          error: REFUSALS.AGENT_TRUST_INVALID.error,
          code: 'AGENT_TRUST_INVALID',
        },
        { status: 400 }
      );
    const out = await setTrust(supabase, body.tool, body.level);
    if (!out.ok) {
      const r = REFUSALS[out.code] ?? REFUSALS.FAILED;
      return NextResponse.json(
        { error: r.error, code: out.code },
        { status: r.status }
      );
    }
    return NextResponse.json({
      tool: out.tool,
      level: out.level,
      setAt: out.setAt,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
