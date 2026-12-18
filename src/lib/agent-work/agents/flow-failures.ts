/**
 * The `flow_failures` agent (phase 4a), planning only: for each active
 * flow 452's `agent_flow_failure_flows` answers (at least
 * FLOW_FAILURE_MIN failed runs that ended after the later of
 * FLOW_LOOKBACK_DAYS ago and the newest creation, decision or run of
 * its flow_failures proposals (the task counts failures up to its run,
 * so none of those is proposed twice), none
 * open, a person to ask), one `flow_failure_task {flowId, since}`
 * through `proposeFlowFailure`. `since` is the first of those failures,
 * written exactly as `toISOString` writes it (the tool's args take
 * nothing else), so the same flow gives the same args on every run
 * until a person decides, and 436's `agent_proposals_one_open_record`
 * refuses a racing second one. This restates the answer's rules on each
 * row so a stray row is never proposed: only this workspace's flows,
 * only with a person to ask, only at the minimum, only a first failure
 * in the window, once per flow. The proposal holds the flow id and a
 * time, never the flow's name. docs/agents/agent-work.md.
 */
import { FLOW_FAILURE_MIN, FLOW_LOOKBACK_DAYS } from './keys';

/** One row of 452's agent_flow_failure_flows. */
export interface FlowFailureRow {
  account_id: string;
  flow_id: string;
  /** The first failure counted (ISO, to the millisecond). */
  since: string;
  failed_runs: number;
  /** The flow's author while a live owner/admin, else another; null: nobody. */
  assignee: string | null;
}

export interface FlowFailuresInput {
  accountId: string;
  rows: readonly FlowFailureRow[];
  now: Date;
}

/** What `proposeFlowFailure` is called with, bar the workspace. */
export interface PlannedFlowFailure {
  flowId: string;
  since: string;
  failedRuns: number;
  assignee: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** The flows the agent proposes in one workspace, in the rows' order. */
export function planFlowFailures(
  input: FlowFailuresInput
): PlannedFlowFailure[] {
  const now = input.now.getTime();
  const seen = new Set<string>();
  const out: PlannedFlowFailure[] = [];
  for (const row of input.rows) {
    // Tenancy: whatever came back, only this workspace's flows count.
    if (row.account_id !== input.accountId) continue;
    if (typeof row.flow_id !== 'string' || row.flow_id === '') continue;
    if (typeof row.assignee !== 'string' || row.assignee === '') continue;
    if (
      !Number.isSafeInteger(row.failed_runs) ||
      row.failed_runs < FLOW_FAILURE_MIN
    )
      continue;
    const t = typeof row.since === 'string' ? Date.parse(row.since) : NaN;
    // The window is open below (the newest proposal event may be younger), so
    // only its bounds are checked; a millisecond's slack for the SQL's
    // truncation of `since`.
    if (
      !Number.isFinite(t) ||
      t > now ||
      t < now - FLOW_LOOKBACK_DAYS * DAY_MS - 1
    )
      continue;
    const flow = row.flow_id.toLowerCase();
    if (seen.has(flow)) continue;
    seen.add(flow);
    out.push({
      flowId: row.flow_id,
      since: new Date(t).toISOString(),
      failedRuns: row.failed_runs,
      assignee: row.assignee,
    });
  }
  return out;
}
