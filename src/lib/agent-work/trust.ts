/**
 * Agent work: how far an agent tool is trusted, per tool and workspace.
 * TS mirror of migration 428 (`agent_tool_trust`, `agent_tool_never_auto`,
 * `agent_trust_raise_rule`, `agent_tool_trust_set`); `trust.test.ts`
 * reads the migration and fails when the two drift. The database
 * decides; this is for the screens and the API's early answer.
 * docs/agents/agent-work.md.
 */

import { hasMinRole, type AccountRole } from '@/lib/auth/roles';

/** 428's agent_tool_trust_level_check, lowest first. */
export const TRUST_LEVELS = ['suggest', 'ask', 'auto'] as const;
export type TrustLevel = (typeof TRUST_LEVELS)[number];

/** A tool with no row in agent_tool_trust. */
export const DEFAULT_TRUST: TrustLevel = 'ask';

/** agent_trust_raise_rule(): what raising a tool to 'auto' needs. */
export const RAISE_RULE = {
  minDecided: 20,
  minApprovedRatio: 0.95,
  windowDays: 90,
} as const;

/**
 * agent_tool_never_auto(), sorted: the assistant registry's DANGEROUS
 * defaults (`DEFAULT_TOOL_RISKS`) plus `send_message`. Never 'auto'.
 */
export const NEVER_AUTO: readonly string[] = [
  'bulk_send',
  'change_role',
  'delete_contact',
  'end_group',
  'export_contacts',
  'send_message',
];

/** 428's tool name CHECK. */
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * The statuses agent_tool_trust_set counts, as its two FILTERs list
 * them (trust.test.ts compares): a settled outcome is decided (rejected,
 * executed, failed), and approved when it ran (executed, failed: a
 * failed run was still approved by a person). An approval that has not
 * run yet (approved, running) or never ran (expired) counts neither way.
 */
export const RAISE_DECIDED_STATUSES = [
  'rejected',
  'executed',
  'failed',
] as const;
export const RAISE_APPROVED_STATUSES = ['executed', 'failed'] as const;

/**
 * A tool's proposals over the last `RAISE_RULE.windowDays` in one
 * workspace, counted over RAISE_DECIDED_STATUSES (decided) and
 * RAISE_APPROVED_STATUSES (approved).
 */
export interface TrustRecord {
  decided: number;
  approved: number;
}

export type TrustRefusal =
  | 'AGENT_TRUST_INVALID'
  | 'AGENT_TRUST_ROLE'
  | 'AGENT_TRUST_NEVER_AUTO'
  | 'AGENT_TRUST_TRACK_RECORD';

export type TrustDecision = { ok: true } | { ok: false; code: TrustRefusal };

export function isTrustLevel(v: unknown): v is TrustLevel {
  return (TRUST_LEVELS as readonly unknown[]).includes(v);
}

/** Does the record meet the raise rule? */
export function meetsRaiseRule(record: TrustRecord): boolean {
  return (
    record.decided >= RAISE_RULE.minDecided &&
    record.approved / record.decided >= RAISE_RULE.minApprovedRatio
  );
}

/**
 * May a person of `role` set `tool` to `to`? Mirrors
 * agent_tool_trust_set, refusal for refusal and in its order: a bad name
 * or level, then a role below admin, then (for 'auto' only) a never-auto
 * tool, then a record short of the raise rule. Lowering ('ask',
 * 'suggest') needs nothing more than the role. The current level does
 * not matter: setting 'auto' again checks the record again.
 */
export function canSetTrust(
  role: AccountRole,
  tool: string,
  to: TrustLevel,
  record: TrustRecord
): TrustDecision {
  if (!TOOL_NAME.test(tool) || !isTrustLevel(to))
    return { ok: false, code: 'AGENT_TRUST_INVALID' };
  if (!hasMinRole(role, 'admin'))
    return { ok: false, code: 'AGENT_TRUST_ROLE' };
  if (to === 'auto') {
    if (NEVER_AUTO.includes(tool))
      return { ok: false, code: 'AGENT_TRUST_NEVER_AUTO' };
    if (!meetsRaiseRule(record))
      return { ok: false, code: 'AGENT_TRUST_TRACK_RECORD' };
  }
  return { ok: true };
}
