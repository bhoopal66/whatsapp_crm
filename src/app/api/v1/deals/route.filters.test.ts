// GET /api/v1/deals and GET /api/v1/tasks: the date filters reach the
// query, and a bad date is a 400.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  requireApiKey: vi.fn(),
  calls: [] as [string, string, unknown[]][],
}));

vi.mock('@/lib/auth/api-context', () => ({ requireApiKey: m.requireApiKey }));

import { GET as listDeals } from './route';
import { GET as listTasks } from '../tasks/route';

function db() {
  return {
    from(table: string) {
      const b: Record<string, unknown> = {};
      for (const f of [
        'eq',
        'is',
        'in',
        'lt',
        'lte',
        'gte',
        'or',
        'order',
        'limit',
        'select',
      ])
        b[f] = (...args: unknown[]) => {
          m.calls.push([table, f, args]);
          return b;
        };
      b.maybeSingle = async () => ({ data: null, error: null });
      b.then = (r: (v: unknown) => unknown) =>
        Promise.resolve({ data: [], error: null }).then(r);
      return b;
    },
  };
}
const has = (table: string, f: string, args: unknown[]) =>
  m.calls.some(
    ([t, ff, a]) =>
      t === table && ff === f && JSON.stringify(a) === JSON.stringify(args)
  );

beforeEach(() => {
  m.calls = [];
  m.requireApiKey.mockResolvedValue({ accountId: 'acct', supabase: db() });
});

describe('GET /api/v1/deals date filters', () => {
  it('filters the expected close date and the last update', async () => {
    const res = await listDeals(
      new Request(
        'http://x/api/v1/deals?status=open&close_from=2026-12-01&close_to=2026-12-15&updated_since=2026-12-04T00:00:00Z'
      )
    );
    expect(res.status).toBe(200);
    expect(has('deals', 'gte', ['expected_close_date', '2026-12-01'])).toBe(
      true
    );
    expect(has('deals', 'lte', ['expected_close_date', '2026-12-15'])).toBe(
      true
    );
    expect(
      has('deals', 'gte', ['updated_at', '2026-12-04T00:00:00.000Z'])
    ).toBe(true);
  });

  it('filters time in stage and the close time (migration 416)', async () => {
    const res = await listDeals(
      new Request(
        'http://x/api/v1/deals?stage_entered_before=2026-11-27T00:00:00%2B04:00&closed_since=2026-10-01T00:00:00Z'
      )
    );
    expect(res.status).toBe(200);
    expect(
      has('deals', 'lt', ['stage_entered_at', '2026-11-26T20:00:00.000Z'])
    ).toBe(true);
    expect(has('deals', 'gte', ['closed_at', '2026-10-01T00:00:00.000Z'])).toBe(
      true
    );
    // The two columns are read, so each deal carries them.
    expect(
      m.calls.some(
        ([t, f, a]) =>
          t === 'deals' &&
          f === 'select' &&
          String(a[0]).includes('stage_entered_at, closed_at')
      )
    ).toBe(true);
  });

  it.each(['stage_entered_before=2026-11-27', 'closed_since=yesterday'])(
    'refuses %s',
    async (q) => {
      const res = await listDeals(new Request(`http://x/api/v1/deals?${q}`));
      expect(res.status).toBe(400);
    }
  );

  it('refuses a date that does not exist', async () => {
    const res = await listDeals(
      new Request('http://x/api/v1/deals?close_to=2026-02-30')
    );
    expect(res.status).toBe(400);
  });
});

describe('GET /api/v1/tasks date filters', () => {
  it('filters due times', async () => {
    const res = await listTasks(
      new Request(
        'http://x/api/v1/tasks?status=open&due_before=2026-12-06T00:00:00Z&due_after=2026-12-05T00:00:00Z'
      )
    );
    expect(res.status).toBe(200);
    expect(has('tasks', 'lt', ['due_at', '2026-12-06T00:00:00.000Z'])).toBe(
      true
    );
    expect(has('tasks', 'gte', ['due_at', '2026-12-05T00:00:00.000Z'])).toBe(
      true
    );
  });

  it('refuses a loose time', async () => {
    const res = await listTasks(
      new Request('http://x/api/v1/tasks?due_before=x%2B0400')
    );
    expect(res.status).toBe(400);
  });
});

describe('GET /api/v1/deals forecast filter (464)', () => {
  it('filters by category, or by none set', async () => {
    expect(
      (
        await listDeals(
          new Request('http://x/api/v1/deals?forecast_category=commit')
        )
      ).status
    ).toBe(200);
    expect(has('deals', 'eq', ['forecast_category', 'commit'])).toBe(true);
    m.calls = [];
    await listDeals(
      new Request('http://x/api/v1/deals?forecast_category=none')
    );
    expect(has('deals', 'is', ['forecast_category', null])).toBe(true);
  });
  it('refuses another word before any read', async () => {
    const res = await listDeals(
      new Request('http://x/api/v1/deals?forecast_category=maybe')
    );
    expect(res.status).toBe(400);
    expect(m.calls).toEqual([]);
  });
});
