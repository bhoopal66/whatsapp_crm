/**
 * Agent work: what the screens show, as pure functions (the action in
 * words, the time left, a tool's effective level, its track record and
 * why 'Do it and report' is or is not on offer). The database decides
 * every write; these only shape what the API answers and the screens
 * say. docs/agents/agent-work.md.
 */
import type { AccountRole } from '@/lib/auth/roles';

import {
  canSetTrust,
  DEFAULT_TRUST,
  isTrustLevel,
  NEVER_AUTO,
  RAISE_APPROVED_STATUSES,
  RAISE_DECIDED_STATUSES,
  RAISE_RULE,
  type TrustLevel,
  type TrustRecord,
} from './trust';

/** A proposal's statuses (428's agent_proposals_status_check). */
export const PROPOSAL_STATUSES = [
  'proposed',
  'approved',
  'running',
  'rejected',
  'expired',
  'executed',
  'failed',
] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

/** The list's two views: proposals for me, and (team leader up) my team's. */
export type ProposalScope = 'mine' | 'team';

export function parseScope(raw: string | null): ProposalScope | null {
  if (raw === null || raw === '' || raw === 'mine') return 'mine';
  return raw === 'team' ? 'team' : null;
}

/** How long a decided proposal stays on the list. */
export const RECENT_DAYS = 7;
/** The most rows the list answers. */
export const LIST_MAX = 100;

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

/** The ISO time `days` before `now`. */
export function daysBefore(now: Date, days: number): string {
  return new Date(now.getTime() - days * DAY_MS).toISOString();
}

// ---------- the action in words ----------

