/**
 * Agent work, phase 1: an agent proposes one exact case action; a person
 * decides it; the approver's own request runs it through the assistant
 * safety gate. Server-only. Every function takes its Supabase clients
 * (the service role `admin`, the signed-in person's `userClient`) so
 * tests pass fakes. docs/agents/agent-work.md, migration 428.
 *
 * No assertAiTransfer here: nothing in this file sends anything to an
 * AI provider. Proposals are written from what an agent already
 * produced, and running one calls the case Assistant's handlers or the
 * deal room summary's (`lib/deal-room-summary`, whose one AI call goes
 * through `callProvider`, which asks it) or phase 4a's task tools'
 * (`./tools`, no AI call).
 *
 * Invariants kept here:
 *  - `proposeCaseAction` never runs anything, whatever the tool's trust
 *    level ('auto' included: phase 1 has no executor; a test pins it).
 *  - `runApprovedProposal` runs only a proposal the caller approved, in
 *    their active workspace, whose stored {tool, args} still hash to the
 *    proposal's action_hash; at most once (it claims the proposal,
 *    approved -> running, before the gate, and a second run's claim
 *    fails); and only through the gate: the action is
 *    held (`router.execute`), confirmed with a HumanOrigin minted from
 *    the approver's session (as POST /api/assist/pending/[id] does), and
 *    run with its pending id (`runConfirmedCaseAction`), so the confirm,
 *    its audit row and the gate's own hash check all happen. The handler
 *    acts as the approver (`caseAssistHandlers` scope.userId). A
 *    `deal_room_summarise` goes the same way through its own registry
 *    and handlers, with the approver's own client, and so do phase 4a's
 *    `meeting_action_task` and `flow_failure_task` (`./tools`).
 *  - Nothing here throws to the caller: every path is a typed outcome.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { actionHash } from '@/lib/assist/canonical';
import { ConfirmationGate, humanOriginFromChannel } from '@/lib/assist/confirm';
import type { RouterResult } from '@/lib/assist/router';
import {
  CASE_ASSIST_ERROR_CODES,
  caseAssistHandlers,
} from '@/lib/case-assist/handlers';
import {
  caseAssistContext,
  createCaseAssistRouter,
  runConfirmedCaseAction,
} from '@/lib/case-assist/router';
import { hasMinRole, isAccountRole } from '@/lib/auth/roles';
import { parseCaseToolArgs } from '@/lib/case-assist/tools';
import {
  DEAL_ROOM_SUMMARY_ERROR_CODES,
  dealRoomSummaryHandlers,
} from '@/lib/deal-room-summary/handlers';
import {
  createDealRoomSummaryRouter,
  dealRoomSummaryContext,
  runConfirmedDealRoomSummary,
} from '@/lib/deal-room-summary/router';
import {
  DEAL_ROOM_SUMMARY_TOOL,
  parseDealRoomSummaryArgs,
} from '@/lib/deal-room-summary/tools';

import {
  catalogueTool,
  isCaseQueueTool,
  isQueueTool,
  type QueueTool,
} from './catalogue';
import { storedArgs, storedReason } from './stored';
import { AGENT_TASK_ERROR_CODES, agentTaskHandlers } from './tools/handlers';
import {
  agentTaskContext,
  createAgentTaskRouter,
  runConfirmedAgentTask,
} from './tools/router';
import { dayOf } from './tools/task-text';
import {
  FLOW_FAILURE_CONCEPT,
  FLOW_FAILURE_TOOL,
  MEETING_TASK_CONCEPT,
  MEETING_TASK_TOOL,
  isAgentTaskTool,
  parseAgentTaskArgs,
  parseFlowFailureArgs,
  parseMeetingTaskArgs,
  recordIdOf,
  type AgentTaskTool,
} from './tools/tools';
import { isTrustLevel, type TrustLevel, type TrustRefusal } from './trust';

export { REASON_MAX, storedAction, storedArgs, storedReason } from './stored';

/** 428's name CHECKs (agent, tool). */
const NAME = /^[a-z][a-z0-9_]{0,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type RpcError = { message?: string; code?: string; hint?: string | null };

/** The refusal code a 428 function raised (its HINT, else the message's prefix). */
function sqlCode(err: RpcError | null | undefined): string | null {
  if (!err) return null;
  if (typeof err.hint === 'string' && /^[A-Z][A-Z_]+$/.test(err.hint))
    return err.hint;
  const m = /^([A-Z][A-Z_]+):/.exec(err.message ?? '');
  return m ? m[1] : null;
}

const sameId = (a: unknown, b: string) =>
  typeof a === 'string' && a.toLowerCase() === b.toLowerCase();

// ---------- propose ----------

export type ProposeRefusal =
  | 'UNKNOWN_TOOL'
  | 'NOT_EXECUTABLE'
  | 'BAD_AGENT'
  | 'BAD_ARGS'
  | 'BAD_REASON'
  | 'BAD_NOTE'
  | 'CASE_NOT_FOUND'
  | 'ROOM_NOT_FOUND'
  | 'SESSION_NOT_FOUND'
  | 'FLOW_NOT_FOUND'
  | 'NO_ASSIGNEE'
  | 'INVALID'
  /**
   * 431's unique index (the same action is already open on the case), or
   * 436's for a record with no case (a room's summary, a meeting's
   * item, a flow's failures).
   */
  | 'ALREADY_PROPOSED'
  | 'FAILED';

export type ProposeOutcome =
  { ok: true; id: string } | { ok: false; code: ProposeRefusal };

export interface ProposeCaseActionInput {
  accountId: string;
  /** The agent's key (a catalogue-style name). */
  agent: string;
  tool: string;
  args: unknown;
  caseId: string;
  /** Why: free text from the agent; redacted and clipped before storing. */
  reason: string;
  /**
   * The person the agent chose (bank_pack: the case's coordinator, else
   * its team leader). Still checked here as a live staff member of the
   * workspace, at least an agent; without it the case's agent, else its
   * coordinator.
   */
  assignee?: string;
}

/**
 * Who decides a case proposal: the case's agent, else its coordinator
 * (auth user ids on `cases`), each only while they can write the case: a
 * live staff member of the workspace (not deactivated, not a bank guest,
 * as the change checker counts people) and at least an agent, as 161's
 * case_role requires (a viewer could neither read the proposal nor run
 * it). 431's case_task_create_titled gives the task to the approver when
 * the case's agent can no longer write it. An agent that names the
 * person (`named`) gets that person, on the same live-staff terms.
 */
async function caseAssignee(
  admin: SupabaseClient,
  accountId: string,
  caseId: string,
  named?: string
): Promise<{ ok: true; userId: string } | { ok: false; code: ProposeRefusal }> {
  const { data: kase, error } = await admin
    .from('cases')
    .select('id, account_id, agent_id, coordinator_id')
    .eq('id', caseId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) return { ok: false, code: 'FAILED' };
  const c = kase as {
    account_id?: unknown;
    agent_id?: unknown;
    coordinator_id?: unknown;
  } | null;
  // Tenancy: whatever came back, only this workspace's case counts.
  if (!c || !sameId(c.account_id, accountId))
    return { ok: false, code: 'CASE_NOT_FOUND' };
  const candidates = (
    named !== undefined ? [named] : [c.agent_id, c.coordinator_id]
  ).filter((u): u is string => typeof u === 'string' && u !== '');
  return liveStaff(admin, accountId, candidates);
}

/**
 * The first of `candidates` who is a live staff member of the
 * workspace (not deactivated, not a bank guest) and at least an agent.
 */
async function liveStaff(
  admin: SupabaseClient,
  accountId: string,
  candidates: readonly string[]
): Promise<{ ok: true; userId: string } | { ok: false; code: ProposeRefusal }> {
  if (candidates.length === 0) return { ok: false, code: 'NO_ASSIGNEE' };
  const { data: people, error: peopleError } = await admin
    .from('profiles')
    .select('user_id, account_role')
    .eq('account_id', accountId)
    .in('user_id', [...candidates])
    .is('deactivated_at', null)
    .neq('account_role', 'bank_guest');
  if (peopleError) return { ok: false, code: 'FAILED' };
  const live = new Set(
    ((people ?? []) as Array<{ user_id: unknown; account_role: unknown }>)
      .filter(
        (p) =>
          isAccountRole(p.account_role) && hasMinRole(p.account_role, 'agent')
      )
      .map((p) => String(p.user_id))
  );
  const pick = candidates.find((u) => live.has(u));
  return pick ? { ok: true, userId: pick } : { ok: false, code: 'NO_ASSIGNEE' };
}

/**
 * An agent proposes one case action (service role). Refuses a tool that
 * is not in the catalogue or cannot run in the queue, arguments the case
 * Assistant's parser refuses or that name another case, and a case with
 * no live agent or coordinator. Runs nothing: whatever the tool's trust
 * level, the proposal waits for `decideProposal` + `runApprovedProposal`.
 */
export async function proposeCaseAction(
  admin: SupabaseClient,
  input: ProposeCaseActionInput
): Promise<ProposeOutcome> {
  try {
    const tool = catalogueTool(input.tool);
    if (!tool) return { ok: false, code: 'UNKNOWN_TOOL' };
    // A case action only: a deal room summary is proposeDealRoomSummary's.
    if (!isCaseQueueTool(tool.name))
      return { ok: false, code: 'NOT_EXECUTABLE' };
    if (typeof input.agent !== 'string' || !NAME.test(input.agent))
      return { ok: false, code: 'BAD_AGENT' };
    if (typeof input.caseId !== 'string' || !UUID.test(input.caseId))
      return { ok: false, code: 'BAD_ARGS' };
    const parsed = parseCaseToolArgs(tool.name, input.args);
    if (!parsed || parsed.caseId !== input.caseId)
      return { ok: false, code: 'BAD_ARGS' };
    const args = storedArgs(tool.name, parsed);
    if (!args) return { ok: false, code: 'BAD_NOTE' };
    const reason = storedReason(input.reason);
    if (!reason) return { ok: false, code: 'BAD_REASON' };
    if (
      input.assignee !== undefined &&
      (typeof input.assignee !== 'string' || !UUID.test(input.assignee))
    )
      return { ok: false, code: 'NO_ASSIGNEE' };

    const assignee = await caseAssignee(
      admin,
      input.accountId,
      input.caseId,
      input.assignee
    );
    if (!assignee.ok) return assignee;

    const { data, error } = await admin.rpc('agent_proposal_create', {
      p_account: input.accountId,
      p_agent: input.agent,
      p_tool: tool.name,
      p_args: args,
      p_action_hash: actionHash(tool.name, args),
      // The record the action is on: the case, for every queue tool.
      p_concept: 'case',
      p_record_id: input.caseId,
      p_case_id: input.caseId,
      p_reason: reason,
      p_assignee: assignee.userId,
    });
    if (error) {
      // unique_violation: 431's agent_proposals_one_open index.
      if (error.code === '23505')
        return { ok: false, code: 'ALREADY_PROPOSED' };
      return {
        ok: false,
        code:
          sqlCode(error) === 'AGENT_PROPOSAL_INVALID' ? 'INVALID' : 'FAILED',
      };
    }
    return typeof data === 'string'
      ? { ok: true, id: data }
      : { ok: false, code: 'FAILED' };
  } catch {
    return { ok: false, code: 'FAILED' };
  }
}

export interface ProposeDealRoomSummaryInput {
  accountId: string;
  roomId: string;
  /** New group messages since the last summary (436's count). */
  newMessages: number;
  /** The room's manager 436 chose; still checked as live staff here. */
  assignee: string;
}

/** The deal room summary agent's key (AGENT_KEYS). */
const DEAL_ROOM_SUMMARY_AGENT = 'deal_room_summary';

/**
 * The deal room summary agent proposes one `deal_room_summarise` on a
 * room (service role): `{roomId}` only, on the record `deal_room`, no
 * case, with a reason that holds the count and nothing else. Refuses a
 * room not in the workspace and an assignee who is not live staff. Runs
 * nothing: the proposal waits for `decideProposal` +
 * `runApprovedProposal`.
 */
export async function proposeDealRoomSummary(
  admin: SupabaseClient,
  input: ProposeDealRoomSummaryInput
): Promise<ProposeOutcome> {
  try {
    const args = parseDealRoomSummaryArgs({ roomId: input.roomId });
    if (!args) return { ok: false, code: 'BAD_ARGS' };
    if (!Number.isSafeInteger(input.newMessages) || input.newMessages < 1)
      return { ok: false, code: 'BAD_REASON' };
    if (typeof input.assignee !== 'string' || !UUID.test(input.assignee))
      return { ok: false, code: 'NO_ASSIGNEE' };

    const { data: room, error } = await admin
      .from('deal_rooms')
      .select('id, account_id')
      .eq('id', args.roomId)
      .eq('account_id', input.accountId)
      .maybeSingle();
    if (error) return { ok: false, code: 'FAILED' };
    const r = room as { account_id?: unknown } | null;
    // Tenancy: whatever came back, only this workspace's room counts.
    if (!r || !sameId(r.account_id, input.accountId))
      return { ok: false, code: 'ROOM_NOT_FOUND' };

    const assignee = await liveStaff(admin, input.accountId, [input.assignee]);
    if (!assignee.ok) return assignee;

    const reason = storedReason(
      `Summarise the deal room: ${input.newMessages} new ${input.newMessages === 1 ? 'message' : 'messages'}`
    );
    if (!reason) return { ok: false, code: 'BAD_REASON' };

    const { data, error: createError } = await admin.rpc(
      'agent_proposal_create',
      {
        p_account: input.accountId,
        p_agent: DEAL_ROOM_SUMMARY_AGENT,
        p_tool: DEAL_ROOM_SUMMARY_TOOL,
        p_args: args,
        p_action_hash: actionHash(DEAL_ROOM_SUMMARY_TOOL, args),
        p_concept: 'deal_room',
        p_record_id: args.roomId,
        p_case_id: null,
        p_reason: reason,
        p_assignee: assignee.userId,
      }
    );
    if (createError) {
      // unique_violation: 436's agent_proposals_one_open_record index
      // (the room's summary is already open: no case, so not 431's).
      if (createError.code === '23505')
        return { ok: false, code: 'ALREADY_PROPOSED' };
      return {
        ok: false,
        code:
          sqlCode(createError) === 'AGENT_PROPOSAL_INVALID'
            ? 'INVALID'
            : 'FAILED',
      };
    }
    return typeof data === 'string'
      ? { ok: true, id: data }
      : { ok: false, code: 'FAILED' };
  } catch {
    return { ok: false, code: 'FAILED' };
  }
}

/** Phase 4a's agents' keys (AGENT_KEYS once 452 adds them). */
const MEETING_TASKS_AGENT = 'meeting_tasks';
const FLOW_FAILURES_AGENT = 'flow_failures';

/**
 * One proposal on a record with no case (service role), after its
 * caller checked the record and the arguments: the assignee checked as
 * live staff, at least an agent; 436's open-record index (23505) is
 * ALREADY_PROPOSED.
 */
async function createRecordProposal(
  admin: SupabaseClient,
  p: {
    accountId: string;
    agent: string;
    tool: AgentTaskTool;
    args: object;
    concept: string;
    recordId: string;
    reason: string;
    assignee: string;
  }
): Promise<ProposeOutcome> {
  const assignee = await liveStaff(admin, p.accountId, [p.assignee]);
  if (!assignee.ok) return assignee;
  const reason = storedReason(p.reason);
  if (!reason) return { ok: false, code: 'BAD_REASON' };
  const { data, error } = await admin.rpc('agent_proposal_create', {
    p_account: p.accountId,
    p_agent: p.agent,
    p_tool: p.tool,
    p_args: p.args,
    p_action_hash: actionHash(p.tool, p.args),
    p_concept: p.concept,
    p_record_id: p.recordId,
    p_case_id: null,
    p_reason: reason,
    p_assignee: assignee.userId,
  });
  if (error) {
    // unique_violation: 436's agent_proposals_one_open_record index.
    if (error.code === '23505') return { ok: false, code: 'ALREADY_PROPOSED' };
    return {
      ok: false,
      code: sqlCode(error) === 'AGENT_PROPOSAL_INVALID' ? 'INVALID' : 'FAILED',
    };
  }
  return typeof data === 'string'
    ? { ok: true, id: data }
    : { ok: false, code: 'FAILED' };
}

/**
 * Is the record in the workspace (service role)? Tenancy: whatever came
 * back, only this workspace's row counts.
 */
function inWorkspace(
  read: { data: unknown; error: unknown },
  accountId: string
): boolean | 'error' {
  if (read.error) return 'error';
  return sameId(
    (read.data as { account_id?: unknown } | null)?.account_id,
    accountId
  );
}

export interface ProposeMeetingTaskInput {
  accountId: string;
  /** The note taker session (`notetaker_sessions.id`). */
  sessionId: string;
  /** The action item's index in the notes: 0 ≤ i < MEETING_ITEMS_MAX. */
  itemIndex: number;
  /** How many action items the notes hold (for the reason). */
  itemCount: number;
  /** When the meeting ended (`ended_at`), for the reason's date. */
  endedAt: string;
  /** The session's requested_by; still checked as live staff here. */
  assignee: string;
}

/**
 * The meeting_tasks agent proposes one `meeting_action_task` (service
 * role): `{sessionId, itemIndex}` only, on the record `meeting` (the
 * session's id), no case, with a reason that holds the item's number,
 * the count and the meeting's date, never words from the notes. Refuses
 * a session not in the workspace and an assignee who is not live staff.
 * Runs nothing: the proposal waits for `decideProposal` +
 * `runApprovedProposal`.
 */
export async function proposeMeetingTask(
  admin: SupabaseClient,
  input: ProposeMeetingTaskInput
): Promise<ProposeOutcome> {
  try {
    const args = parseMeetingTaskArgs({
      sessionId: input.sessionId,
      itemIndex: input.itemIndex,
    });
    if (!args) return { ok: false, code: 'BAD_ARGS' };
    const day = typeof input.endedAt === 'string' ? dayOf(input.endedAt) : null;
    if (
      !Number.isSafeInteger(input.itemCount) ||
      input.itemCount <= args.itemIndex ||
      !day
    )
      return { ok: false, code: 'BAD_REASON' };
    if (typeof input.assignee !== 'string' || !UUID.test(input.assignee))
      return { ok: false, code: 'NO_ASSIGNEE' };

    const found = inWorkspace(
      await admin
        .from('notetaker_sessions')
        .select('id, account_id')
        .eq('id', args.sessionId)
        .eq('account_id', input.accountId)
        .maybeSingle(),
      input.accountId
    );
    if (found === 'error') return { ok: false, code: 'FAILED' };
    if (!found) return { ok: false, code: 'SESSION_NOT_FOUND' };

    return await createRecordProposal(admin, {
      accountId: input.accountId,
      agent: MEETING_TASKS_AGENT,
      tool: MEETING_TASK_TOOL,
      args,
      concept: MEETING_TASK_CONCEPT,
      recordId: args.sessionId,
      reason: `Action item ${args.itemIndex + 1} of ${input.itemCount} from the meeting on ${day}`,
      assignee: input.assignee,
    });
  } catch {
    return { ok: false, code: 'FAILED' };
  }
}

export interface ProposeFlowFailureInput {
  accountId: string;
  flowId: string;
  /** The first failure counted, exactly as `toISOString` writes it. */
  since: string;
  /** Failed runs since then (452's count). */
  failedRuns: number;
  /** The flow's owner, else an owner/admin; still checked as live staff here. */
  assignee: string;
}

/**
 * The flow_failures agent proposes one `flow_failure_task` (service
 * role): `{flowId, since}` only, on the record `flow`, no case, with a
 * reason that holds the count and the date, never the flow's name.
 * Refuses a flow not in the workspace and an assignee who is not live
 * staff. Runs nothing: the proposal waits for `decideProposal` +
 * `runApprovedProposal`.
 */
export async function proposeFlowFailure(
  admin: SupabaseClient,
  input: ProposeFlowFailureInput
): Promise<ProposeOutcome> {
  try {
    const args = parseFlowFailureArgs({
      flowId: input.flowId,
      since: input.since,
    });
    if (!args) return { ok: false, code: 'BAD_ARGS' };
    const day = dayOf(args.since);
    if (!Number.isSafeInteger(input.failedRuns) || input.failedRuns < 1 || !day)
      return { ok: false, code: 'BAD_REASON' };
    if (typeof input.assignee !== 'string' || !UUID.test(input.assignee))
      return { ok: false, code: 'NO_ASSIGNEE' };

    const found = inWorkspace(
      await admin
        .from('flows')
        .select('id, account_id')
        .eq('id', args.flowId)
        .eq('account_id', input.accountId)
        .maybeSingle(),
      input.accountId
    );
    if (found === 'error') return { ok: false, code: 'FAILED' };
    if (!found) return { ok: false, code: 'FLOW_NOT_FOUND' };

    const n = input.failedRuns;
    return await createRecordProposal(admin, {
      accountId: input.accountId,
      agent: FLOW_FAILURES_AGENT,
      tool: FLOW_FAILURE_TOOL,
      args,
      concept: FLOW_FAILURE_CONCEPT,
      recordId: args.flowId,
      reason: `The flow failed ${n} ${n === 1 ? 'time' : 'times'} since ${day}`,
      assignee: input.assignee,
    });
  } catch {
    return { ok: false, code: 'FAILED' };
  }
}

// ---------- decide ----------

export type DecideRefusal =
  | 'AGENT_PROPOSAL_INVALID'
  | 'AGENT_PROPOSAL_NOT_ALLOWED'
  | 'AGENT_PROPOSAL_DECIDED'
  | 'AGENT_PROPOSAL_EXPIRED'
  | 'AGENT_TRUST_SUGGEST'
  | 'FAILED';

const DECIDE_REFUSALS: ReadonlySet<string> = new Set<DecideRefusal>([
  'AGENT_PROPOSAL_INVALID',
  'AGENT_PROPOSAL_NOT_ALLOWED',
  'AGENT_PROPOSAL_DECIDED',
  'AGENT_PROPOSAL_EXPIRED',
  'AGENT_TRUST_SUGGEST',
]);

export type DecideOutcome =
  | { ok: true; status: 'approved' | 'rejected' }
  | { ok: false; code: DecideRefusal };

/** The signed-in person approves or rejects (agent_proposal_decide). */
export async function decideProposal(
  userClient: SupabaseClient,
  id: string,
  approve: boolean
): Promise<DecideOutcome> {
  if (typeof id !== 'string' || !UUID.test(id) || typeof approve !== 'boolean')
    return { ok: false, code: 'AGENT_PROPOSAL_INVALID' };
  try {
    const { data, error } = await userClient.rpc('agent_proposal_decide', {
      p_id: id,
      p_approve: approve,
    });
    if (error) {
      const code = sqlCode(error);
      return {
        ok: false,
        code:
          code && DECIDE_REFUSALS.has(code)
            ? (code as DecideRefusal)
            : 'FAILED',
      };
    }
    return data === 'approved' || data === 'rejected'
      ? { ok: true, status: data }
      : { ok: false, code: 'FAILED' };
  } catch {
    return { ok: false, code: 'FAILED' };
  }
}

// ---------- run ----------

/**
 * Nothing ran. The proposal is unchanged (a retry may succeed), except
 * UNAVAILABLE after the claim: a run that broke there may have reached
 * the handler, so the proposal never runs again: it stays 'running'
 * until the sweep ends it an hour later as failed, RUN_LOST (437).
 */
export type RunRefusal =
  | 'NOT_FOUND'
  | 'NOT_APPROVED'
  | 'NOT_DECIDER'
  | 'NOT_EXECUTABLE'
  | 'TRUST_SUGGEST'
  | 'GATE_REFUSED'
  | 'UNAVAILABLE';

export type RunOutcome =
  | {
      status: 'executed';
      /** The row the action produced, when there is one. */
      result: { table: string; id: string } | null;
      /** false: the action ran but agent_proposal_mark failed (logged). */
      recorded: boolean;
    }
  | {
      /** Marked failed: the arguments, the hash or the handler refused. */
      status: 'failed';
      errorCode: string;
      recorded: boolean;
    }
  | {
      status: 'refused';
      code: RunRefusal;
      /** The gate's reason for GATE_REFUSED (e.g. RATE_LIMITED). */
      reason?: string;
    };

export interface RunApprovedProposalInput {
  userClient: SupabaseClient;
  admin: SupabaseClient;
  userId: string;
  /** The caller's ACTIVE workspace. */
  accountId: string;
  proposalId: string;
  /** Work after the response (Next's `after`). */
  defer: (fn: () => Promise<void>) => void;
  /** The gate's parts (tests pass a fake rate limiter). */
  deps?: Parameters<typeof createCaseAssistRouter>[2];
}

/** The case Assistant handlers' error codes (`CaseAssistErrorCode`). */
const CASE_HANDLER_ERRORS: ReadonlySet<string> = new Set(
  CASE_ASSIST_ERROR_CODES
);
/** The deal room summary handler's (`DealRoomSummaryErrorCode`). */
const ROOM_HANDLER_ERRORS: ReadonlySet<string> = new Set(
  DEAL_ROOM_SUMMARY_ERROR_CODES
);

/** Phase 4a's task handlers' (`AgentTaskErrorCode`). */
const TASK_HANDLER_ERRORS: ReadonlySet<string> = new Set(
  AGENT_TASK_ERROR_CODES
);

/** A handler's own code, upper case; anything else is 'FAILED'. */
const errorCodeOf = (
  tool: QueueTool,
  res: Extract<RouterResult, { status: 'error' }>
) =>
  (tool === DEAL_ROOM_SUMMARY_TOOL
    ? ROOM_HANDLER_ERRORS
    : isAgentTaskTool(tool)
      ? TASK_HANDLER_ERRORS
      : CASE_HANDLER_ERRORS
  ).has(res.message)
    ? res.message.toUpperCase()
    : 'FAILED';

/** Where each queue tool's handler reports the row it produced. */
const RESULT_ROW: Record<QueueTool, { table: string; key: string }> = {
  case_add_note: { table: 'case_notes', key: 'noteId' },
  case_move_stage: { table: 'case_stage_history', key: 'historyId' },
  case_task_create: { table: 'case_tasks', key: 'taskId' },
  case_file_build: { table: 'case_file_builds', key: 'buildId' },
  deal_room_summarise: { table: 'internal_messages', key: 'messageId' },
  meeting_action_task: { table: 'tasks', key: 'taskId' },
  flow_failure_task: { table: 'tasks', key: 'taskId' },
};

/** The row a queue handler produced, from its return value. */
function resultRow(
  tool: QueueTool,
  result: unknown
): { table: string; id: string } | null {
  const where = RESULT_ROW[tool];
  const id = ((result ?? {}) as Record<string, unknown>)[where.key];
  if (typeof id !== 'string' && typeof id !== 'number') return null;
  const s = String(id);
  if (s === '' || s === 'undefined' || s === 'null' || s.length > 200)
    return null;
  return { table: where.table, id: s };
}

/**
 * Claim an approved proposal (agent_proposal_claim: approved -> running
 * in one statement). true only for the one call that moved it. 'suggest':
 * the tool was lowered to suggest after the approval, so the claim
 * refused it (AGENT_TRUST_SUGGEST) and the proposal stays 'approved'.
 */
async function claim(
  admin: SupabaseClient,
  id: string
): Promise<'claimed' | 'taken' | 'suggest' | 'error'> {
  const { data, error } = await admin.rpc('agent_proposal_claim', { p_id: id });
  if (error)
    return sqlCode(error) === 'AGENT_TRUST_SUGGEST' ? 'suggest' : 'error';
  return data === true ? 'claimed' : 'taken';
}

/**
 * Give a claimed proposal back (running -> approved) after the gate
 * refused before the handler ran, so the decider can try again.
 */
async function release(admin: SupabaseClient, id: string): Promise<void> {
  try {
    const { error } = await admin.rpc('agent_proposal_release', { p_id: id });
    if (error)
      console.error(
        `[agent-work] proposal ${id}: not released:`,
        sqlCode(error) ?? error.code ?? 'error'
      );
  } catch {
    console.error(`[agent-work] proposal ${id}: not released`);
  }
}

/**
 * Cancel the pending action a refused run held (the gate's own
 * `cancelPending`: pending -> denied with a 'DENY:<reason>' audit row),
 * so it never lingers as confirmable or holds one of the approver's
 * pending slots. Best effort: a failure is logged and the row expires.
 */
async function cancelHold(
  gate: ConfirmationGate,
  pendingId: string,
  reason: 'NO_NONCE' | 'CONFIRM_REFUSED'
): Promise<void> {
  try {
    await gate.cancelPending(pendingId, reason);
  } catch {
    console.error(`[agent-work] pending ${pendingId}: not cancelled`);
  }
}

async function mark(
  admin: SupabaseClient,
  id: string,
  status: 'executed' | 'failed',
  errorCode: string | null,
  row: { table: string; id: string } | null
): Promise<boolean> {
  try {
    const { error } = await admin.rpc('agent_proposal_mark', {
      p_id: id,
      p_status: status,
      p_error_code: errorCode,
      p_result_table: row?.table ?? null,
      p_result_id: row?.id ?? null,
    });
    if (error) {
      console.error(
        `[agent-work] proposal ${id}: not marked ${status}:`,
        sqlCode(error) ?? error.code ?? 'error'
      );
      return false;
    }
    return true;
  } catch {
    console.error(`[agent-work] proposal ${id}: not marked ${status}`);
    return false;
  }
}

interface ProposalRow {
  id: string;
  account_id: unknown;
  tool: unknown;
  args: unknown;
  action_hash: unknown;
  concept: unknown;
  record_id: unknown;
  case_id: unknown;
  status: unknown;
  decided_by: unknown;
}

/**
 * The router, context and arguments a stored proposal runs with, by
 * tool, or null when its stored arguments do not name its record: a
 * case action through the case Assistant's registry and handlers, on
 * its case; a deal room summary through its own, on its room (concept
 * `deal_room`, no case), with the approver's own client; phase 4a's task
 * tools through theirs, on the session (concept `meeting`) or the flow
 * (concept `flow`), no case, with the approver's own client.
 */
function prepareRun(
  input: RunApprovedProposalInput,
  p: ProposalRow,
  tool: QueueTool
): {
  assist: ReturnType<typeof createCaseAssistRouter>;
  ctx: ReturnType<typeof caseAssistContext>;
  args: unknown;
  runConfirmed: (pendingId: string) => Promise<RouterResult>;
} | null {
  const { admin, userClient, userId, accountId } = input;
  const runId = `agent-work:${p.id}`;
  if (tool === DEAL_ROOM_SUMMARY_TOOL) {
    const args = parseDealRoomSummaryArgs(p.args);
    if (
      !args ||
      p.concept !== 'deal_room' ||
      p.case_id !== null ||
      !sameId(p.record_id, args.roomId)
    )
      return null;
    const assist = createDealRoomSummaryRouter(
      admin,
      dealRoomSummaryHandlers({
        accountId,
        userId,
        roomId: args.roomId,
        userClient,
        admin,
      }),
      input.deps
    );
    const ctx = dealRoomSummaryContext({ userId, accountId, runId });
    return {
      assist,
      ctx,
      args,
      runConfirmed: (pendingId) =>
        runConfirmedDealRoomSummary(assist, ctx, { tool, args, pendingId }),
    };
  }
  if (isAgentTaskTool(tool)) {
    const args = parseAgentTaskArgs(tool, p.args);
    const concept =
      tool === MEETING_TASK_TOOL ? MEETING_TASK_CONCEPT : FLOW_FAILURE_CONCEPT;
    if (
      !args ||
      p.concept !== concept ||
      p.case_id !== null ||
      !sameId(p.record_id, recordIdOf(tool, args))
    )
      return null;
    const assist = createAgentTaskRouter(
      admin,
      agentTaskHandlers({
        accountId,
        userId,
        recordId: recordIdOf(tool, args),
        userClient,
        admin,
      }),
      input.deps
    );
    const ctx = agentTaskContext({ userId, accountId, runId });
    return {
      assist,
      ctx,
      args,
      runConfirmed: (pendingId) =>
        runConfirmedAgentTask(assist, ctx, { tool, args, pendingId }),
    };
  }
  const caseId = typeof p.case_id === 'string' ? p.case_id : null;
  const args = parseCaseToolArgs(tool, p.args);
  if (!caseId || !args || args.caseId !== caseId) return null;
  const assist = createCaseAssistRouter(
    admin,
    caseAssistHandlers({ accountId, userId, caseId, defer: input.defer }),
    input.deps
  );
  const ctx = caseAssistContext({ userId, accountId, runId });
  return {
    assist,
    ctx,
    args,
    runConfirmed: (pendingId) =>
      runConfirmedCaseAction(assist, ctx, { tool, args, pendingId }),
  };
}

/**
 * Run a proposal the caller approved, as the caller, through the gate.
 * Loads it through the caller's client (RLS), then refuses unless it is
 * 'approved', decided by the caller and in their active workspace. Then
 * claims it (approved -> running): a claim that fails (another run got
 * there first) is NOT_APPROVED and nothing runs. A stored {tool, args}
 * that no longer hashes to action_hash, or that the parser refuses, is
 * marked failed and nothing runs. A gate refusal before the handler ran
 * gives the claim back (running -> approved), after cancelling any
 * pending action it held. A hold that answers anything but a refusal or
 * a pending action (the handler ran unconfirmed) is never given back:
 * 'ok' is marked executed (no row), 'error' failed UNEXPECTED_RUN.
 */
export async function runApprovedProposal(
  input: RunApprovedProposalInput
): Promise<RunOutcome> {
  const { userClient, admin, userId, accountId, proposalId } = input;
  if (typeof proposalId !== 'string' || !UUID.test(proposalId))
    return { status: 'refused', code: 'NOT_FOUND' };
  try {
    const { data, error } = await userClient
      .from('agent_proposals')
      .select(
        'id, account_id, tool, args, action_hash, concept, record_id, case_id, status, decided_by'
      )
      .eq('id', proposalId)
      .maybeSingle();
    if (error) return { status: 'refused', code: 'UNAVAILABLE' };
    const p = data as ProposalRow | null;
    if (!p || !sameId(p.account_id, accountId))
      return { status: 'refused', code: 'NOT_FOUND' };
    if (p.status !== 'approved')
      return { status: 'refused', code: 'NOT_APPROVED' };
    if (!sameId(p.decided_by, userId))
      return { status: 'refused', code: 'NOT_DECIDER' };
    const tool = p.tool;
    if (!isQueueTool(tool))
      return { status: 'refused', code: 'NOT_EXECUTABLE' };

    // Claimed before anything is held or run: of two runs, one goes on.
    const claimed = await claim(admin, p.id);
    if (claimed === 'error') return { status: 'refused', code: 'UNAVAILABLE' };
    if (claimed === 'suggest')
      return { status: 'refused', code: 'TRUST_SUGGEST' };
    if (claimed === 'taken') return { status: 'refused', code: 'NOT_APPROVED' };

    // The exact action the person approved, before anything is held or run.
    if (actionHash(tool, p.args) !== p.action_hash) {
      return {
        status: 'failed',
        errorCode: 'HASH_MISMATCH',
        recorded: await mark(admin, p.id, 'failed', 'HASH_MISMATCH', null),
      };
    }
    const run = prepareRun(input, p, tool);
    if (!run) {
      return {
        status: 'failed',
        errorCode: 'BAD_ARGS',
        recorded: await mark(admin, p.id, 'failed', 'BAD_ARGS', null),
      };
    }
    const { assist, ctx, args } = run;

    // 1. Held: the gate records a pending action; nothing runs.
    const held = await assist.router.execute(ctx, { tool, args });
    if (held.status === 'denied') {
      // Refused before anything was held or run: give the claim back.
      await release(admin, p.id);
      return { status: 'refused', code: 'GATE_REFUSED', reason: held.reason };
    }
    if (held.status !== 'needs_confirmation') {
      // The gate holds every supervised WRITE, so an answer of 'ok' or
      // 'error' means the handler ran without a confirm: a broken layer.
      // It may have changed the case, so it is never released (never
      // runs again) and its outcome is recorded as it is.
      console.error(
        `[agent-work] proposal ${p.id}: the hold ran the action (${held.status})`
      );
      if (held.status === 'ok')
        return {
          status: 'executed',
          result: null,
          recorded: await mark(admin, p.id, 'executed', null, null),
        };
      return {
        status: 'failed',
        errorCode: 'UNEXPECTED_RUN',
        recorded: await mark(admin, p.id, 'failed', 'UNEXPECTED_RUN', null),
      };
    }
    const gate = new ConfirmationGate(admin);
    const nonce = assist.nonces.get(held.pendingId);
    if (!nonce) {
      await cancelHold(gate, held.pendingId, 'NO_NONCE');
      await release(admin, p.id);
      return { status: 'refused', code: 'GATE_REFUSED', reason: 'NOT_HELD' };
    }

    // 2. Confirmed by the approver: the HumanOrigin is minted from their
    //    session here, exactly as POST /api/assist/pending/[id] does.
    const confirmed = await gate.confirm(
      humanOriginFromChannel({
        userId,
        workspaceId: accountId,
        channel: 'dashboard',
      }),
      held.pendingId,
      nonce
    );
    if (!confirmed.ok) {
      await cancelHold(gate, held.pendingId, 'CONFIRM_REFUSED');
      await release(admin, p.id);
      return {
        status: 'refused',
        code: 'GATE_REFUSED',
        reason: confirmed.reason,
      };
    }

    // 3. Run with the pending id: the gate consumes it (same person,
    //    workspace, tool and argument hash, once) before the handler runs.
    const res = await run.runConfirmed(held.pendingId);
    if (res.status === 'ok') {
      const row = resultRow(tool, res.result);
      return {
        status: 'executed',
        result: row,
        recorded: await mark(admin, p.id, 'executed', null, row),
      };
    }
    if (res.status === 'error') {
      const code = errorCodeOf(tool, res);
      return {
        status: 'failed',
        errorCode: code,
        recorded: await mark(admin, p.id, 'failed', code, null),
      };
    }
    // Denied at the consume, before the handler ran.
    await release(admin, p.id);
    return {
      status: 'refused',
      code: 'GATE_REFUSED',
      reason: res.status === 'denied' ? res.reason : 'NOT_RUN',
    };
  } catch {
    return { status: 'refused', code: 'UNAVAILABLE' };
  }
}

// ---------- trust ----------

export type TrustRead =
  | { ok: true; level: TrustLevel }
  | { ok: false; code: 'UNKNOWN_TOOL' | 'FAILED' };

/** A tool's level in a workspace (agent_tool_trust_level; 'ask' when unset). */
export async function trustLevel(
  client: SupabaseClient,
  accountId: string,
  tool: string
): Promise<TrustRead> {
  if (!catalogueTool(tool)) return { ok: false, code: 'UNKNOWN_TOOL' };
  try {
    const { data, error } = await client.rpc('agent_tool_trust_level', {
      p_account: accountId,
      p_tool: tool,
    });
    if (error || !isTrustLevel(data)) return { ok: false, code: 'FAILED' };
    return { ok: true, level: data };
  } catch {
    return { ok: false, code: 'FAILED' };
  }
}

export type SetTrustOutcome =
  | { ok: true; tool: string; level: TrustLevel; setAt: string }
  | { ok: false; code: TrustRefusal | 'UNKNOWN_TOOL' | 'FAILED' };

const TRUST_REFUSALS: ReadonlySet<string> = new Set<TrustRefusal>([
  'AGENT_TRUST_INVALID',
  'AGENT_TRUST_ROLE',
  'AGENT_TRUST_NEVER_AUTO',
  'AGENT_TRUST_TRACK_RECORD',
]);

/** The signed-in person sets a tool's level (agent_tool_trust_set). */
export async function setTrust(
  userClient: SupabaseClient,
  tool: string,
  level: TrustLevel
): Promise<SetTrustOutcome> {
  if (!catalogueTool(tool)) return { ok: false, code: 'UNKNOWN_TOOL' };
  if (!isTrustLevel(level)) return { ok: false, code: 'AGENT_TRUST_INVALID' };
  try {
    const { data, error } = await userClient.rpc('agent_tool_trust_set', {
      p_tool: tool,
      p_level: level,
    });
    if (error) {
      const code = sqlCode(error);
      return {
        ok: false,
        code:
          code && TRUST_REFUSALS.has(code) ? (code as TrustRefusal) : 'FAILED',
      };
    }
    const row = (data ?? {}) as {
      tool?: unknown;
      level?: unknown;
      set_at?: unknown;
    };
    return isTrustLevel(row.level) && typeof row.tool === 'string'
      ? {
          ok: true,
          tool: row.tool,
          level: row.level,
          setAt: String(row.set_at),
        }
      : { ok: false, code: 'FAILED' };
  } catch {
    return { ok: false, code: 'FAILED' };
  }
}

// ---------- expiry ----------

/**
 * The automations cron's sweep (service role): proposals past expiry, and
 * runs cut off before their outcome was marked (437: RUN_LOST after an
 * hour). How many it ended. Throws on error.
 */
export async function expireProposals(admin: SupabaseClient): Promise<number> {
  const { data, error } = await admin.rpc('agent_proposal_expire');
  if (error) throw new Error('agent_proposal_expire failed');
  return typeof data === 'number' ? data : 0;
}
