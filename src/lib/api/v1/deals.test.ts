import { describe, expect, it } from 'vitest';

import {
  dealOwnerUserId,
  serializeDeal,
  serializePipeline,
  serializeTask,
  type People,
} from './deals';

const people: People = {
  userOfProfile: new Map([['prof-a', 'user-a']]),
  nameOfUser: new Map([
    ['user-a', 'Omar Agent'],
    ['user-c', 'Sara Owner'],
  ]),
};

const deal = {
  id: 'd1',
  title: 'Acme - business account',
  value: '12500.50',
  currency: 'AED',
  status: 'open',
  expected_close_date: '2026-12-15',
  notes: '',
  pipeline_id: 'p1',
  stage_id: 's2',
  contact_id: 'c1',
  conversation_id: null,
  assigned_to: 'prof-a',
  user_id: 'user-c',
  created_at: '2026-11-28T10:00:00Z',
  updated_at: '2026-11-29T10:00:00Z',
};

describe('deals in the public API', () => {
  it('owns a deal by its assignee, else its creator', () => {
    expect(dealOwnerUserId(deal, people)).toBe('user-a');
    expect(dealOwnerUserId({ ...deal, assigned_to: null }, people)).toBe(
      'user-c'
    );
    // An assignee profile from another workspace resolves to nobody.
    expect(
      dealOwnerUserId({ ...deal, assigned_to: 'prof-x' }, people)
    ).toBeNull();
  });

  it('names the stage and owner, reads the value as a number, blanks as null', () => {
    const out = serializeDeal(deal, new Map([['s2', 'Documents']]), people);
    expect(out).toMatchObject({
      value: 12500.5,
      notes: null,
      stage: { id: 's2', name: 'Documents' },
      owner: { user_id: 'user-a', name: 'Omar Agent' },
    });
    // Internal ids are not part of the shape.
    expect(out).not.toHaveProperty('assigned_to');
    expect(out).not.toHaveProperty('user_id');
    expect(
      serializeDeal({ ...deal, value: null, stage_id: null }, new Map(), people)
    ).toMatchObject({
      value: null,
      stage: null,
    });
  });

  it('carries when the deal entered its stage and closed (416), null when unrecorded', () => {
    expect(serializeDeal(deal, new Map(), people)).toMatchObject({
      stage_entered_at: null,
      closed_at: null,
    });
    expect(
      serializeDeal(
        {
          ...deal,
          status: 'won',
          stage_entered_at: '2026-11-20T08:00:00Z',
          closed_at: '2026-12-01T09:00:00Z',
        },
        new Map(),
        people
      )
    ).toMatchObject({
      stage_entered_at: '2026-11-20T08:00:00Z',
      closed_at: '2026-12-01T09:00:00Z',
    });
  });

  it('lists a pipeline with only its own stages, in board order', () => {
    const p = serializePipeline(
      { id: 'p1', name: 'Business', created_at: 'x' },
      [
        { id: 's3', name: 'Submitted', position: 3, pipeline_id: 'p1' },
        { id: 's1', name: 'Lead', position: 1, pipeline_id: 'p1' },
        { id: 'z', name: 'Other', position: 0, pipeline_id: 'p2' },
      ]
    );
    expect(p.stages.map((s) => s.name)).toEqual(['Lead', 'Submitted']);
  });

  it('serializes a task with its assignee named', () => {
    const t = serializeTask(
      {
        id: 't1',
        kind: 'follow_up',
        title: 'Call back',
        note: null,
        status: 'open',
        due_at: null,
        contact_id: 'c1',
        conversation_id: null,
        deal_id: null,
        assigned_to: 'user-a',
        source: 'api',
        created_by: null,
        created_at: 'x',
        updated_at: 'x',
        completed_at: null,
      },
      people
    );
    expect(t.assignee).toEqual({ user_id: 'user-a', name: 'Omar Agent' });
    expect(t).not.toHaveProperty('created_by');
  });
});

describe('forecast (473)', () => {
  it("shows the deal's category and its stage's win probability", () => {
    const out = serializeDeal(
      {
        id: 'd',
        title: 'T',
        status: 'open',
        pipeline_id: 'p',
        stage_id: 's1',
        forecast_category: 'commit',
        created_at: 'x',
        updated_at: 'x',
      },
      new Map([['s1', 'Offer']]),
      { userOfProfile: new Map(), nameOfUser: new Map() },
      new Map([['s1', 60]])
    );
    expect(out.forecast_category).toBe('commit');
    expect(out.stage).toEqual({ id: 's1', name: 'Offer', win_probability: 60 });
  });
  it('lists a stage with no probability as null', () => {
    const p = serializePipeline({ id: 'p', name: 'P', created_at: 'x' }, [
      {
        id: 's1',
        name: 'Lead',
        position: 0,
        pipeline_id: 'p',
        win_probability: null,
      },
      {
        id: 's2',
        name: 'Offer',
        position: 1,
        pipeline_id: 'p',
        win_probability: 60,
      },
    ]);
    expect(p.stages.map((s) => s.win_probability)).toEqual([null, 60]);
  });
});
