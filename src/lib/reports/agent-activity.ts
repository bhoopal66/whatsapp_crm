// ------------------------------------------------------------
// Agent activity (Reports): every Assistant proposal and action in the
// active workspace, read from `assist_audit` (migration 120), one row per
// action. The audit table is append-only and holds no message text or
// tool arguments: a tool name, a person, an outcome and times. That is
// all this screen shows.
//
// One action leaves several audit rows (decision, pending, confirmed,
// consumed, execution); `groupAgentActivity` folds them by pending id
// into one line: who asked for what, what the person decided, and
// whether it ran. Rows with no pending id (a READ the guard allowed, a
// refusal before any proposal) stand alone.
// ------------------------------------------------------------

export const AGENT_ACTIVITY_PERIODS = ['7d', '30d', '90d'] as const;
export type AgentActivityPeriod = (typeof AGENT_ACTIVITY_PERIODS)[number];

/** Audit rows read per request; more in the period is said, not hidden. */
export const AGENT_ACTIVITY_ROW_CAP = 2000;

export function isAgentActivityPeriod(v: unknown): v is AgentActivityPeriod {
  return (
    typeof v === 'string' &&
    (AGENT_ACTIVITY_PERIODS as readonly string[]).includes(v)
  );
}

export function agentActivitySince(
  period: AgentActivityPeriod,
  now: Date
): Date {
  const days = period === '7d' ? 7 : period === '30d' ? 30 : 90;
  return new Date(now.getTime() - days * 24 * 3_600_000);
}

export interface AuditRow {
  id: number;
  at: string;
  kind: string;
  userId: string | null;
  runId: string | null;
  tool: string | null;
  pendingId: string | null;
  outcome: string;
}

/** The table's rows, tolerant of a bigint id sent as a string. */
export function parseAuditRows(data: unknown): AuditRow[] {
  if (!Array.isArray(data)) return [];
  const out: AuditRow[] = [];
  for (const r of data) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    const id = typeof o.id === 'number' ? o.id : Number(o.id);
    if (!Number.isFinite(id)) continue;
    if (typeof o.at !== 'string' || typeof o.kind !== 'string') continue;
    if (typeof o.outcome !== 'string') continue;
    const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
    out.push({
      id,
      at: o.at,
      kind: o.kind,
      userId: str(o.user_id),
      runId: str(o.run_id),
      tool: str(o.tool),
      pendingId: str(o.pending_id),
      outcome: o.outcome,
    });
  }
  return out;
}

/**
 * Where an action ended:
 *  - proposed: waiting for the person's Confirm;
 *  - declined / expired: the person said no, or never answered;
 *  - confirmed: approved, not (yet) run;
 *  - done / failed: it ran (a READ runs with no approval);
 *  - blocked: the guard refused it (unknown tool, bad request, rate).
 */
export type AgentActionStatus =
  | 'proposed'
  | 'declined'
  | 'expired'
  | 'confirmed'
  | 'done'
  | 'failed'
  | 'blocked';

export interface AgentAction {
  /** The pending id, else the audit row's id. */
  key: string;
  /**
   * Whether the action's first row is among the rows read: true for a
   * one-row action, or one whose proposal was read. A read cut at the row
   * cap (newest first) can only lose an action's start, never its end.
   */
  startSeen: boolean;
  /** When the action was first seen (proposed, or run). */
  at: string;
  /** When it was confirmed, declined or ran last. */
  settledAt: string | null;
  userId: string | null;
  tool: string | null;
  status: AgentActionStatus;
  /** A person edited the proposal before approving it (Edit before Confirm). */
  edited: boolean;
  /** Went through Confirm (a WRITE); a READ runs without one. */
  needsApproval: boolean;
  /** Approved by the person before it ran. */
  approved: boolean;
  /** For a block: the guard's reason (e.g. RATE_LIMITED). */
  reason: string | null;
}

const RANK: Record<AgentActionStatus, number> = {
  proposed: 0,
  blocked: 1,
  confirmed: 2,
  expired: 3,
  declined: 3,
  failed: 4,
  done: 4,
};

/**
 * The run of a proposal a person edited (`editRunId` in
 * lib/chat-assist/revise.ts, `EDIT_RUN_MARK`; revise.test.ts pins both).
 */
export const AGENT_EDIT_RUN_MARK = '-edit:';
export function isEditRun(runId: string | null): boolean {
  return runId !== null && runId.includes(AGENT_EDIT_RUN_MARK);
}

