import { describe, expect, it } from 'vitest';

import { parseAssign } from './assign';

const U = '11111111-1111-4111-8111-111111111111';

describe('parseAssign', () => {
  it('reads an assignee or a release, with an optional compare-and-set', () => {
    expect(parseAssign({ assigned_to: U })).toEqual({
      ok: true,
      request: { assignedTo: U },
    });
    expect(parseAssign({ assigned_to: null, expected_assigned_to: U })).toEqual(
      {
        ok: true,
        request: { assignedTo: null, expected: U },
      }
    );
    // An explicit null expectation means "only if nobody holds it".
    expect(parseAssign({ assigned_to: U, expected_assigned_to: null })).toEqual(
      {
        ok: true,
        request: { assignedTo: U, expected: null },
      }
    );
  });

  it.each([
    [{}, /required/],
    [{ assigned_to: 'Sara' }, /user id or null/],
    [{ assigned_to: U, expected_assigned_to: 'x' }, /expected_assigned_to/],
    [{ assigned_to: U, note: 'hi' }, /Unknown field 'note'/],
    [null, /JSON object/],
  ])('refuses %j', (body, message) => {
    const r = parseAssign(body);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toMatch(message);
  });
});
