import { describe, expect, it } from 'vitest';

import {
  ACTIVITY_KINDS,
  canDeleteActivity,
  checkActivity,
  fromLocalInput,
  toLocalInput,
} from './activities';

const NOW = Date.parse('2026-12-20T10:00:00Z');

describe('checkActivity', () => {
  const base = {
    kind: 'call',
    title: '  Called Omar ',
    summary: ' Agreed to send the offer ',
    occurredAt: '2026-12-20T09:00:00Z',
  };

  it('trims, and keeps a time in the past', () => {
    expect(checkActivity(base, NOW)).toEqual({
      ok: true,
      draft: {
        kind: 'call',
        title: 'Called Omar',
        summary: 'Agreed to send the offer',
        occurred_at: '2026-12-20T09:00:00Z',
      },
    });
  });

  it('reads a blank summary as none', () => {
    const r = checkActivity({ ...base, summary: '   ' }, NOW);
    expect(r.ok && r.draft.summary).toBeNull();
  });

  it('refuses what the database would', () => {
    const problem = (over: Partial<typeof base>) => {
      const r = checkActivity({ ...base, ...over }, NOW);
      return r.ok ? null : r.problem;
    };
    expect(problem({ kind: 'fax' })).toBe('kind');
    expect(problem({ title: '  ' })).toBe('title');
    expect(problem({ title: 'x'.repeat(201) })).toBe('title');
    expect(problem({ summary: 'x'.repeat(2001) })).toBe('summary');
    expect(problem({ occurredAt: '' })).toBe('occurred_at');
  });

  it('allows a day ahead (a fast clock) but not a plan', () => {
    expect(
      checkActivity({ ...base, occurredAt: '2026-12-21T09:00:00Z' }, NOW).ok
    ).toBe(true);
    expect(
      checkActivity({ ...base, occurredAt: '2026-12-22T09:00:00Z' }, NOW).ok
    ).toBe(false);
  });
});

describe('the datetime-local round trip', () => {
  it('reads back the same minute', () => {
    const d = new Date(2026, 11, 20, 9, 5);
    expect(toLocalInput(d)).toBe('2026-12-20T09:05');
    expect(fromLocalInput(toLocalInput(d))).toBe(d.toISOString());
  });
  it('refuses blank or malformed text', () => {
    expect(fromLocalInput('')).toBeNull();
    expect(fromLocalInput('20/12/2026 09:05')).toBeNull();
  });
});

describe('canDeleteActivity', () => {
  it('lets the author or an admin delete', () => {
    expect(canDeleteActivity('u1', 'u1', false)).toBe(true);
    expect(canDeleteActivity('u2', 'u1', false)).toBe(false);
    expect(canDeleteActivity(null, 'u1', false)).toBe(false);
    expect(canDeleteActivity('u2', 'u1', true)).toBe(true);
  });
});

it('ACTIVITY_KINDS matches 463s CHECK', async () => {
  const { readFileSync } = await import('node:fs');
  const sql = readFileSync(
    'supabase/migrations/463_sales_activities.sql',
    'utf8'
  );
  const m = /CHECK \(kind IN \(([^)]*)\)\)/.exec(sql);
  expect(m).not.toBeNull();
  const kinds = [...m![1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
  expect(kinds).toEqual([...ACTIVITY_KINDS]);
});