/** What a proposal would do, for a sentence; never more than its args. */
export type ProposalAction =
  | { kind: 'move_stage'; from: string; to: string }
  | { kind: 'add_note'; note: string }
  | { kind: 'create_task'; title: string; dueAt: string | null }
  | { kind: 'build_file' }
  | { kind: 'summarise_room'; roomId: string }
  | { kind: 'other' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const text = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : null;

/**
 * The action a proposal's {tool, args} describes. A shape the queue
 * tools do not have reads as 'other' (the screen says "an action").
 */
export function proposalAction(tool: unknown, args: unknown): ProposalAction {
  const a = (args && typeof args === 'object' ? args : {}) as Record<
    string,
    unknown
  >;
  if (tool === 'case_move_stage') {
    const from = text(a.from);
    const to = text(a.to);
    if (from && to) return { kind: 'move_stage', from, to };
  }
  if (tool === 'case_add_note') {
    const note = text(a.body);
    if (note) return { kind: 'add_note', note };
  }
  if (tool === 'case_task_create') {
    const title = text(a.title);
    const due = text(a.dueAt);
    if (title)
      return {
        kind: 'create_task',
        title,
        dueAt: due && Number.isFinite(Date.parse(due)) ? due : null,
      };
  }
  if (tool === 'case_file_build' && text(a.caseId))
    return { kind: 'build_file' };
  // The room id only, for the record link: never more than its args.
  if (
    tool === 'deal_room_summarise' &&
    typeof a.roomId === 'string' &&
    UUID.test(a.roomId)
  )
    return { kind: 'summarise_room', roomId: a.roomId.toLowerCase() };
  return { kind: 'other' };
}

/**
 * Where a proposal's record opens: its case, else (a deal room summary,
 * no case) the room's screen; null when there is nothing to open. The
 * screen decides who may see it (RLS), this only builds the link.
 */
export function proposalHref(p: {
  case_id: string | null;
  action: ProposalAction;
}): string | null {
  if (p.case_id) return `/cases/${p.case_id}`;
  if (p.action.kind === 'summarise_room')
    return `/chat/rooms/${p.action.roomId}`;
  return null;
}

// ---------- why it could not be done ----------

/**
 * Every code a failed run can store on a proposal (`error_code`): the
 * case Assistant handlers' (`CASE_ASSIST_ERROR_CODES`, upper case), the
 * deal room summary's (`DEAL_ROOM_SUMMARY_ERROR_CODES`, upper case),
 * `runApprovedProposal`'s own and 437's RUN_LOST (a run cut off). Each has its words under
 * `AgentWork.failures` in every catalogue (view.test.ts compares).
 */
export const FAILURE_CODES = [
  'BAD_ARGS',
  'NOT_FOUND',
  'REFUSED',
  'CHANGED',
  'FAILED',
  'HASH_MISMATCH',
  'UNEXPECTED_RUN',
  'NOT_ALLOWED',
  'CASE_CLOSED',
  'FILE_NOT_READY',
  'READY_CHECK_FAILED',
  'BUILD_INVALID',
  'BUILD_STALE',
  'BUILD_TOO_LARGE',
  'FORM_NOT_FLATTENED',
  'FILE_INTEGRITY',
  'ROOM_NOT_FOUND',
  'ROOM_CLOSED',
  'NOT_ROOM_MANAGER',
  'NOTHING_NEW',
  'MASKING_FAILED',
  'AI_OFF',
  'AI_FAILED',
  'SUMMARY_FAILED',
  'RUN_LOST',
] as const;
export type FailureCode = (typeof FAILURE_CODES)[number];

/** The code whose words the screen shows: one it has no words for is 'FAILED'. */
export function failureCode(code: string | null | undefined): FailureCode {
  return (FAILURE_CODES as readonly unknown[]).includes(code)
    ? (code as FailureCode)
    : 'FAILED';
}

// ---------- time left ----------

export type TimeLeft =
  { unit: 'expired' } | { unit: 'days' | 'hours' | 'minutes'; n: number };

/**
 * How long an open proposal has before it expires, in its largest whole
 * unit (rounded down; under a minute is 1 minute). A bad time is expired.
 */
export function timeLeft(expiresAt: string, now: Date): TimeLeft {
  const ms = Date.parse(expiresAt) - now.getTime();
  if (!Number.isFinite(ms) || ms <= 0) return { unit: 'expired' };
  if (ms >= DAY_MS) return { unit: 'days', n: Math.floor(ms / DAY_MS) };
  if (ms >= HOUR_MS) return { unit: 'hours', n: Math.floor(ms / HOUR_MS) };
  return { unit: 'minutes', n: Math.max(1, Math.floor(ms / MINUTE_MS)) };
}

// ---------- trust ----------

/**
 * A tool's level as agent_tool_trust_level reads it: a missing row is
 * DEFAULT_TRUST, and a never-auto tool is never 'auto' whatever is stored.
 */
export function effectiveLevel(tool: string, stored: unknown): TrustLevel {
  if (!isTrustLevel(stored)) return DEFAULT_TRUST;
  return stored === 'auto' && NEVER_AUTO.includes(tool) ? 'ask' : stored;
}

/** An approve button is offered unless the tool is 'suggest' (428 refuses it). */
export function canApproveAt(level: TrustLevel): boolean {
  return level !== 'suggest';
}

/**
 * What an approved proposal the approver's run did not finish offers
 * them: Run again ('run') while its tool may still run, or nothing but a
 * "suggestion only" note ('suggest') once the tool was lowered to
 * suggest (the claim would refuse it, TRUST_SUGGEST); null for anyone
 * else's or any other status.
 */
export function runAgainState(p: {
  status: string;
  decidedByMe: boolean;
  canApprove: boolean;
}): 'run' | 'suggest' | null {
  if (p.status !== 'approved' || !p.decidedByMe) return null;
  return p.canApprove ? 'run' : 'suggest';
}

/** The statuses agent_tool_trust_set counts as decided, and as approved. */
const DECIDED: ReadonlySet<string> = new Set(RAISE_DECIDED_STATUSES);
const APPROVED: ReadonlySet<string> = new Set(RAISE_APPROVED_STATUSES);

/**
 * One tool's track record from its proposals, as agent_tool_trust_set
 * counts it: a settled outcome (rejected, executed, failed) decided by a
 * person within RAISE_RULE.windowDays of `now`.
 */
export function trackRecords(
  rows: readonly { tool: unknown; status: unknown; decided_at: unknown }[],
  now: Date
): Map<string, TrustRecord> {
  const since = now.getTime() - RAISE_RULE.windowDays * DAY_MS;
  const out = new Map<string, TrustRecord>();
  for (const r of rows) {
    if (typeof r.tool !== 'string' || typeof r.status !== 'string') continue;
    if (!DECIDED.has(r.status)) continue;
    const at =
      typeof r.decided_at === 'string' ? Date.parse(r.decided_at) : NaN;
    if (!Number.isFinite(at) || at < since) continue;
    const rec = out.get(r.tool) ?? { decided: 0, approved: 0 };
    rec.decided += 1;
    if (APPROVED.has(r.status)) rec.approved += 1;
    out.set(r.tool, rec);
  }
  return out;
}

/** approved / decided, or null with nothing decided. */
export function approvedRatio(record: TrustRecord): number | null {
  return record.decided > 0 ? record.approved / record.decided : null;
}

/**
 * Why 'Do it and report' is or is not on offer for a tool, for an admin
 * (canSetTrust's answer for 'auto'): 'never' (a tool that always waits
 * for a person), 'track_record' (with what is still missing), or null
 * when it may be raised.
 */
export type RaiseBlock =
  | { why: 'never' }
  | {
      why: 'track_record';
      /** Decided proposals still needed (0 when there are enough). */
      needDecided: number;
      /** The approval rate is below the rule's. */
      rateTooLow: boolean;
    }
  | { why: 'role' };

export function raiseBlock(
  role: AccountRole,
  tool: string,
  record: TrustRecord
): RaiseBlock | null {
  const d = canSetTrust(role, tool, 'auto', record);
  if (d.ok) return null;
  switch (d.code) {
    case 'AGENT_TRUST_NEVER_AUTO':
      return { why: 'never' };
    case 'AGENT_TRUST_TRACK_RECORD': {
      const ratio = approvedRatio(record);
      return {
        why: 'track_record',
        needDecided: Math.max(0, RAISE_RULE.minDecided - record.decided),
        rateTooLow: ratio !== null && ratio < RAISE_RULE.minApprovedRatio,
      };
    }
    default:
      return { why: 'role' };
  }
}

/** A ratio as a whole percentage (rounded down, so 94.9% never reads 95%). */
export function percent(ratio: number | null): number | null {
  return ratio === null ? null : Math.floor(ratio * 100 + 1e-9);
}

/** An agent key ('case_agent') as words ('Case agent'). */
export function agentLabel(agent: string): string {
  const words = agent.replace(/_/g, ' ').trim();
  return words === '' ? agent : words[0].toUpperCase() + words.slice(1);
}
