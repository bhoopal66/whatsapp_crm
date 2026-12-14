/**
 * Agent work, phase 2: the rules both case agents share, as one pure
 * function over plain rows. An agent turns its trigger rows into
 * candidates ("create this case task, for this reason, since then");
 * `screenCandidates` keeps only those it may propose:
 *
 *  - never on a case that is not the workspace's, is closed, or has a
 *    live withdrawal request (429: `LIVE_WITHDRAWAL_STATES`);
 *  - never an action (its stored args' hash) the agent already has open
 *    on the case, or proposed on it since the candidate's trigger began
 *    (a finding's creation, a timer's start): once per trigger, so a
 *    rejected proposal is not made again while its cause stands;
 *  - at most `MAX_OPEN_PER_CASE` open proposals per case per agent,
 *    counting those this run plans.
 *
 * The only tool is `case_task_create` (an internal task): agents never
 * move a stage and never message a customer. docs/agents/agent-work.md.
 */
import type { CaseTaskArgs } from '@/lib/case-assist/tools';

import { storedAction } from '../stored';

import {
  LIVE_WITHDRAWAL_STATES,
  MAX_OPEN_PER_CASE,
  OPEN_PROPOSAL_STATUSES,
  type AgentKey,
} from './keys';

export interface CaseRow {
  id: string;
  account_id: string;
  closed_at: string | null;
}

export interface WithdrawalRow {
  case_id: string;
  state: string;
}

/** One of the agent's proposals on a case (open ones, and recent ones). */
export interface ProposalRow {
  /** Set by the runner's reads (to read a proposal once); planners ignore it. */
  id?: string;
  case_id: string;
  agent: string;
  action_hash: string;
  status: string;
  created_at: string;
}

/** What an agent would propose, before the shared rules. */
export interface Candidate {
  caseId: string;
  args: CaseTaskArgs;
  /** A fixed sentence from codes and labels: never customer text. */
  reason: string;
  /** When the trigger began; a proposal of the same action since blocks it. */
  since: string;
}

export interface PlannedProposal {
  agent: AgentKey;
  caseId: string;
  tool: 'case_task_create';
  args: CaseTaskArgs;
  /** The stored args' hash (`storedAction`), as 428 stores it. */
  hash: string;
  reason: string;
}

export interface ScreenInput {
  agent: AgentKey;
  accountId: string;
  cases: readonly CaseRow[];
  withdrawals: readonly WithdrawalRow[];
  proposals: readonly ProposalRow[];
}

const ms = (v: string) => Date.parse(v);
const OPEN: readonly string[] = OPEN_PROPOSAL_STATUSES;
const LIVE: readonly string[] = LIVE_WITHDRAWAL_STATES;

/** The candidates the agent may propose, in their order. */
export function screenCandidates(
  input: ScreenInput,
  candidates: readonly Candidate[]
): PlannedProposal[] {
  const { agent, accountId } = input;
  const cases = new Map(input.cases.map((c) => [c.id, c]));
  const withdrawing = new Set(
    input.withdrawals
      .filter((w) => LIVE.includes(w.state))
      .map((w) => w.case_id)
  );
  const mine = input.proposals.filter((p) => p.agent === agent);
  const openCount = new Map<string, number>();
  for (const p of mine)
    if (OPEN.includes(p.status))
      openCount.set(p.case_id, (openCount.get(p.case_id) ?? 0) + 1);

  const out: PlannedProposal[] = [];
  const planned = new Set<string>();
  for (const c of candidates) {
    const kase = cases.get(c.caseId);
    // Tenancy, then a closed case, then a live withdrawal.
    if (!kase || kase.account_id !== accountId || kase.closed_at !== null)
      continue;
    if (withdrawing.has(c.caseId)) continue;
    const action = storedAction('case_task_create', c.args);
    if (!action) continue;
    const key = `${c.caseId}:${action.hash}`;
    if (planned.has(key)) continue;
    const since = ms(c.since);
    const already = mine.some(
      (p) =>
        p.case_id === c.caseId &&
        p.action_hash === action.hash &&
        (OPEN.includes(p.status) ||
          (Number.isFinite(since) && ms(p.created_at) >= since))
    );
    if (already) continue;
    const open = openCount.get(c.caseId) ?? 0;
    if (open >= MAX_OPEN_PER_CASE) continue;
    openCount.set(c.caseId, open + 1);
    planned.add(key);
    out.push({
      agent,
      caseId: c.caseId,
      tool: 'case_task_create',
      args: action.args as CaseTaskArgs,
      hash: action.hash,
      reason: c.reason,
    });
  }
  return out;
}

/** Clip text to `max` characters (code points), trimmed. */
export function clip(text: string, max: number): string {
  return [...text.trim()].slice(0, max).join('').trim();
}
