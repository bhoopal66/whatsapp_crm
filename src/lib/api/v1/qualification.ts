// ============================================================
// A deal's qualification checklist in the public API (migration 478),
// parsed and shaped without I/O.
//
// GET answers all six criteria in order, a criterion not yet assessed
// with status null. PATCH takes the criteria to change:
//   { "budget": { "status": "yes", "note": "…" }, "need": null }
// null clears a criterion back to not assessed. A note left out keeps
// the one stored; `"note": null` clears it.
// ============================================================

import {
  QUALIFICATION_CRITERIA,
  QUALIFICATION_NOTE_MAX,
  QUALIFICATION_STATUSES,
  isQualificationCriterion,
  isQualificationStatus,
  type QualificationCriterion,
  type QualificationStatus,
} from '@/lib/pipelines/qualification';
import type { ApiPerson, People } from './deals';

export const QUALIFICATION_COLUMNS =
  'criterion, status, note, updated_by, updated_at';

export interface ApiQualification {
  criterion: QualificationCriterion;
  /** null: not assessed yet. */
  status: QualificationStatus | null;
  note: string | null;
  /** Who set it; null when it came through the API or is not set. */
  updated_by: ApiPerson | null;
  updated_at: string | null;
}

type Row = Record<string, unknown>;

/** All six criteria, in order, from the rows stored. */
export function serializeQualification(
  rows: readonly Row[],
  people: People
): ApiQualification[] {
  const byCriterion = new Map(rows.map((r) => [r.criterion, r]));
  return QUALIFICATION_CRITERIA.map((criterion) => {
    const r = byCriterion.get(criterion);
    const status = r && isQualificationStatus(r.status) ? r.status : null;
    const by =
      r && typeof r.updated_by === 'string' && r.updated_by
        ? r.updated_by
        : null;
    return {
      criterion,
      status,
      note: status && typeof r?.note === 'string' && r.note ? r.note : null,
      updated_by: by
        ? { user_id: by, name: people.nameOfUser.get(by) ?? null }
        : null,
      updated_at: status ? ((r?.updated_at as string) ?? null) : null,
    };
  });
}

export type QualificationChange =
  | { criterion: QualificationCriterion; clear: true }
  | {
      criterion: QualificationCriterion;
      clear: false;
      status: QualificationStatus;
      /** undefined: keep the stored note. */
      note: string | null | undefined;
    };

/** The body of PATCH /api/v1/deals/{id}/qualification. */
export function parseQualificationPatch(
  body: unknown
):
  | { ok: true; changes: QualificationChange[] }
  | { ok: false; message: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return { ok: false, message: 'The body must be a JSON object' };
  const changes: QualificationChange[] = [];
  for (const [key, value] of Object.entries(body as Row)) {
    if (!isQualificationCriterion(key))
      return {
        ok: false,
        message: `'${key}' is not a criterion: use ${QUALIFICATION_CRITERIA.join(', ')}`,
      };
    if (value === null) {
      changes.push({ criterion: key, clear: true });
      continue;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value))
      return {
        ok: false,
        message: `'${key}' must be { status, note? } or null`,
      };
    const v = value as Row;
    const extra = Object.keys(v).find((k) => k !== 'status' && k !== 'note');
    if (extra)
      return { ok: false, message: `'${key}.${extra}' is not a field` };
    if (!isQualificationStatus(v.status))
      return {
        ok: false,
        message: `'${key}.status' must be ${QUALIFICATION_STATUSES.join(', ')}`,
      };
    let note: string | null | undefined = v.note === null ? null : undefined;
    if (v.note !== undefined && v.note !== null) {
      if (typeof v.note !== 'string' || v.note.length > QUALIFICATION_NOTE_MAX)
        return {
          ok: false,
          message: `'${key}.note' must be text of at most ${QUALIFICATION_NOTE_MAX} characters, or null`,
        };
      note = v.note.trim() || null;
    }
    changes.push({ criterion: key, clear: false, status: v.status, note });
  }
  if (changes.length === 0) return { ok: false, message: 'Nothing to change' };
  return { ok: true, changes };
}
