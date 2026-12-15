import { beforeEach, describe, expect, it, vi } from 'vitest';

import { groupsAwaitingFunding } from './funding';

// Which work groups go under "Funded or unfunded": the ones with a member
// whose number is a waiting customer's. What the caller may see is decided
// by the client each table is read through.
type Row = Record<string, unknown>;
type Step = [method: string, ...args: unknown[]];

/** Answers a table's rows, filtered by the `in` the query asked for. */
function client(tables: Record<string, Row[] | Error>) {
  const log: Record<string, Step[]> = {};
  return {
    log,
    from(table: string) {
      const steps: Step[] = (log[table] = []);
      const q: Record<string, unknown> = {};
      for (const m of ['select', 'eq', 'not', 'in'])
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
    expect(await ask()).toEqual(new Set(['g1', 'g3']));
  });

  it('matches a number saved with the 0 people dial at home', async () => {
    admin = client({
      contacts: [{ id: 'c1', phone_normalized: '9710501111111' }],
    });
    expect(await ask()).toEqual(new Set(['g1', 'g3']));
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
    expect(await ask()).toEqual(new Set());
    expect(admin.log).toEqual({});
    rls = client({ submission_groups: [{ contact_id: 'c1' }] });
    admin = client({ contacts: [{ id: 'c1', phone_normalized: null }] });
    expect(await ask()).toEqual(new Set());
    expect(Object.keys(rls.log)).toEqual(['submission_groups']);
  });

  it('answers none when a read fails, and logs it', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    rls = client({
      submission_groups: [{ contact_id: 'c1' }],
      whatsapp_group_participants: new Error('timeout'),
    });
    expect(await ask()).toEqual(new Set());
    expect(logged).toHaveBeenCalledTimes(1);
  });
});
