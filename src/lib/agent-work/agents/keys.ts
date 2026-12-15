/**
 * Agent work, phases 2, 3a and 3b: the agents and their one set of
 * numbers. AGENT_KEYS restates 435's `agent_keys()` and
 * `agent_settings_agent_check` (keys.test.ts reads the migration).
 * docs/agents/agent-work.md.
 */

/** 435's agent_keys(), sorted. */
export const AGENT_KEYS = [
  'bank_pack',
  'deal_room_summary',
  'missing_docs',
  'sla_risk',
] as const;
export type AgentKey = (typeof AGENT_KEYS)[number];

/**
 * The agents that work on cases (`runner.ts`'s shared case loop);
 * every other key has its own block there (keys.test.ts: together they
 * are AGENT_KEYS, so a new key cannot be left unrun by accident).
 */
export const CASE_AGENT_KEYS = [
  'bank_pack',
  'missing_docs',
  'sla_risk',
] as const;
export type CaseAgentKey = (typeof CASE_AGENT_KEYS)[number];

/** At most this many open proposals per case per agent. */
export const MAX_OPEN_PER_CASE = 3;

/**
 * The sla_risk agent proposes while a running timer has time left but
 * less than this share of its budget (due_at - started_at).
 */
export const SLA_RISK_SHARE = 0.25;

/**
 * deal_room_summary (435) proposes a summary once a room has at least this
 * many new group messages since its last summary note.
 */
export const SUMMARY_MIN_MESSAGES = 20;

/**
 * deal_room_summary (435) does not propose a room's summary again within
 * this many hours after a proposal ended without one (rejected, failed,
 * expired; counted from executed_at, else decided_at, else expires_at, not
 * from its creation): `agent_deal_room_summary_rooms`'s retry window.
 */
export const SUMMARY_RETRY_HOURS = 24;

/** A proposal not yet settled: it still waits, or is being run. */
export const OPEN_PROPOSAL_STATUSES = [
  'proposed',
  'approved',
  'running',
] as const;

/**
 * A withdrawal request still live: 429's `case_withdrawal_requests_one_live`
 * partial index and 434's `case_live_withdrawals` (keys.test.ts compares
 * both). Agents leave such a case alone.
 */
export const LIVE_WITHDRAWAL_STATES = [
  'interview',
  'feedback',
  'awaiting_leader',
  'approved',
  'submitted',
] as const;

export function isAgentKey(v: unknown): v is AgentKey {
  return (AGENT_KEYS as readonly unknown[]).includes(v);
}

export type AgentSwitches = Record<AgentKey, boolean>;

/**
 * The switches as the settings card shows them: a workspace with no row
 * for an agent has it on, as `agent_enabled` reads it; a row for a key
 * this build does not know is ignored.
 */
export function switchesFromRows(
  rows: ReadonlyArray<{ agent: unknown; enabled: unknown }> | null
): AgentSwitches {
  const out = Object.fromEntries(
    AGENT_KEYS.map((k) => [k, true])
  ) as AgentSwitches;
  for (const row of rows ?? []) {
    if (isAgentKey(row.agent) && typeof row.enabled === 'boolean')
      out[row.agent] = row.enabled;
  }
  return out;
}
