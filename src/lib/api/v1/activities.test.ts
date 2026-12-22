import { describe, expect, it } from 'vitest';

import { parseActivityCreate, serializeActivity } from './activities';
import type { People } from './deals';

const NOW = Date.parse('2026-12-20T10:00:00Z');
const D = '11111111-1111-4111-8111-111111111111';
const C = '22222222-2222-4222-8222-222222222222';
const U = '33333333-3333-4333-8333-333333333333';

const body = {
  kind: 'meeting',
  occurred_at: '2026-12-20T13:00:00+04:00',
  title: 'Met at the branch',
  summary: 'Brought the trade licence',
  deal_id: D,
};

describe('parseActivityCreate', () => {
  it('takes a full body, the time as UTC', () => {
    const r = parseActivityCreate(body, NOW);
    expect(r).toEqual({
      ok: true,
      activity: {
        kind: 'meeting',
        occurred_at: '2026-12-20T09:00:00.000Z',
        title: 'Met at the branch',
        summary: 'Brought the trade licence',
        deal_id: D,
        contact_id: null,
      },
    });
  });

  it('needs a deal or a contact', () => {
    const { deal_id: _drop, ...rest } = body;
    void _drop;
    expect(parseActivityCreate(rest, NOW)).toEqual({
      ok: false,
      message: "Give 'deal_id', 'contact_id' or both",
    });
    expect(parseActivityCreate({ ...rest, contact_id: C }, NOW).ok).toBe(true);
  });

  it('refuses a bad value with a message naming the field', () => {
    const msg = (over: Record<string, unknown>) => {
      const r = parseActivityCreate({ ...body, ...over }, NOW);
      return r.ok ? null : r.message;
    };
    expect(msg({ kind: 'fax' })).toMatch(/'kind'/);
    expect(msg({ title: '' })).toMatch(/'title'/);
    expect(msg({ title: 7 })).toMatch(/'title'/);
    expect(msg({ summary: 'x'.repeat(2001) })).toMatch(/'summary'/);
    expect(msg({ occurred_at: '2026-12-20 09:00' })).toMatch(/'occurred_at'/);
    expect(msg({ occurred_at: '2027-01-05T09:00:00Z' })).toMatch(
      /not in the future/
    );
    expect(msg({ deal_id: 'nope' })).toBe("'deal_id' must be a uuid");
    expect(msg({ created_by: U })).toBe("'created_by' is not a field");
    expect(parseActivityCreate([], NOW).ok).toBe(false);
  });
});

describe('serializeActivity', () => {
  const people: People = {
    userOfProfile: new Map(),
    nameOfUser: new Map([[U, 'Omar Agent']]),
  };
  const row = {
    id: 'a1',
    deal_id: D,
    contact_id: C,
    kind: 'call',
    occurred_at: 't1',
    title: 'Called',
    summary: '',
    created_by: U,
    created_at: 't2',
  };

  it('names who logged it, null for the API', () => {
    expect(serializeActivity(row, people)).toEqual({
      id: 'a1',
      deal_id: D,
      contact_id: C,
      kind: 'call',
      occurred_at: 't1',
      title: 'Called',
      summary: null,
      logged_by: { user_id: U, name: 'Omar Agent' },
      created_at: 't2',
    });
    expect(
      serializeActivity({ ...row, created_by: null }, people)?.logged_by
    ).toBeNull();
  });

  it('leaves out a row of an unknown kind', () => {
    expect(serializeActivity({ ...row, kind: 'fax' }, people)).toBeNull();
  });
});
