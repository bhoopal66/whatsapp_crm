/**
 * The case number of migration 356: `NEW-YY-NNNNN` while a case has no
 * submission yet, `SUB-YY-NNNNN` once the submission app attached it.
 * The running number NNNNN never changes, so a case is followed from new
 * to submitted by it. The database builds the number (the
 * `cases_ref_number` trigger); this only reads it.
 *
 * The desk number (`TC-YY-NNNNN-BBB`) and its caption codes are a
 * different thing and are untouched (`lib/desk/case-number.ts`).
 */

export type CaseRefStatus = 'new' | 'submitted';

export interface ParsedCaseRef {
  status: CaseRefStatus;
  /** Two digits, as written. */
  year: string;
  seq: number;
}

const REF = /^(NEW|SUB)-([0-9]{2})-([0-9]{5,})$/;
/** What a person may type to find a case: with or without the prefix. */
const QUERY = /^(?:(NEW|SUB)[-\s]?)?([0-9]{2})[-\s]([0-9]{1,9})$/i;

/** A stored number, or null when it is not one (never thrown). */
export function parseCaseRef(
  ref: string | null | undefined
): ParsedCaseRef | null {
  const m = REF.exec((ref ?? '').trim());
  if (!m) return null;
  return {
    status: m[1] === 'SUB' ? 'submitted' : 'new',
    year: m[2],
    seq: Number(m[3]),
  };
}

/**
 * Whose number a link means: each workspace counts its own cases, so 26-482
 * alone names one in every workspace. Six characters of the account's id.
 */
export function workspaceMark(accountId: string): string {
  return accountId.slice(0, 6).toLowerCase();
}

/** 'new' / 'submitted' from the number, or null for a case without one. */
export function caseRefStatus(
  ref: string | null | undefined
): CaseRefStatus | null {
  return parseCaseRef(ref)?.status ?? null;
}

/**
 * Whether a typed query names this case's number. The prefix is ignored
 * on purpose: a team member who wrote down NEW-26-00012 still finds the
 * case after it became SUB-26-00012. Leading zeros are optional
 * ("26-12" finds 00012).
 */
export function refMatchesQuery(
  q: string,
  ref: string | null | undefined
): boolean {
  const mine = parseCaseRef(ref);
  if (!mine) return false;
  const m = QUERY.exec(q.trim());
  if (!m) return false;
  return m[2] === mine.year && Number(m[3]) === mine.seq;
}
