// ============================================================
// The writes of a deal's qualification checklist on the deal form
// (migration 478), as the signed-in person. Each sends only what the
// person changed, and answers what is stored for the criterion now:
//   - a status never carries the note on screen: read when the form was
//     opened, it would replace a colleague's newer one;
//   - a note never carries a status: saved while a new status is still
//     on its way, it would put the old one back;
//   - a row the policies hide is no error to Postgres, only no row: a
//     write that touched nothing is looked at, never taken for saved.
// And what the screen does with the answers, which come later than the
// person types.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import {
  QUALIFICATION_NOTE_MAX,
  isQualificationCriterion,
  isQualificationStatus,
  type QualificationCriterion,
  type QualificationRow,
  type QualificationStatus,
} from './qualification';

export const QUALIFICATION_ROW_COLUMNS = 'criterion, status, note';

/** `stored`: the criterion's row now, null when there is none, undefined
 *  when that cannot be said. */
export type QualificationSave = {
  ok: boolean;
  stored?: QualificationRow | null;
};

type Target = { dealId: string; criterion: QualificationCriterion };

/** What is stored for a criterion a write did not touch. No row to see
 *  means none only while the deal itself is in this person's sight. */
async function readStored(
  db: SupabaseClient,
  { dealId, criterion }: Target
): Promise<QualificationRow | null | undefined> {
  const { data, error } = await db
    .from('deal_qualification')
    .select(QUALIFICATION_ROW_COLUMNS)
    .eq('deal_id', dealId)
    .eq('criterion', criterion);
  if (error) return undefined;
  if (data?.[0]) return data[0] as unknown as QualificationRow;
  const { data: deal } = await db.from('deals').select('id').eq('id', dealId);
  return deal?.length ? null : undefined;
}

export async function saveQualificationStatus(
  db: SupabaseClient,
  target: Target & { accountId: string; status: QualificationStatus }
): Promise<QualificationSave> {
  // A refusal by the row rules is an error here, not an empty answer.
  const { data } = await db
    .from('deal_qualification')
    .upsert(
      {
        deal_id: target.dealId,
        account_id: target.accountId,
        criterion: target.criterion,
        status: target.status,
      },
      { onConflict: 'deal_id,criterion' }
    )
    .select(QUALIFICATION_ROW_COLUMNS);
  const row = data?.[0] as unknown as QualificationRow | undefined;
  return row ? { ok: true, stored: row } : { ok: false };
}

export async function saveQualificationNote(
  db: SupabaseClient,
  target: Target & { note: string }
): Promise<QualificationSave> {
  const { data, error } = await db
    .from('deal_qualification')
    .update({
      note: target.note.trim().slice(0, QUALIFICATION_NOTE_MAX) || null,
    })
    .eq('deal_id', target.dealId)
    .eq('criterion', target.criterion)
    .select(QUALIFICATION_ROW_COLUMNS);
  if (error) return { ok: false };
  const row = data?.[0] as unknown as QualificationRow | undefined;
  return row
    ? { ok: true, stored: row }
    : { ok: false, stored: await readStored(db, target) };
}

/** Back to "not assessed": the row goes, its note with it. */
export async function clearQualification(
  db: SupabaseClient,
  target: Target
): Promise<QualificationSave> {
  const { data, error } = await db
    .from('deal_qualification')
    .delete()
    .eq('deal_id', target.dealId)
    .eq('criterion', target.criterion)
    .select('criterion');
  if (error) return { ok: false };
  if (data?.length) return { ok: true, stored: null };
  // Nothing was touched: done all the same when a colleague cleared it
  // first.
  const stored = await readStored(db, target);
  return { ok: stored === null, stored };
}

const turns = new Map<string, Promise<unknown>>();

/**
 * The saves of one deal, one after another in the order they were made.
 * Kept per deal and not per form: a form closed and opened again reads
 * the checklist after the saves still waiting, and saves after them.
 */
export function inTurn<T>(dealId: string, job: () => Promise<T>): Promise<T> {
  const before = turns.get(dealId) ?? Promise.resolve();
  const mine = before.then(job, job);
  turns.set(dealId, mine);
  const leave = () => {
    if (turns.get(dealId) === mine) turns.delete(dealId);
  };
  mine.then(leave, leave);
  return mine;
}

/** The checklist on screen: the stored rows, and each note as typed. */
export type QualificationChecklist = {
  rows: Partial<Record<QualificationCriterion, QualificationRow>>;
  notes: Partial<Record<QualificationCriterion, string>>;
};

export async function loadQualification(
  db: SupabaseClient,
  dealId: string
): Promise<QualificationChecklist | 'failed'> {
  const { data } = await db
    .from('deal_qualification')
    .select(QUALIFICATION_ROW_COLUMNS)
    .eq('deal_id', dealId);
  return data ? checklistOf(data) : 'failed';
}

export function checklistOf(
  data: readonly { criterion: unknown; status: unknown; note: unknown }[]
): QualificationChecklist {
  const list: QualificationChecklist = { rows: {}, notes: {} };
  for (const { criterion, status, note } of data)
    if (isQualificationCriterion(criterion) && isQualificationStatus(status)) {
      const text = typeof note === 'string' ? note : null;
      list.rows[criterion] = { criterion, status, note: text };
      list.notes[criterion] = text ?? '';
    }
  return list;
}

/**
 * The checklist with what is stored for one criterion now. After its note
 * was saved the field stays as it is: the person may have typed on since,
 * or back to what it was. After its status was saved, a field nobody
 * touched shows the stored note. A criterion that is not assessed any
 * more has no note to keep.
 */
export function withStored(
  list: QualificationChecklist,
  criterion: QualificationCriterion,
  stored: QualificationRow | null,
  saved: 'status' | 'note'
): QualificationChecklist {
  const rows = { ...list.rows };
  const notes = { ...list.notes };
  if (!stored) {
    delete rows[criterion];
    delete notes[criterion];
    return { rows, notes };
  }
  const touched = (notes[criterion] ?? '') !== (rows[criterion]?.note ?? '');
  if (saved === 'status' && !touched) notes[criterion] = stored.note ?? '';
  rows[criterion] = stored;
  return { rows, notes };
}

/**
 * The note to save when its field is left, or null when it says nothing
 * new. `sent` is the last one still on its way: the stored one is older
 * than that, so typing back to it is a change too.
 */
export function noteToSave(
  list: QualificationChecklist,
  criterion: QualificationCriterion,
  sent?: string
): string | null {
  const row = list.rows[criterion];
  if (!row) return null;
  const typed = (list.notes[criterion] ?? '').trim();
  return typed === (sent ?? row.note ?? '') ? null : typed;
}
