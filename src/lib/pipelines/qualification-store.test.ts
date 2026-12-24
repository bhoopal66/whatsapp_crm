// The checklist's writes: each sends only what the person changed, and a
// write the row rules let touch nothing is never taken for saved.
import { beforeEach, describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  checklistOf,
  clearQualification,
  inTurn,
  loadQualification,
  noteToSave,
  saveQualificationNote,
  saveQualificationStatus,
  withStored,
} from './qualification-store';
import type { QualificationRow } from './qualification';

/** deal_qualification as PostgREST answers for it: a write changes only
 *  the columns it is sent, and a row the policies hide is neither
 *  returned nor touched, without an error. */
const table = {
  rows: new Map<string, QualificationRow>(),
  mayWrite: true,
  seesDeal: true,
  down: false,
  sent: [] as Record<string, unknown>[],
};

type Answer = { data: unknown[] | null; error: { message: string } | null };

const db = {
  from(name: string) {
    let op = 'select';
    let values: Record<string, unknown> = {};
    let criterion = '';
    const run = (): Answer => {
      if (table.down) return { data: null, error: { message: 'offline' } };
      if (name === 'deals')
        return { data: table.seesDeal ? [{ id: 'deal' }] : [], error: null };
      const key = criterion || String(values.criterion);
      const old = table.seesDeal ? table.rows.get(key) : undefined;
      if (op === 'select' && !criterion)
        return { data: [...table.rows.values()], error: null };
      if (op === 'select') return { data: old ? [old] : [], error: null };
      if (op === 'upsert') {
        if (!table.mayWrite)
          return { data: null, error: { message: 'row-level security' } };
        const { status, ...rest } = values as QualificationRow;
        const row = {
          criterion: key,
          status,
          note: 'note' in rest ? rest.note : (old?.note ?? null),
        } as QualificationRow;
        table.rows.set(key, row);
        return { data: [row], error: null };
      }
      if (!old || !table.mayWrite) return { data: [], error: null };
      if (op === 'delete') table.rows.delete(key);
      else table.rows.set(key, { ...old, ...values });
      return { data: [table.rows.get(key) ?? old], error: null };
    };
    const q: Record<string, unknown> = {
      select: () => q,
      eq: (column: string, value: string) => {
        if (column === 'criterion') criterion = value;
        return q;
      },
      then: (done: (a: Answer) => unknown) => Promise.resolve(run()).then(done),
    };
    for (const kind of ['upsert', 'update', 'delete'])
      q[kind] = (v: Record<string, unknown> = {}) => {
        op = kind;
        values = v;
        if (kind !== 'delete') table.sent.push(v);
        return q;
      };
    return q;
  },
} as unknown as SupabaseClient;

const budget = { dealId: 'deal', criterion: 'budget' } as const;
const status = (value: 'yes' | 'no' | 'unknown') =>
  saveQualificationStatus(db, { ...budget, accountId: 'acct', status: value });
const store = (row: Omit<QualificationRow, 'criterion'>) =>
  table.rows.set('budget', { criterion: 'budget', ...row });

beforeEach(() => {
  table.rows.clear();
  table.mayWrite = true;
  table.seesDeal = true;
  table.down = false;
  table.sent = [];
});

describe('a status', () => {
  it('leaves the note alone: a colleague may have written it since the form was opened', async () => {
    store({ status: 'unknown', note: 'Confirmed by the owner' });
    const saved = await status('yes');
    expect(table.sent).toEqual([
      {
        deal_id: 'deal',
        account_id: 'acct',
        criterion: 'budget',
        status: 'yes',
      },
    ]);
    expect(saved).toEqual({
      ok: true,
      stored: {
        criterion: 'budget',
        status: 'yes',
        note: 'Confirmed by the owner',
      },
    });
  });

  it('refused by the row rules is not saved', async () => {
    store({ status: 'no', note: null });
    table.mayWrite = false;
    expect(await status('yes')).toEqual({ ok: false });
    expect(table.rows.get('budget')?.status).toBe('no');
  });
});

describe('a note', () => {
  it('sends no status, so one saved just before it stays', async () => {
    store({ status: 'unknown', note: null });
    await status('yes');
    const saved = await saveQualificationNote(db, {
      ...budget,
      note: '  Salary slip seen ',
    });
    expect(table.sent.at(-1)).toEqual({ note: 'Salary slip seen' });
    expect(saved.stored).toEqual({
      criterion: 'budget',
      status: 'yes',
      note: 'Salary slip seen',
    });
  });

  it('does not bring back a criterion cleared meanwhile, and says so', async () => {
    expect(
      await saveQualificationNote(db, { ...budget, note: 'Late note' })
    ).toEqual({ ok: false, stored: null });
    expect(table.rows.size).toBe(0);
  });

  it('is stored as none when blank, and cut at the limit', async () => {
    store({ status: 'yes', note: 'Old' });
    await saveQualificationNote(db, { ...budget, note: '   ' });
    expect(table.sent.at(-1)).toEqual({ note: null });
    await saveQualificationNote(db, { ...budget, note: 'x'.repeat(301) });
    expect(table.rows.get('budget')?.note).toHaveLength(300);
  });
});

