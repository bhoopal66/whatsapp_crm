// PATCH /api/v1/tasks/{id} body: only known fields, each checked; links
// and kind can never be changed through it.
import { describe, expect, it } from 'vitest';

import { parseApiTaskPatch, taskUpdateRow } from './task-patch';

const USER = '33333333-3333-4333-8333-333333333333';

describe('parseApiTaskPatch', () => {
  it('reads a completion', () => {
    expect(parseApiTaskPatch({ status: 'done' })).toEqual({
      ok: true,
      patch: { status: 'done' },
    });
  });

  it('reads every field, trimming text and normalising the due time', () => {
    const r = parseApiTaskPatch({
      status: 'open',
      title: '  Call back  ',
      note: '  after 3pm ',
      due_at: '2026-12-06T09:00:00+04:00',
      assigned_to: USER,
      if_updated_at: '2026-12-05T10:00:00Z',
    });
    expect(r).toEqual({
      ok: true,
      patch: {
        status: 'open',
        title: 'Call back',
        note: 'after 3pm',
        due_at: '2026-12-06T05:00:00.000Z',
        assigned_to: USER,
        if_updated_at: '2026-12-05T10:00:00Z',
      },
    });
  });

  it('clears note, due time and assignee with null', () => {
    expect(
      parseApiTaskPatch({ note: null, due_at: null, assigned_to: null })
    ).toEqual({
      ok: true,
      patch: { note: null, due_at: null, assigned_to: null },
    });
    // A blank note is a cleared note.
    expect(parseApiTaskPatch({ note: '   ' })).toEqual({
      ok: true,
      patch: { note: null },
    });
  });

  it.each([
    [null, 'The body must be a JSON object'],
    [[], 'The body must be a JSON object'],
    [{}, 'Nothing to change'],
    [{ if_updated_at: '2026-12-05T10:00:00Z' }, 'Nothing to change'],
    [{ status: 'closed' }, "'status' must be open, done or cancelled"],
    [{ title: '' }, "'title' must be text of 1 to 300 characters"],
    [{ title: 'x'.repeat(301) }, "'title' must be text of 1 to 300 characters"],
    [{ note: 5 }, "'note' must be text of at most 4000 characters, or null"],
    [
      { due_at: '2026-12-06T09:00:00' },
      "'due_at' must be an ISO 8601 time with a time zone, or null",
    ],
    [
      { due_at: 'tomorrow Z' },
      "'due_at' must be an ISO 8601 time with a time zone, or null",
    ],
    [{ assigned_to: 'sara' }, "'assigned_to' must be a user id or null"],
    [
      { status: 'done', if_updated_at: 'x' },
      "'if_updated_at' must be a timestamp",
    ],
  ])('refuses %j', (body, message) => {
    expect(parseApiTaskPatch(body)).toEqual({ ok: false, message });
  });

  it.each(['contact_id', 'conversation_id', 'deal_id', 'kind', 'source'])(
    'never changes %s',
    (field) => {
      expect(parseApiTaskPatch({ status: 'done', [field]: USER })).toEqual({
        ok: false,
        message: `Unknown field '${field}'`,
      });
    }
  );
});

describe('taskUpdateRow', () => {
  it('writes the fields given, without the precondition', () => {
    expect(
      taskUpdateRow({ status: 'done', if_updated_at: '2026-12-05T10:00:00Z' })
    ).toEqual({ status: 'done' });
  });
});

describe('due_at is strict', () => {
  it.each(['x+0400', '12/05/2026 Z', '2026-02-30T09:00:00+04:00'])(
    'refuses %s rather than storing another date',
    (d) => {
      expect(parseApiTaskPatch({ due_at: d })).toEqual({
        ok: false,
        message: "'due_at' must be an ISO 8601 time with a time zone, or null",
      });
    }
  );
});
