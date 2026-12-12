/**
 * Case management types (module 018c, migration 122). Names mirror the
 * SQL: stages, outcomes and priorities are 122's CHECK lists; refusals
 * are the HINTs its functions raise.
 */

/** A role on one case, resolved live by `case_role` (never stored). */
export type CaseRole =
  'super_admin' | 'admin' | 'team_lead' | 'coordinator' | 'agent';

export const CASE_ROLES: readonly CaseRole[] = [
  'super_admin',
  'admin',
  'team_lead',
  'coordinator',
  'agent',
];

/**
 * 423's case_stage_is_final (and `cases_closed_when_final`): a case at one
 * of these is closed. Approved is open since 423 (the owner, 2026-12-12),
 * bar a legacy approval closed there before it: read `closedAt`, not the
 * stage, to tell whether a case is closed. access.test.ts reads 423.
 */
export const FINAL_STAGES: readonly string[] = [
  'Funded',
  'Unfunded',
  'Declined',
  'Withdrawn',
  'Closed',
];
/**
 * 423's case_outcome_for_stage: the outcome closing at a stage sets.
 * Funded is the win, so its outcome is Approved; Closed keeps the
 * previous one. access.test.ts reads 423.
 */
export const STAGE_OUTCOMES: Readonly<Record<string, string>> = {
  Funded: 'Approved',
  Unfunded: 'Unfunded',
  Declined: 'Declined',
  Withdrawn: 'Withdrawn',
};
/** The stages that set an outcome: the keys of STAGE_OUTCOMES (423). */
export const OUTCOME_STAGES: readonly string[] = Object.keys(STAGE_OUTCOMES);

export type CasePriority = 'low' | 'normal' | 'high' | 'urgent';
export const PRIORITIES: readonly CasePriority[] = [
  'low',
  'normal',
  'high',
  'urgent',
];

export interface Case {
  id: string;
  accountId: string;
  /** NULL while the case is a lead (130): no group, no conversation. */
  groupId: string | null;
  /** 130: a lead (no submission group yet). */
  isLead: boolean;
  /** From the submission group (read by join, never copied); NULL for a lead. */
  submissionRef: string | null;
  /**
   * The submission tracker's status word for word (the group's
   * submission_status); NULL for a lead or before the tracker sends one.
   */
  submissionStatus: string | null;
  /** 130's cases.contact_id; NULL once the contact is deleted. */
  contactId: string | null;
  /** 130: where the lead came from (free text, at most 200). */
  leadSource: string | null;
  /** 141: the customer the submission tracker sent, else the contact's name. */
  contactName: string | null;
  /** The linked CRM contact's own name. */
  contactOwnName: string | null;
  bankCode: string | null;
  bankName: string | null;
  product: string | null;
  /** AED, decimal string ("1500.00"); NULL until the submission sends it. */
  amount: string | null;
  agentId: string;
  coordinatorId: string | null;
  stage: string;
  priority: CasePriority;
  dueAt: Date | null;
  slaState: string | null;
  openedAt: Date;
  closedAt: Date | null;
  outcome: string | null;
  groupEndedAt: Date | null;
  /** 134: https link to the case in Compass; NULL when not synced. */
  externalUrl: string | null;
  /** 134: when Compass last changed the case. */
  externalChangedAt: Date | null;
  /** 220: 'TC-YY-NNNNN-BBB' for a desk case, else NULL. */
  caseNumber: string | null;
  /** 356: NEW-YY-NNNNN before submission, SUB-YY-NNNNN after. */
  refNumber: string | null;
  /** 356: when the submission first attached; NULL for a new case. */
  submittedAt: Date | null;
}

export interface StageChange {
  id: string;
  fromStage: string | null;
  toStage: string;
  outcome: string | null;
  /** NULL: the v1 API (`actorRole` 'api'). */
  actorId: string | null;
  actorRole: string;
  changedAt: Date;
}

export interface Reassignment {
  id: string;
  field: 'agent' | 'coordinator';
  fromUser: string | null;
  toUser: string;
  /** NULL for an automation rule's reassignment (migration 187). */
  actorId: string | null;
  actorRole: string;
  changedAt: Date;
}

