// ============================================================
// A deal's change history in the public API (migration 452), read
// without I/O. The route reads the rows; this shapes them.
//
// Each change names its field and its old and new values: a stage as
// { id, name } (name null when the stage has since been deleted), a
// status or close date as text, a value as a number. changed_by is the
// person who made the change, or null when it came from the API, an
// automation or the system.
// ============================================================

import type { ApiPerson, People } from './deals';

export const DEAL_HISTORY_COLUMNS =
  'id, field, from_value, to_value, changed_by, changed_at';

/** At most this many changes per read, oldest first. */
export const DEAL_HISTORY_LIMIT = 500;

export const DEAL_HISTORY_FIELDS = [
  'stage',
  'status',
  'close_date',
  'value',
] as const;
export type DealHistoryField = (typeof DEAL_HISTORY_FIELDS)[number];

export type ApiStageRef = { id: string; name: string | null };
type FieldValue = string | number | ApiStageRef | null;

export interface ApiDealChange {
  field: DealHistoryField;
  from: FieldValue;
  to: FieldValue;
  changed_at: string;
  changed_by: ApiPerson | null;
}

type Row = Record<string, unknown>;

const text = (v: unknown): string | null =>
  typeof v === 'string' && v !== '' ? v : null;

function value(
  field: DealHistoryField,
  raw: unknown,
  stageNames: ReadonlyMap<string, string>
): FieldValue {
  const v = text(raw);
  if (v === null) return null;
  if (field === 'stage') return { id: v, name: stageNames.get(v) ?? null };
  if (field === 'value') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return v;
}

/** The stage ids a set of rows names, to look their names up once. */
export function historyStageIds(rows: readonly Row[]): string[] {
  const ids = new Set<string>();
  for (const r of rows) {
    if (r.field !== 'stage') continue;
    for (const v of [r.from_value, r.to_value]) {
      const id = text(v);
      if (id) ids.add(id);
    }
  }
  return [...ids];
}

/** Rows in the shape the API answers; a row with an unknown field is
 *  left out rather than guessed at. */
export function serializeDealHistory(
  rows: readonly Row[],
  stageNames: ReadonlyMap<string, string>,
  people: People
): ApiDealChange[] {
  const out: ApiDealChange[] = [];
  for (const r of rows) {
    const field = r.field as DealHistoryField;
    if (!(DEAL_HISTORY_FIELDS as readonly string[]).includes(field)) continue;
    const by = text(r.changed_by);
    out.push({
      field,
      from: value(field, r.from_value, stageNames),
      to: value(field, r.to_value, stageNames),
      changed_at: r.changed_at as string,
      changed_by: by
        ? { user_id: by, name: people.nameOfUser.get(by) ?? null }
        : null,
    });
  }
  return out;
}
