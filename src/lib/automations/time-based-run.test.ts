import { beforeEach, describe, expect, it, vi } from 'vitest';

// An in-memory stand-in for the three tables the pass reads, with the
// claim table's primary key enforced the way ON CONFLICT DO NOTHING
// does: only rows actually written come back.
const h = vi.hoisted(() => ({
  automations: [] as Record<string, unknown>[],
  conversations: [] as Record<string, unknown>[],
  claims: [] as Record<string, unknown>[],
  run: vi.fn(),
  /** The claim read misses rows (another pass claims after it). */
  hideClaims: false,
  /** Rows one read returns at most (PostgREST's max-rows). */
  readCap: Infinity,
}));

vi.mock('./admin-client', () => {
  const key = (r: Record<string, unknown>) =>
    `${r.automation_id}|${r.conversation_id}|${r.occurrence_at}`;
  return {
    supabaseAdmin: () => ({
      from: (table: string) => {
        const filters: [string, unknown][] = [];
        const preds: ((r: Record<string, unknown>) => boolean)[] = [];
        let above: [string, string] | null = null;
        let sort: [string, boolean] | null = null;
        let cap = Infinity;
        let rows: Record<string, unknown>[] | null = null;
        const source = () =>
          table === 'automations'
            ? h.automations
            : table === 'conversations'
              ? h.conversations
              : h.claims;
        // PostgREST answers at most 1,000 rows, whatever is asked.
        const result = (from = 0, to = Infinity) => {
          if (!rows && table === 'automation_time_runs' && h.hideClaims) {
            return { data: [], count: 0, error: null };
          }
          let all = (rows ?? source()).filter(
            (r) =>
              filters.every(([c, v]) => (r[c] ?? null) === v) &&
              preds.every((p) => p(r)) &&
              (!above || String(r[above[0]]) > above[1])
          );
          if (sort) {
            const [col, asc] = sort;
            all = [...all].sort(
              (x, y) =>
                (String(x[col]) < String(y[col]) ? -1 : 1) * (asc ? 1 : -1)
            );
          }
          const limit = Math.min(cap, to - from + 1, h.readCap);
          return {
            data: all.slice(from, from + limit),
            count: all.length,
            error: null,
          };
        };
        const b: Record<string, unknown> = {
          select: () => b,
          eq: (c: string, v: unknown) => (filters.push([c, v]), b),
          is: (c: string, v: unknown) => (filters.push([c, v]), b),
          neq: (c: string, v: unknown) => (
            preds.push((r) => r[c] !== undefined && r[c] !== v),
            b
          ),
          in: (c: string, vs: unknown[]) => (
            preds.push((r) => vs.includes(r[c])),
            b
          ),
          gte: (c: string, v: string) => (
            preds.push((r) => String(r[c]) >= v),
            b
          ),
          gt: (c: string, v: string) => ((above = [c, v]), b),
          order: (c: string, o?: { ascending?: boolean }) => (
            (sort = [c, o?.ascending !== false]),
            b
          ),
          limit: (n: number) => ((cap = n), b),
          range: (from: number, to: number) =>
            Promise.resolve(result(from, to)),
          upsert: (input: Record<string, unknown>[]) => {
            const have = new Set(h.claims.map(key));
            rows = input.filter((r) => !have.has(key(r)));
            h.claims.push(...rows);
            return b;
          },
          then: (resolve: (v: unknown) => void) => resolve(result()),
        };
        return b;
      },
    }),
  };
});

vi.mock('./engine', () => ({ runAutomationForSubject: h.run }));

import { runTimeBasedAutomations } from './time-based-run';

const ok = { opted_out_at: null, do_not_contact_at: null };

beforeEach(() => {
  h.run.mockReset().mockResolvedValue(true);
  h.claims.length = 0;
  h.readCap = Infinity;
  h.automations = [
    {
      id: 'a1',
      account_id: 'acc',
      trigger_type: 'time_based',
      is_active: true,
      created_at: '2026-11-01T00:00:00Z',
      trigger_config: { schedule: '0 9 * * *', chat_tag_id: 'tag-1' },
    },
  ];
  h.conversations = [
    {
      id: 'c1',
      contact_id: 'p1',
      account_id: 'acc',
      chat_tag_id: 'tag-1',
      personal_owner_id: null,
      status: 'open',
      contact: ok,
    },
    {
      id: 'c2',
      contact_id: 'p2',
      account_id: 'acc',
      chat_tag_id: 'tag-1',
      personal_owner_id: null,
      status: 'open',
      contact: { ...ok, opted_out_at: '2026-01-01' },
    },
    {
      id: 'c3',
      contact_id: 'p3',
      account_id: 'acc',
      chat_tag_id: 'tag-2',
      personal_owner_id: null,
      status: 'open',
      contact: ok,
    },
    {
      id: 'c4',
      contact_id: 'p4',
      account_id: 'other',
      chat_tag_id: 'tag-1',
      personal_owner_id: null,
      status: 'open',
      contact: ok,
    },
  ];
});

