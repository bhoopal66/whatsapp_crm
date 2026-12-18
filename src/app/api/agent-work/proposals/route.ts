// ============================================================
// GET /api/agent-work/proposals?scope=mine|team — the Agent work list.
//
// Read through the caller's own client, so RLS (428's
// agent_proposals_select) decides which rows come back: the assignee,
// owners/admins, and readers of the case, in the ACTIVE workspace only.
// `mine` is what is assigned to the caller; `team` (team leader and up)
// is everything else RLS hands them. Open proposals first (soonest to
// expire first), then the ones decided or expired in the last 7 days,
// at most 100 rows. Only display fields leave: never the stored
// arguments, the hash, who the assignee is or who decided it; the
// action is put in words (`proposalAction`), and `decidedByMe` says
// whether the caller decided it (an approved one they may run again).
// A meeting's task proposal adds the action item's words (`item_text`)
// and a flow's its name (`flow_name`), each read here through the
// caller's own client and null when they cannot read it: the proposal
// stores neither. docs/agents/agent-work.md.
// ============================================================

import { NextResponse } from 'next/server';

import {
  assertSalesAccess,
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import type { SupabaseClient } from '@supabase/supabase-js';

import { caseNumbers } from '@/lib/cases/search-inbox';
import {
  agentLabel,
  canApproveAt,
  daysBefore,
  effectiveLevel,
  LIST_MAX,
  parseScope,
  proposalAction,
  RECENT_DAYS,
  type ProposalAction,
} from '@/lib/agent-work/view';
import { notesFromJson } from '@/lib/notetaker/notes-format';

const COLUMNS =
  'id, agent, tool, args, concept, case_id, reason, status, created_at, expires_at, decided_at, decided_by, error_code';

interface Row {
  id: string;
  agent: string;
  tool: string;
  args: unknown;
  concept: string;
  case_id: string | null;
  reason: string;
  status: string;
  created_at: string;
  expires_at: string;
  decided_at: string | null;
  decided_by: string | null;
  error_code: string | null;
}

/**
 * The words a meeting's or a flow's proposals show, read through the
 * caller's own client (RLS): each session's notes (359: its sender and
 * owners/admins) and each flow's name. What a read does not return, or
 * a read that fails, leaves the words out: the row still shows.
 */
async function recordWords(
  supabase: SupabaseClient,
  accountId: string,
  actions: readonly ProposalAction[]
): Promise<{
  notes: Map<string, unknown>;
  flowNames: Map<string, string>;
}> {
  const sessionIds = [
    ...new Set(
      actions.flatMap((a) => (a.kind === 'meeting_task' ? [a.sessionId] : []))
    ),
  ];
  const flowIds = [
    ...new Set(
      actions.flatMap((a) => (a.kind === 'flow_failure' ? [a.flowId] : []))
    ),
  ];
  const [sessions, flows] = await Promise.all([
    sessionIds.length
      ? supabase
          .from('notetaker_sessions')
          .select('id, notes')
          .eq('account_id', accountId)
          .in('id', sessionIds)
      : Promise.resolve({ data: [], error: null }),
    flowIds.length
      ? supabase
          .from('flows')
          .select('id, name')
          .eq('account_id', accountId)
          .in('id', flowIds)
      : Promise.resolve({ data: [], error: null }),
  ]);
  const rows = (r: { data: unknown; error: unknown }) =>
    r.error ? [] : ((r.data ?? []) as Record<string, unknown>[]);
  return {
    notes: new Map(
      rows(sessions).map((s) => [String(s.id).toLowerCase(), s.notes])
    ),
    flowNames: new Map(
      rows(flows)
        .filter((f) => typeof f.name === 'string')
        .map((f) => [String(f.id).toLowerCase(), f.name as string])
    ),
  };
}

export async function GET(request: Request) {
  try {
    const scope = parseScope(new URL(request.url).searchParams.get('scope'));
    if (!scope)
      return NextResponse.json({ error: 'Unknown scope' }, { status: 400 });
    // A sales area: a restricted department is refused (192).
    const ctx = assertSalesAccess(
      scope === 'team'
        ? await requireRole('team_leader')
        : await getCurrentAccount()
    );
    if (!hasMinRole(ctx.role, 'agent'))
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    const { supabase, accountId, userId } = ctx;

    const base = () => {
      const q = supabase
        .from('agent_proposals')
        .select(COLUMNS)
        .eq('account_id', accountId);
      return scope === 'mine'
        ? q.eq('assignee_user_id', userId)
        : q.neq('assignee_user_id', userId);
    };

    const now = new Date();
    const open = await base()
      .eq('status', 'proposed')
      .gt('expires_at', now.toISOString())
      .order('expires_at', { ascending: true })
      .limit(LIST_MAX);
    if (open.error) throw open.error;
    const openRows = (open.data ?? []) as Row[];

    let recentRows: Row[] = [];
    if (openRows.length < LIST_MAX) {
      const since = daysBefore(now, RECENT_DAYS);
      // Decided by a person in the window, or expired in it (an expired
      // proposal has no decided_at; one past its time but not yet swept
      // counts as expired too).
      const recent = await base()
        .or(
          `decided_at.gte."${since}",and(status.in.(proposed,expired),expires_at.gte."${since}",expires_at.lte."${now.toISOString()}")`
        )
        .order('created_at', { ascending: false })
        .limit(LIST_MAX - openRows.length);
      if (recent.error) throw recent.error;
      recentRows = (recent.data ?? []) as Row[];
    }
    const rows = [...openRows, ...recentRows];

    const caseIds = [
      ...new Set(rows.map((r) => r.case_id).filter((c): c is string => !!c)),
    ];
    const tools = [...new Set(rows.map((r) => r.tool))];
    const actions = rows.map((r) => proposalAction(r.tool, r.args));
    const [numbers, trust, words] = await Promise.all([
      caseIds.length
        ? caseNumbers(supabase, accountId, caseIds)
        : Promise.resolve(new Map()),
      tools.length
        ? supabase
            .from('agent_tool_trust')
            .select('tool, level')
            .eq('account_id', accountId)
            .in('tool', tools)
        : Promise.resolve({ data: [], error: null }),
      recordWords(supabase, accountId, actions),
    ]);
    if (trust.error) throw trust.error;
    const stored = new Map(
      ((trust.data ?? []) as { tool: string; level: unknown }[]).map((t) => [
        t.tool,
        t.level,
      ])
    );

    return NextResponse.json({
      scope,
      proposals: rows.map((r, i) => {
        const n = r.case_id ? numbers.get(r.case_id) : undefined;
        const level = effectiveLevel(r.tool, stored.get(r.tool));
        const action = actions[i];
        return {
          id: r.id,
          agent: r.agent,
          agentLabel: agentLabel(r.agent),
          tool: r.tool,
          concept: r.concept,
          case_id: r.case_id,
          case_ref: n?.caseNumber ?? n?.refNumber ?? null,
          action,
          ...(action.kind === 'meeting_task'
            ? {
                item_text:
                  notesFromJson(words.notes.get(action.sessionId))?.actionItems[
                    action.itemIndex
                  ]?.task ?? null,
              }
            : {}),
          ...(action.kind === 'flow_failure'
            ? { flow_name: words.flowNames.get(action.flowId) ?? null }
            : {}),
          reason: r.reason,
          // Past its time but not yet swept: say so, as the sweep will
          // (an approval that never ran expires too).
          status:
            (r.status === 'proposed' || r.status === 'approved') &&
            Date.parse(r.expires_at) <= now.getTime()
              ? 'expired'
              : r.status,
          created_at: r.created_at,
          expires_at: r.expires_at,
          decided_at: r.decided_at,
          decidedByMe:
            typeof r.decided_by === 'string' &&
            r.decided_by.toLowerCase() === userId.toLowerCase(),
          error_code: r.error_code,
          level,
          canApprove: canApproveAt(level),
        };
      }),
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