export interface DetailChange {
  id: string;
  field: 'bank_code' | 'product' | 'amount' | 'priority' | 'due_at';
  fromValue: string | null;
  toValue: string | null;
  actorId: string | null;
  actorRole: string;
  changedAt: Date;
}

export interface CaseHistory {
  stages: StageChange[];
  reassignments: Reassignment[];
  details: DetailChange[];
}

export interface CaseAuditRow {
  id: string;
  caseId: string;
  viewerId: string;
  viewerRole: string;
  viewedAt: Date;
}

export interface CaseBank {
  accountId: string;
  code: string;
  name: string;
}

/** The HINTs 122-124's functions raise; anything else is a CaseStoreError. */
export const CASE_REFUSALS = [
  'CASE_NOT_FOUND',
  'NOT_ALLOWED',
  'STAGE_NOT_CONFIGURED',
  'OUTCOME_INVALID',
  'OUTCOME_STAGE_MISMATCH',
  'CASE_CLOSED',
  'FINAL_STAGE',
  'ASSIGNEE_INVALID',
  'LIMIT_INVALID',
  'BANK_STAGES_FIRST_FINAL',
  'BANK_STAGES_MISSING_FINAL',
  'BANK_STAGES_FINAL_SPELLING',
  'GROUP_NOT_FOUND',
  'NO_AGENT',
  'BANK_UNKNOWN',
  'STAGE_NOT_IN_LIST',
  'STAGE_IN_USE',
  'PRIORITY_INVALID',
  'DUE_INVALID',
  // 123 (tasks, documents, notes) and 124 (SLA, bank contacts).
  'TEMPLATE_NOT_FOUND',
  'TASK_NOT_FOUND',
  'OWNER_INVALID',
  'STATUS_INVALID',
  'DOC_NOT_REQUIRED',
  'FILE_REF_INVALID',
  'FILE_REF_REQUIRED',
  'NOTE_EMPTY',
  'NOTE_TOO_LONG',
  'NOW_REQUIRED',
  'TIMER_INVALID',
  'ACTION_INVALID',
  'SLA_NOT_CONFIGURED',
  'EVENT_INVALID',
  'CONTACT_INCOMPLETE',
  'TEXT_TOO_LONG',
  // 130 (leads).
  'LEAD_INVALID',
  'LEAD_EXISTS',
  'CASE_EXISTS',
  'PRESUB_REENTRY',
  'SUBMISSION_REQUIRED',
  'PRESUB_STAGES_REQUIRED',
  'PRESUB_STAGES_CONFLICT',
  // 134 (Compass sync): the lock and the setting.
  'MANAGED_EXTERNALLY',
  'SETTING_INVALID',
  // 151 (Compass status -> stage map).
  'STATUS_FINAL',
  'STAGE_NOT_ALLOWED',
  // 186 (case macros); ACTION_INVALID is 124's code, reused.
  'NAME_INVALID',
  'MACRO_NOT_FOUND',
  // 297 (a document request goes out once); its DETAIL is { by, at }.
  'REQUESTED_RECENTLY',
  // 309 (the stage list is not the one the screen had loaded).
  'STAGES_CHANGED',
] as const;
export type CaseRefusal = (typeof CASE_REFUSALS)[number];

/**
 * Why a group end did or did not happen. ENDED: endNow ended the group.
 * ALREADY_ENDED: the group was found already ended (recorded on the case).
 * NO_DEPS: no ender wired (no claim taken). NO_GROUP: the case has no
 * group row. NOT_DUE: endNow ended nothing and the group is not ENDED.
 * END_FAILED: a step threw. CLAIM_HELD: another call holds a fresh claim.
 * NOT_FINAL: the case is not at a final stage. All but ENDED /
 * ALREADY_ENDED / CLAIM_HELD leave the claim free for a retry.
 */
export type GroupEndReason =
  | 'ENDED'
  | 'ALREADY_ENDED'
  | 'NO_DEPS'
  | 'NO_GROUP'
  | 'NOT_DUE'
  | 'END_FAILED'
  | 'CLAIM_HELD'
  | 'NOT_FINAL';