describe('runTimeBasedAutomations', () => {
  it('starts each due chat at the tag once, and a repeated pass starts nobody', async () => {
    const now = new Date('2026-11-28T05:01:00Z');
    expect(await runTimeBasedAutomations(now)).toEqual({ due: 1, started: 1 });
    expect(h.run).toHaveBeenCalledTimes(1);
    expect(h.run.mock.calls[0][0]).toMatchObject({
      contactId: 'p1',
      conversationId: 'c1',
    });
    expect(h.claims).toEqual([
      expect.objectContaining({
        automation_id: 'a1',
        conversation_id: 'c1',
        occurrence_at: '2026-11-28T05:00:00.000Z',
      }),
    ]);

    expect(
      await runTimeBasedAutomations(new Date('2026-11-28T05:02:00Z'))
    ).toEqual({ due: 1, started: 0 });
    expect(h.run).toHaveBeenCalledTimes(1);
  });

  it('leaves a chat another pass claimed meanwhile to that pass', async () => {
    // The other pass's claim lands after this pass read the claims: the
    // insert writes nothing for it, so nothing starts.
    h.claims.push({
      automation_id: 'a1',
      account_id: 'acc',
      conversation_id: 'c1',
      occurrence_at: '2026-11-28T05:00:00.000Z',
    });
    h.hideClaims = true;
    try {
      expect(
        await runTimeBasedAutomations(new Date('2026-11-28T05:01:00Z'))
      ).toEqual({ due: 1, started: 0 });
    } finally {
      h.hideClaims = false;
    }
    expect(h.run).not.toHaveBeenCalled();
  });

  it('is not due before the time, and the next day is a new occurrence', async () => {
    await runTimeBasedAutomations(new Date('2026-11-28T04:59:00Z'));
    expect(h.run).not.toHaveBeenCalled();
    await runTimeBasedAutomations(new Date('2026-11-28T05:01:00Z'));
    await runTimeBasedAutomations(new Date('2026-11-29T05:01:00Z'));
    expect(h.run).toHaveBeenCalledTimes(2);
  });

  it('skips an automation saved without a chat tag', async () => {
    h.automations[0].trigger_config = { schedule: '0 9 * * *' };
    expect(
      await runTimeBasedAutomations(new Date('2026-11-28T05:01:00Z'))
    ).toEqual({ due: 0, started: 0 });
    expect(h.run).not.toHaveBeenCalled();
  });

  it('walks a tag of 1,500 chats to the end when reads stop at 1,000 rows', async () => {
    h.readCap = 1000;
    h.conversations = Array.from({ length: 1500 }, (_, i) => ({
      id: `c${String(i).padStart(5, '0')}`,
      contact_id: `p${i}`,
      account_id: 'acc',
      chat_tag_id: 'tag-1',
      personal_owner_id: null,
      status: 'open',
      contact: ok,
    }));
    const startedPerPass: number[] = [];
    for (let pass = 0; pass < 15; pass++) {
      const r = await runTimeBasedAutomations(
        new Date(`2026-11-28T05:${String(pass + 1).padStart(2, '0')}:00Z`)
      );
      startedPerPass.push(r.started);
    }
    // Pass 12 is the one that stalled once 1,100 claims passed the cap.
    expect(startedPerPass[11]).toBeGreaterThan(0);
    expect(startedPerPass.reduce((a, b) => a + b, 0)).toBe(1500);
    const ids = h.run.mock.calls.map((c) => c[0].conversationId);
    expect(new Set(ids).size).toBe(1500);
    expect(ids).toHaveLength(1500);
  });

  it('does not start a chat whose claim was lost to a concurrent pass', async () => {
    h.conversations.splice(2);
    h.conversations[1].contact = ok;
    // The rival claims c1 between this pass's read and its upsert.
    h.hideClaims = true;
    h.claims.push({
      automation_id: 'a1',
      account_id: 'acc',
      conversation_id: 'c1',
      occurrence_at: '2026-11-28T05:00:00.000Z',
    });
    try {
      const r = await runTimeBasedAutomations(new Date('2026-11-28T05:01:00Z'));
      expect(r.started).toBe(1);
    } finally {
      h.hideClaims = false;
    }
    expect(h.run.mock.calls.map((c) => c[0].conversationId)).toEqual(['c2']);
  });

  it('leaves closed chats out and keeps pending ones', async () => {
    h.conversations[0].status = 'closed';
    h.conversations[1] = {
      ...h.conversations[1],
      status: 'pending',
      contact: ok,
    };
    const r = await runTimeBasedAutomations(new Date('2026-11-28T05:01:00Z'));
    expect(r).toEqual({ due: 1, started: 1 });
    expect(h.run.mock.calls.map((c) => c[0].conversationId)).toEqual(['c2']);
  });

  it.each([
    ['hourly', '0 * * * *'],
    ['every minute', '* * * * *'],
    ['two hours listed', '0 9,15 * * *'],
  ])(
    'skips a saved %s schedule and logs its id once a pass',
    async (_, schedule) => {
      h.automations.push({
        ...h.automations[0],
        id: 'a2',
        trigger_config: { schedule, chat_tag_id: 'tag-1' },
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const r = await runTimeBasedAutomations(
          new Date('2026-11-28T05:01:00Z')
        );
        // a1 (daily at 09:00 Dubai) still runs; a2 never does.
        expect(r).toEqual({ due: 1, started: 1 });
        expect(h.run.mock.calls.every((c) => c[0].automation.id === 'a1')).toBe(
          true
        );
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(
          '[automations] time-based: skipped, schedule runs more than once a day: a2'
        );
      } finally {
        warn.mockRestore();
      }
    }
  );

  describe('a chat this automation ran for lately', () => {
    const claimAt = (occurrence: string) =>
      h.claims.push({
        automation_id: 'a1',
        account_id: 'acc',
        conversation_id: 'c1',
        occurrence_at: occurrence,
      });

    it('is skipped when claimed 3 hours ago', async () => {
      claimAt('2026-11-28T02:01:00.000Z');
      const r = await runTimeBasedAutomations(new Date('2026-11-28T05:01:00Z'));
      expect(r).toEqual({ due: 1, started: 0 });
      expect(h.run).not.toHaveBeenCalled();
    });

    it('is started when claimed 21 hours ago', async () => {
      claimAt('2026-11-27T08:01:00.000Z');
      const r = await runTimeBasedAutomations(new Date('2026-11-28T05:01:00Z'));
      expect(r).toEqual({ due: 1, started: 1 });
      expect(h.run.mock.calls[0][0].conversationId).toBe('c1');
    });

    it('is not run twice in a day when the schedule is moved later', async () => {
      await runTimeBasedAutomations(new Date('2026-11-28T05:01:00Z'));
      expect(h.run).toHaveBeenCalledTimes(1);
      // 09:00 ran; at 09:10 the schedule becomes 09:05, still in grace.
      h.automations[0].trigger_config = {
        schedule: '5 9 * * *',
        chat_tag_id: 'tag-1',
      };
      const r = await runTimeBasedAutomations(new Date('2026-11-28T05:10:00Z'));
      expect(r).toEqual({ due: 1, started: 0 });
      expect(h.run).toHaveBeenCalledTimes(1);
    });

    it('does not let skipped chats crowd out the rest of the tag', async () => {
      h.conversations = Array.from({ length: 150 }, (_, i) => ({
        id: `c${String(i).padStart(3, '0')}`,
        contact_id: `p${i}`,
        account_id: 'acc',
        chat_tag_id: 'tag-1',
        personal_owner_id: null,
        status: 'open',
        contact: ok,
      }));
      for (let i = 0; i < 120; i++) {
        h.claims.push({
          automation_id: 'a1',
          account_id: 'acc',
          conversation_id: `c${String(i).padStart(3, '0')}`,
          occurrence_at: '2026-11-28T04:00:00.000Z',
        });
      }
      const r = await runTimeBasedAutomations(new Date('2026-11-28T05:01:00Z'));
      expect(r.started).toBe(30);
      expect(h.run.mock.calls[0][0].conversationId).toBe('c120');
    });
  });

  describe('when a pass hits its cap', () => {
    const many = () => {
      h.conversations = Array.from({ length: 150 }, (_, i) => ({
        id: `c${String(i).padStart(3, '0')}`,
        contact_id: `p${i}`,
        account_id: 'acc',
        chat_tag_id: 'tag-1',
        personal_owner_id: null,
        status: 'open',
        contact: ok,
      }));
    };

    it('warns once, with the count and no customer data, as the window ends', async () => {
      many();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      // The window is 60 minutes from 05:00; 05:59:30 is its last pass.
      await runTimeBasedAutomations(new Date('2026-11-28T05:01:00Z'));
      expect(warn).not.toHaveBeenCalled();
      h.claims.length = 0;
      await runTimeBasedAutomations(new Date('2026-11-28T05:59:30Z'));
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        '[automations] time-based: a1 left 50 chats unstarted when its grace window ended'
      );
      warn.mockRestore();
    });

    it('stays quiet when nothing was left', async () => {
      many();
      h.conversations.splice(100);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await runTimeBasedAutomations(new Date('2026-11-28T05:59:30Z'));
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });
  });
});
