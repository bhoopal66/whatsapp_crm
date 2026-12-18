import { describe, expect, it } from 'vitest';

import { historyStageIds, serializeDealHistory } from './deal-history';
import type { People } from './deals';

const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '22222222-2222-4222-8222-222222222222';
const U = '33333333-3333-4333-8333-333333333333';

const people: People = {
  userOfProfile: new Map(),
  nameOfUser: new Map([[U, 'Omar Agent']]),
};
const stages = new Map([[S1, 'Lead']]);

const rows = [
  {
    field: 'stage',
    from_value: null,
    to_value: S1,
    changed_by: null,
    changed_at: 't1',
  },
  {
    field: 'stage',
    from_value: S1,
    to_value: S2,
    changed_by: U,
    changed_at: 't2',
  },
  {
    field: 'value',
    from_value: '1000.50',
    to_value: '1200',
    changed_by: U,
    changed_at: 't3',
  },
  {
    field: 'close_date',
    from_value: '2026-12-15',
    to_value: null,
    changed_by: U,
    changed_at: 't4',
  },
  {
    field: 'status',
    from_value: 'open',
    to_value: 'won',
    changed_by: U,
    changed_at: 't5',
  },
];

describe('serializeDealHistory', () => {
  it('shapes each field, names stages and people, keeps order', () => {
    expect(serializeDealHistory(rows, stages, people)).toEqual([
      {
        field: 'stage',
        from: null,
        to: { id: S1, name: 'Lead' },
        changed_at: 't1',
        changed_by: null,
      },
      {
        field: 'stage',
        from: { id: S1, name: 'Lead' },
        // A stage deleted since: its id stays, its name is unknown.
        to: { id: S2, name: null },
        changed_at: 't2',
        changed_by: { user_id: U, name: 'Omar Agent' },
      },
      {
        field: 'value',
        from: 1000.5,
        to: 1200,
        changed_at: 't3',
        changed_by: { user_id: U, name: 'Omar Agent' },
      },
      {
        field: 'close_date',
        from: '2026-12-15',
        to: null,
        changed_at: 't4',
        changed_by: { user_id: U, name: 'Omar Agent' },
      },
      {
        field: 'status',
        from: 'open',
        to: 'won',
        changed_at: 't5',
        changed_by: { user_id: U, name: 'Omar Agent' },
      },
    ]);
  });

  it('leaves out a row with an unknown field', () => {
    expect(
      serializeDealHistory(
        [{ field: 'notes', from_value: 'a', to_value: 'b', changed_at: 't' }],
        stages,
        people
      )
    ).toEqual([]);
  });
});

it('historyStageIds lists each stage id once, from stage rows only', () => {
  expect(historyStageIds(rows).sort()).toEqual([S1, S2].sort());
});
