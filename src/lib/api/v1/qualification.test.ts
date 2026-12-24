import { describe, expect, it } from 'vitest';

import {
  parseQualificationPatch,
  serializeQualification,
} from './qualification';

const people = {
  userOfProfile: new Map(),
  nameOfUser: new Map([['u1', 'Omar Agent']]),
};

describe('serializeQualification', () => {
  it('answers all six criteria in order, the unset ones as null', () => {
    const out = serializeQualification(
      [
        {
          criterion: 'need',
          status: 'yes',
          note: 'Payroll account',
          updated_by: 'u1',
          updated_at: 't',
        },
        {
          criterion: 'budget',
          status: 'no',
          note: null,
          updated_by: null,
          updated_at: 't2',
        },
      ],
      people
    );
    expect(out.map((q) => q.criterion)).toEqual([
      'budget',
      'authority',
      'need',
      'timeline',
      'eligibility',
      'documents',
    ]);
    expect(out[0]).toEqual({
      criterion: 'budget',
      status: 'no',
      note: null,
      updated_by: null,
      updated_at: 't2',
    });
    expect(out[1]).toEqual({
      criterion: 'authority',
      status: null,
      note: null,
      updated_by: null,
      updated_at: null,
    });
    expect(out[2].updated_by).toEqual({ user_id: 'u1', name: 'Omar Agent' });
  });
});

describe('parseQualificationPatch', () => {
  it('sets, trims and clears', () => {
    expect(
      parseQualificationPatch({
        budget: { status: 'yes', note: ' Salary AED 25k ' },
        need: null,
        timeline: { status: 'unknown' },
      })
    ).toEqual({
      ok: true,
      changes: [
        {
          criterion: 'budget',
          clear: false,
          status: 'yes',
          note: 'Salary AED 25k',
        },
        { criterion: 'need', clear: true },
        {
          criterion: 'timeline',
          clear: false,
          status: 'unknown',
          note: undefined,
        },
      ],
    });
  });
  it('keeps the note when it is left out, clears it on null', () => {
    const r = parseQualificationPatch({
      budget: { status: 'yes' },
      need: { status: 'no', note: null },
    });
    expect(r.ok && r.changes.map((c) => (c.clear ? 'clear' : c.note))).toEqual([
      undefined,
      null,
    ]);
  });
  it('refuses what the database would', () => {
    const msg = (b: unknown) => {
      const r = parseQualificationPatch(b);
      return r.ok ? null : r.message;
    };
    expect(msg({ vibes: { status: 'yes' } })).toMatch(/not a criterion/);
    expect(msg({ budget: { status: 'maybe' } })).toMatch(/'budget.status'/);
    expect(msg({ budget: { status: 'yes', note: 'x'.repeat(301) } })).toMatch(
      /'budget.note'/
    );
    expect(msg({ budget: { status: 'yes', by: 'me' } })).toBe(
      "'budget.by' is not a field"
    );
    expect(msg({ budget: 'yes' })).toMatch(/must be/);
    expect(msg({})).toBe('Nothing to change');
    expect(msg([])).toBe('The body must be a JSON object');
  });
});