describe('back to not assessed', () => {
  it('takes the row away', async () => {
    store({ status: 'yes', note: 'Seen' });
    expect(await clearQualification(db, budget)).toEqual({
      ok: true,
      stored: null,
    });
    expect(table.rows.size).toBe(0);
  });

  it('is not taken for saved when the row rules let it touch nothing', async () => {
    store({ status: 'yes', note: 'Seen' });
    table.mayWrite = false;
    expect(await clearQualification(db, budget)).toEqual({
      ok: false,
      stored: { criterion: 'budget', status: 'yes', note: 'Seen' },
    });
  });

  it('is done when a colleague cleared it first', async () => {
    expect(await clearQualification(db, budget)).toEqual({
      ok: true,
      stored: null,
    });
  });
});

it('on a deal the person no longer sees nothing is saved, nor called not assessed', async () => {
  store({ status: 'yes', note: 'Seen' });
  table.seesDeal = false;
  for (const saved of [
    await clearQualification(db, budget),
    await saveQualificationNote(db, { ...budget, note: 'x' }),
  ])
    expect(saved).toEqual({ ok: false });
  expect(table.rows.get('budget')?.note).toBe('Seen');
});

it('a request that failed says nothing of what is stored', async () => {
  table.down = true;
  for (const saved of [
    await status('yes'),
    await saveQualificationNote(db, { ...budget, note: 'x' }),
    await clearQualification(db, budget),
  ])
    expect(saved).toEqual({ ok: false });
});

describe('the checklist on screen', () => {
  const opened = checklistOf([
    { criterion: 'budget', status: 'unknown', note: 'Old' },
    { criterion: 'need', status: 'yes', note: null },
    { criterion: 'vibes', status: 'yes', note: 'x' },
    { criterion: 'timeline', status: 'maybe', note: 'x' },
  ]);

  it('is read from the rows it knows', () => {
    expect(opened).toEqual({
      rows: {
        budget: { criterion: 'budget', status: 'unknown', note: 'Old' },
        need: { criterion: 'need', status: 'yes', note: null },
      },
      notes: { budget: 'Old', need: '' },
    });
  });

  const stored = { criterion: 'budget', status: 'yes', note: 'Newer' } as const;
  const typed = (note: string) => ({
    ...opened,
    notes: { ...opened.notes, budget: note },
  });

  it('shows a newer stored note after a status, but never over one being typed', () => {
    expect(withStored(opened, 'budget', stored, 'status').notes.budget).toBe(
      'Newer'
    );
    for (const note of ['Old, and', 'Old ', '']) {
      const after = withStored(typed(note), 'budget', stored, 'status');
      expect(after.notes.budget).toBe(note);
      expect(after.rows.budget).toEqual(stored);
      expect(after.rows.need).toBe(opened.rows.need);
    }
  });

  it('forgets the note of a criterion that was cleared', () => {
    const after = withStored(opened, 'budget', null, 'status');
    expect(after.rows).not.toHaveProperty('budget');
    expect(after.notes).not.toHaveProperty('budget');
  });

  it('a note typed back to what it was, while the new one is on its way, is saved too', () => {
    expect(noteToSave(opened, 'budget')).toBeNull();
    expect(noteToSave(typed('Newer '), 'budget')).toBe('Newer');
    // 'Newer' is on its way, and the field says 'Old' again.
    expect(noteToSave(typed('Old'), 'budget', 'Newer')).toBe('Old');
    expect(noteToSave(typed('Newer'), 'budget', 'Newer')).toBeNull();
    // Its answer arrives before the field is left: the field stays.
    const after = withStored(typed('Old'), 'budget', stored, 'note');
    expect(after.notes.budget).toBe('Old');
    expect(noteToSave(after, 'budget')).toBe('Old');
  });

  it('has no note to save for a criterion that is not assessed', () => {
    expect(noteToSave(checklistOf([]), 'budget')).toBeNull();
  });
});

describe('the saves of one deal', () => {
  const gate = () => {
    let open = () => {};
    const passed = new Promise<void>((resolve) => (open = resolve));
    return { open, passed };
  };

  it('go one after another; one that fails does not stop the next', async () => {
    const log: string[] = [];
    const slow = gate();
    const first = inTurn('deal', async () => {
      await slow.passed;
      log.push('first');
    });
    const second = inTurn('deal', async () => {
      log.push('second');
      throw new Error('broken answer');
    });
    const third = inTurn('deal', async () => log.push('third'));
    await inTurn('another deal', async () => log.push('another deal'));
    expect(log).toEqual(['another deal']);
    slow.open();
    await first;
    await expect(second).rejects.toThrow('broken answer');
    await third;
    expect(log).toEqual(['another deal', 'first', 'second', 'third']);
  });

  it('come before the reading of a form opened again', async () => {
    store({ status: 'no', note: null });
    const slow = gate();
    const save = inTurn('deal', async () => {
      await slow.passed;
      return status('yes');
    });
    const reopened = inTurn('deal', () => loadQualification(db, 'deal'));
    slow.open();
    await save;
    expect(await reopened).toMatchObject({
      rows: { budget: { status: 'yes' } },
    });
  });
});

it('a checklist that could not be read is not an empty one', async () => {
  table.down = true;
  expect(await loadQualification(db, 'deal')).toBe('failed');
});
