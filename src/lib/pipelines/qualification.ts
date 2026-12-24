// ============================================================
// A deal's qualification checklist (migration 478): the criteria, the
// statuses and the note's limit, shared by the deal form and the public
// API so both refuse what the database's CHECKs would.
// ============================================================

/** 478's deal_qualification_criterion_check, in the order the form lists them. */
export const QUALIFICATION_CRITERIA = [
  'budget',
  'authority',
  'need',
  'timeline',
  'eligibility',
  'documents',
] as const;
export type QualificationCriterion = (typeof QUALIFICATION_CRITERIA)[number];

/** 478's deal_qualification_status_check. */
export const QUALIFICATION_STATUSES = ['yes', 'no', 'unknown'] as const;
export type QualificationStatus = (typeof QUALIFICATION_STATUSES)[number];

export const QUALIFICATION_NOTE_MAX = 300;

export function isQualificationCriterion(
  v: unknown
): v is QualificationCriterion {
  return (QUALIFICATION_CRITERIA as readonly unknown[]).includes(v);
}

export function isQualificationStatus(v: unknown): v is QualificationStatus {
  return (QUALIFICATION_STATUSES as readonly unknown[]).includes(v);
}

export type QualificationRow = {
  criterion: QualificationCriterion;
  status: QualificationStatus;
  note: string | null;
};

/** How many of the criteria are a yes, out of all six: "4/6". */
export function qualificationScore(rows: readonly { status: string }[]): {
  yes: number;
  of: number;
} {
  return {
    yes: rows.filter((r) => r.status === 'yes').length,
    of: QUALIFICATION_CRITERIA.length,
  };
}
