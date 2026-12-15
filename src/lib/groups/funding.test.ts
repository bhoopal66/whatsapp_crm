import { beforeEach, describe, expect, it, vi } from 'vitest';

import { groupsAwaitingFunding } from './funding';

// Which work groups go under "Funded or unfunded": the ones with a member
// whose number is a waiting customer's. What the caller may see is decided
// by the client each table is read through.
type Row = Record<string, unknown>;
type Step = [method: string, ...args: unknown[]];

/** Answers a table's rows, filtered by the `in` the query asked for. */
const METHODS = ['select', 'eq', 'neq', 'not', 'in', 'order', 'limit'];
function client(tables: Record<string, Row[] | Error>) {
  const log: Record<string, Step[]> = {};
  return {
    log,
    from(table: string) {
      const steps: Step[] = (log[table] = []);
      const q: Record<string, unknown> = {};
      for (const m of METHODS)
        q[m] = (...args: unknown[]) => (steps.push([m, ...args]), q);
      q.then = (ok: (v: unknown) => unknown) => {
        const rows = tables[table];
        if (rows instanceof Error)
          return Promise.resolve({ data: null, error: rows }).then(ok);
        const hit = steps.filter(([m]) => m === 'in');
        return Promise.resolve({
          data: (rows ?? []).filter((r) =>
            hit.every(([, col, vs]) =>
              (vs as unknown[]).includes(r[col as string])
            )
          ),
          error: null,
        }).then(ok);
      };
      return q;
    },
  };
}

let rls: ReturnType<typeof client>;
let admin: ReturnType<typeof client>;
const ask = () => groupsAwaitingFunding(rls as never, admin as never, 'acct-1');

beforeEach(() => {
  rls = client({
    submission_groups: [{ contact_id: 'c1' }, { contact_id: 'c1' }],
    whatsapp_group_participants: [
      { group_id: 'g1', wa_id: '971501111111' },
      { group_id: 'g2', wa_id: '971502222222' },
      // Joined since the last full read: no contact link, the number is there.
      { group_id: 'g3', wa_id: '971501111111', contact_id: null },
    ],
    whatsapp_groups: [
      { id: 'g1', newest: [], marker: [] },
      { id: 'g3', newest: [], marker: [] },
    ],
  });
  admin = client({
    contacts: [
      { id: 'c1', phone_normalized: '971501111111' },
      { id: 'c2', phone_normalized: '971502222222' },
    ],
  });
});

describe('groupsAwaitingFunding', () => {
  it("finds the groups a waiting customer's number is in", async () => {
    expect([...(await ask()).keys()]).toEqual(['g1', 'g3']);
  });

  it.each([
    '0501111111',
    '501111111',
    '00971501111111',
    '9710501111111',
    '009710501111111',
  ])('finds them when the number is saved as %s', async (saved) => {
    admin = client({ contacts: [{ id: 'c1', phone_normalized: saved }] });
    expect([...(await ask()).keys()]).toEqual(['g1', 'g3']);
  });

  it('reads the cases and the members as the caller, pinned to the account', async () => {
    await ask();
    expect(rls.log.submission_groups).toEqual([
      ['select', 'contact_id'],
      ['eq', 'account_id', 'acct-1'],
      ['eq', 'status', 'ACTIVE'],
      ['not', 'approved_at', 'is', null],
      ['not', 'contact_id', 'is', null],
    ]);
    expect(rls.log.whatsapp_group_participants).toContainEqual([
      'eq',
      'account_id',
      'acct-1',
    ]);
    // The service role reads numbers only, of those customers only.
    expect(Object.keys(admin.log)).toEqual(['contacts']);
    expect(admin.log.contacts).toEqual([
      ['select', 'phone_normalized'],
      ['eq', 'account_id', 'acct-1'],
      ['in', 'id', ['c1']],
    ]);
  });

  it('asks nothing more when no case waits, or the customer has no number', async () => {
    rls = client({ submission_groups: [] });
    expect(await ask()).toEqual(new Map());
    expect(admin.log).toEqual({});
    rls = client({ submission_groups: [{ contact_id: 'c1' }] });
    admin = client({ contacts: [{ id: 'c1', phone_normalized: null }] });
    expect(await ask()).toEqual(new Map());
    expect(Object.keys(rls.log)).toEqual(['submission_groups']);
  });

  it('answers none when a read fails, and logs it', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    rls = client({
      submission_groups: [{ contact_id: 'c1' }],
      whatsapp_group_participants: new Error('timeout'),
    });
    expect(await ask()).toEqual(new Map());
    expect(logged).toHaveBeenCalledTimes(1);
  });
});

describe('groupsAwaitingFunding: new messages', () => {
  const NOW = Date.parse('2026-12-15T12:00:00Z');
  const ago = (hours: number) =>
    new Date(NOW - hours * 3_600_000).toISOString();
  const group = (id: string, received: number | null, read: number | null) => ({
    id,
    newest: received === null ? [] : [{ received_at: ago(received) }],
    marker: read === null ? [] : [{ last_read_at: ago(read) }],
  });
  const answer = (groups: Row[] | Error, ids: string[]) =>
    (rls = client({
      submission_groups: [{ contact_id: 'c1' }],
      whatsapp_group_participants: ids.map((group_id) => ({
        group_id,
        wa_id: '971501111111',
      })),
      whatsapp_groups: groups,
    }));

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    return () => vi.useRealTimers();
  });

  it('marks a group with a message since the caller last read it', async () => {
    answer(
      [
        group('newer', 1, 2),
        group('read', 2, 1),
        // Never opened: the last 7 days count, as in the sidebar.
        group('never', 24 * 6, null),
        group('old', 24 * 8, null),
        group('silent', null, null),
      ],
      ['newer', 'read', 'never', 'old', 'silent']
    );
    expect(Object.fromEntries(await ask())).toEqual({
      newer: true,
      read: false,
      never: true,
      old: false,
      silent: false,
    });
    // The newest incoming message of each, read as the caller.
    expect(rls.log.whatsapp_groups).toEqual(
      expect.arrayContaining([
        ['neq', 'our_role', 'left'],
        ['eq', 'newest.direction', 'in'],
        ['limit', 1, { referencedTable: 'newest' }],
      ])
    );
  });

  it('keeps the section when the messages cannot be read', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    answer(new Error('timeout'), ['g1']);
    expect(await ask()).toEqual(new Map([['g1', false]]));
    expect(logged).toHaveBeenCalledTimes(1);
  });
});
