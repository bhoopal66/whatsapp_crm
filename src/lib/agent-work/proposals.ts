/**
 * Agent work, phase 1: an agent proposes one exact case action; a person
 * decides it; the approver's own request runs it through the assistant
 * safety gate. Server-only. Every function takes its Supabase clients
 * (the service role `admin`, the signed-in person's `userClient`) so
 * tests pass fakes. docs/agents/agent-work.md, migration 428.
 *
 * No assertAiTransfer here: nothing in this file sends anything to an
 * AI provider. Proposals are written from what an agent already
 * produced, and running one calls the case Assistant's handlers only.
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
 *    acts as the approver (`caseAssistHandlers` scope.userId).
 *  - Nothing here throws to the caller: every path is a typed outcome.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { actionHash } from '@/lib/assist/canonical';
import { ConfirmationGate, humanOriginFromChannel } from '@/lib/assist/confirm';
import type { RouterResult } from '@/lib/assist/router';
import { caseAssistHandlers } from '@/lib/case-assist/handlers';
import {
  caseAssistContext,
  createCaseAssistRouter,
  runConfirmedCaseAction,
} from '@/lib/case-assist/router';
import { parseCaseToolArgs, type CaseToolArgs } from '@/lib/case-assist/tools';
import { redact } from '@/lib/memory/redact';

import { catalogueTool, isQueueTool, type QueueTool } from './catalogue';
import { isTrustLevel, type TrustLevel, type TrustRefusal } from './trust';

/** 428's agent_proposals_reason_check. */
export const REASON_MAX = 280;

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
  | 'NO_ASSIGNEE'
  | 'INVALID'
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
}

/**
 * The reason as stored: the assistants' redactor (`lib/memory/redact`:
 * ID, card, IBAN, account, passport, OTP, phone, e-mail masked), then
 * clipped to REASON_MAX. Text the redactor refuses is never stored.
 */
export function storedReason(reason: unknown): string | null {
  if (typeof reason !== 'string') return null;
  const r = redact(reason.trim());
  if (!r.ok) return null;
  const clipped = [...r.text].slice(0, REASON_MAX).join('').trim();
  return clipped === '' ? null : clipped;
}

/**
 * The arguments as stored. A note (`case_add_note`'s body, at most
 * CASE_ASSIST_NOTE_MAX characters) goes through the same redactor as the
 * reason, so the stored note and the hash the person approves are over
 * the redacted text; a note the redactor refuses, or that redaction
 * pushes past the parser's limits, is never stored (null). A stage move
 * holds only the case id and two stage names.
 */
export function storedArgs(
  tool: QueueTool,
  args: CaseToolArgs[QueueTool]
): CaseToolArgs[QueueTool] | null {
  if (tool !== 'case_add_note' || !('body' in args)) return args;
  const r = redact(args.body);
  if (!r.ok) return null;
  return parseCaseToolArgs(tool, { ...args, body: r.text });
}

/**
 * Who decides a case proposal: the case's agent, else its coordinator
 * (auth user ids on `cases`), each only while a live staff member of the
 * workspace (as change_check_checker and the change checker's bells
 * count people: not deactivated, not a bank guest).
 */
async function caseAssignee(
  admin: SupabaseClient,
  accountId: string,
  caseId: string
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
  const candidates = [c.agent_id, c.coordinator_id].filter(
    (u): u is string => typeof u === 'string' && u !== ''
  );
  if (candidates.length === 0) return { ok: false, code: 'NO_ASSIGNEE' };
  const { data: people, error: peopleError } = await admin
    .from('profiles')
    .select('user_id')
    .eq('account_id', accountId)
    .in('user_id', candidates)
    .is('deactivated_at', null)
    .neq('account_role', 'bank_guest');
  if (peopleError) return { ok: false, code: 'FAILED' };
  const live = new Set(
    ((people ?? []) as Array<{ user_id: unknown }>).map((p) =>
      String(p.user_id)
    )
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
    if (!isQueueTool(tool.name)) return { ok: false, code: 'NOT_EXECUTABLE' };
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

    const assignee = await caseAssignee(admin, input.accountId, input.caseId);
    if (!assignee.ok) return assignee;

    const { data, error } = await admin.rpc('agent_proposal_create', {
      p_account: input.accountId,
      p_agent: input.agent,
      p_tool: tool.name,
      p_args: args,
      p_action_hash: actionHash(tool.name, args),
      // The record the action is on: the case, for both phase-1 tools.
      p_concept: 'case',
      p_record_id: input.caseId,
      p_case_id: input.caseId,
      p_reason: reason,
      p_assignee: assignee.userId,
    });
    if (error)
      return {
        ok: false,
        code:
          sqlCode(error) === 'AGENT_PROPOSAL_INVALID' ? 'INVALID' : 'FAILED',
      };
    return typeof data === 'string'
      ? { ok: true, id: data }
      : { ok: false, code: 'FAILED' };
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
 * the handler, so the proposal stays 'running' and never runs again.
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
const HANDLER_ERRORS = new Set([
  'bad_args',
  'not_found',
  'refused',
  'changed',
  'failed',
]);

const errorCodeOf = (res: Extract<RouterResult, { status: 'error' }>) =>
  HANDLER_ERRORS.has(res.message) ? res.message.toUpperCase() : 'FAILED';

/** The row a phase-1 handler produced, from its return value. */
function resultRow(
  tool: QueueTool,
  result: unknown
): { table: string; id: string } | null {
  const r = (result ?? {}) as { noteId?: unknown; historyId?: unknown };
  const id =
    tool === 'case_add_note'
      ? r.noteId
      : tool === 'case_move_stage'
        ? r.historyId
        : null;
  if (typeof id !== 'string' && typeof id !== 'number') return null;
  const s = String(id);
  if (s === '' || s === 'undefined' || s === 'null' || s.length > 200)
    return null;
  return {
    table: tool === 'case_add_note' ? 'case_notes' : 'case_stage_history',
    id: s,
  };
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
  case_id: unknown;
  status: unknown;
  decided_by: unknown;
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
        'id, account_id, tool, args, action_hash, case_id, status, decided_by'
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
    const caseId = typeof p.case_id === 'string' ? p.case_id : null;
    const args = parseCaseToolArgs(tool, p.args);
    if (!caseId || !args || args.caseId !== caseId) {
      return {
        status: 'failed',
        errorCode: 'BAD_ARGS',
        recorded: await mark(admin, p.id, 'failed', 'BAD_ARGS', null),
      };
    }

    const assist = createCaseAssistRouter(
      admin,
      caseAssistHandlers({ accountId, userId, caseId, defer: input.defer }),
      input.deps
    );
    const ctx = caseAssistContext({
      userId,
      accountId,
      runId: `agent-work:${p.id}`,
    });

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
    const res = await runConfirmedCaseAction(assist, ctx, {
      tool,
      args,
      pendingId: held.pendingId,
    });
    if (res.status === 'ok') {
      const row = resultRow(tool, res.result);
      return {
        status: 'executed',
        result: row,
        recorded: await mark(admin, p.id, 'executed', null, row),
      };
    }
    if (res.status === 'error') {
      const code = errorCodeOf(res);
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

/** The automations cron's sweep (service role): proposals past expiry. Throws on error. */
export async function expireProposals(admin: SupabaseClient): Promise<number> {
  const { data, error } = await admin.rpc('agent_proposal_expire');
  if (error) throw new Error('agent_proposal_expire failed');
  return typeof data === 'number' ? data : 0;
}
