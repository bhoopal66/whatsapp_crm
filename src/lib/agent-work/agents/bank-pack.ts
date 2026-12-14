/**
 * The `bank_pack` agent (phase 3a), planning only: for each open case in
 * stage Review whose Ready check passes and that has no ready build yet
 * (432's `agent_bank_pack_cases`, which reads 366's
 * `desk_case_ready_eval` and 181's `case_file_ready`), one
 * `case_file_build` ("The case file is ready to build for <bank code>").
 * The assignee comes with the row: the case's coordinator while they
 * still hold the case's bank (133's coordinator_banks) and could build
 * (182's builders), else the case's team leader; a row with neither is
 * not proposed and is counted (`unassigned`). The shared rules
 * (`screenCandidates`) do the rest; the once-per-trigger window starts
 * when the case last entered its stage or a file last passed, whichever
 * is later (`since`), so a rejected build is proposed again only once
 * the case has changed. The reason holds the bank code only, never
 * customer text. The build itself never sends the file anywhere.
 * docs/agents/agent-work.md.
 */
import { REASON_MAX } from '../stored';

import {
  clip,
  screenCandidates,
  type Candidate,
  type PlannedProposal,
  type ScreenInput,
} from './plan';

/** One row of 432's agent_bank_pack_cases. */
export interface BankPackRow {
  case_id: string;
  bank_code: string | null;
  /** When the trigger began (ISO). */
  since: string;
  /** The coordinator or team leader who would build it; null: nobody. */
  assignee: string | null;
}

export interface BankPackInput extends Omit<ScreenInput, 'agent'> {
  rows: readonly BankPackRow[];
}

export interface BankPackPlan {
  planned: PlannedProposal<'case_file_build'>[];
  /** Ready cases of the workspace with nobody who could build them. */
  unassigned: number;
}

/** 122's case_banks_code_check; anything else is left out of the reason. */
const BANK_CODE = /^[A-Z0-9_]{2,32}$/;

export function bankPackReason(bankCode: string | null): string {
  const code = bankCode?.trim() ?? '';
  return clip(
    BANK_CODE.test(code)
      ? `The case file is ready to build for ${code}.`
      : 'The case file is ready to build.',
    REASON_MAX
  );
}

/** The proposals the agent makes in one workspace, in the rows' order. */
export function planBankPack(input: BankPackInput): BankPackPlan {
  const ours = new Set(
    input.cases.filter((c) => c.account_id === input.accountId).map((c) => c.id)
  );
  let unassigned = 0;
  const candidates: Candidate<'case_file_build'>[] = [];
  for (const row of input.rows) {
    if (!ours.has(row.case_id)) continue;
    if (!row.assignee) {
      unassigned += 1;
      continue;
    }
    candidates.push({
      caseId: row.case_id,
      tool: 'case_file_build',
      args: { caseId: row.case_id },
      reason: bankPackReason(row.bank_code),
      since: row.since,
      assignee: row.assignee,
    });
  }
  return {
    planned: screenCandidates({ ...input, agent: 'bank_pack' }, candidates),
    unassigned,
  };
}