/** One audit row's say on the action's status, or null for none. */
function statusOf(
  r: AuditRow
): { status: AgentActionStatus; reason?: string } | null {
  if (r.kind === 'execution')
    return { status: r.outcome === 'executed_ok' ? 'done' : 'failed' };
  if (r.kind === 'pending') {
    if (r.outcome === 'pending') return { status: 'proposed' };
    if (r.outcome === 'confirmed' || r.outcome === 'consumed')
      return { status: 'confirmed' };
    if (r.outcome === 'denied') return { status: 'declined' };
    if (r.outcome === 'expired') return { status: 'expired' };
    return null;
  }
  if (r.kind === 'decision') {
    if (r.outcome.startsWith('DENY:'))
      return { status: 'blocked', reason: r.outcome.slice(5) };
    if (r.outcome === 'NEEDS_CONFIRMATION') return { status: 'proposed' };
    // ALLOW:ALLOWED / ALLOW:CONFIRMED: the execution row says how it went.
    return null;
  }
  if (r.kind === 'confirm_refused' || r.kind === 'consume_refused')
    return { status: 'blocked', reason: r.outcome };
  return null;
}

/**
 * The audit rows folded into actions, newest first. Rows of other kinds
 * (rate resets, agent runs) are left out: they are not a person's
 * request.
 */
export function groupAgentActivity(rows: readonly AuditRow[]): AgentAction[] {
  const byKey = new Map<string, AgentAction>();
  const sorted = [...rows].sort((a, b) => a.id - b.id);
  for (const r of sorted) {
    const say = statusOf(r);
    if (!say) continue;
    const key = r.pendingId ?? `row:${r.id}`;
    const cur = byKey.get(key);
    if (!cur) {
      byKey.set(key, {
        key,
        startSeen: r.pendingId === null || say.status === 'proposed',
        at: r.at,
        settledAt: say.status === 'proposed' ? null : r.at,
        userId: r.userId,
        tool: r.tool,
        status: say.status,
        needsApproval: r.pendingId !== null,
        edited: isEditRun(r.runId),
        approved: say.status === 'confirmed',
        reason: say.reason ?? null,
      });
      continue;
    }
    cur.userId ??= r.userId;
    cur.tool ??= r.tool;
    if (say.status === 'confirmed') cur.approved = true;
    // The furthest state wins; a later row of the same rank replaces.
    if (RANK[say.status] >= RANK[cur.status]) {
      cur.status = say.status;
      cur.reason = say.reason ?? cur.reason;
      if (say.status !== 'proposed') cur.settledAt = r.at;
    }
  }
  return [...byKey.values()].sort(
    (a, b) => b.at.localeCompare(a.at) || b.key.localeCompare(a.key)
  );
}

export interface AgentActivitySummary {
  proposed: number;
  approved: number;
  declined: number;
  done: number;
  failed: number;
  blocked: number;
}

/** The figures above the table: what was asked, approved and run. */
export function summariseAgentActivity(
  actions: readonly AgentAction[]
): AgentActivitySummary {
  const s: AgentActivitySummary = {
    proposed: 0,
    approved: 0,
    declined: 0,
    done: 0,
    failed: 0,
    blocked: 0,
  };
  for (const a of actions) {
    if (a.needsApproval) s.proposed += 1;
    if (a.approved) s.approved += 1;
    if (a.status === 'declined' || a.status === 'expired') s.declined += 1;
    if (a.status === 'done') s.done += 1;
    if (a.status === 'failed') s.failed += 1;
    if (a.status === 'blocked') s.blocked += 1;
  }
  return s;
}

/** Tools the screen has words for; any other shows its own name. */
export const KNOWN_AGENT_TOOLS = [
  'chat_read',
  'chat_set_tag',
  'chat_create_task',
  'chat_assign',
  'chat_add_note',
  'case_read',
  'case_move_stage',
  'case_add_note',
  'case_task_create',
  'case_file_build',
  'call_read',
  'call_create_task',
  // The agent work queue's deal room summary (lib/deal-room-summary).
  'deal_room_summarise',
  // The agent work queue's phase 4a task tools (lib/agent-work/tools).
  'meeting_action_task',
  'flow_failure_task',
  // The staff assistant's tools (lib/staff-assist/tools).
  'search_contacts',
  'get_contact',
  'get_case_status',
  'list_missing_documents',
  'list_my_tasks',
  'get_chat_summary',
  'search_knowledge',
  'search_notes',
  'add_contact_note',
] as const;
export type KnownAgentTool = (typeof KNOWN_AGENT_TOOLS)[number];

export function isKnownAgentTool(v: unknown): v is KnownAgentTool {
  return (
    typeof v === 'string' &&
    (KNOWN_AGENT_TOOLS as readonly string[]).includes(v)
  );
}
