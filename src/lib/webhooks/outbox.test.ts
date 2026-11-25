import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const deliverSigned = vi.hoisted(() => vi.fn(async () => true));
vi.mock('@/lib/webhooks/deliver', () => ({ deliverSigned }));

import { OUTBOX_EVENTS, WEBHOOK_EVENTS } from './events';
import {
  drainWebhookOutbox,
  OUTBOX_ACCOUNT_SHARE,
  OUTBOX_BATCH_SIZE,
  OUTBOX_CLAIM_LIMIT,
  purgeWebhookOutbox,
} from './outbox';

const rpc = vi.fn();
const db = { rpc } as unknown as SupabaseClient;

beforeEach(() => {
  vi.clearAllMocks();
});

describe('drainWebhookOutbox', () => {
  it('claims one batch and delivers each row through the shared signer', async () => {
    rpc.mockResolvedValue({
      data: [
        {
          id: 1,
          account_id: 'acct-1',
          event: 'case.stage_changed',
          payload: { case_id: 'k1', occurred_at: '2026-10-21T10:00:00Z' },
          created_at: '2026-10-21T10:00:01Z',
        },
        {
          id: 2,
          account_id: 'acct-2',
          event: 'contact.opted_out',
          payload: { contact_id: 'c1' },
          created_at: '2026-10-21T10:00:02Z',
        },
      ],
      error: null,
    });
    const res = await drainWebhookOutbox(db);
    expect(rpc).toHaveBeenCalledWith('webhook_outbox_claim_turns', {
      p_limit: OUTBOX_BATCH_SIZE,
      p_per_account: OUTBOX_ACCOUNT_SHARE,
      p_skip: [],
    });
    expect(OUTBOX_CLAIM_LIMIT).toBe(200);
    expect(OUTBOX_BATCH_SIZE).toBe(10);
    expect(res).toEqual({
      claimed: 2,
      delivered: 2,
      failed: 0,
      stoppedEarly: false,
    });
    expect(deliverSigned).toHaveBeenNthCalledWith(
      1,
      db,
      'acct-1',
      'case.stage_changed',
      {
        id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        event: 'case.stage_changed',
        occurred_at: '2026-10-21T10:00:00Z',
        account_id: 'acct-1',
        data: { case_id: 'k1', occurred_at: '2026-10-21T10:00:00Z' },
      },
      { outbox: true }
    );
    // No occurred_at in the payload: the row's created_at.
    expect(deliverSigned).toHaveBeenNthCalledWith(
      2,
      db,
      'acct-2',
      'contact.opted_out',
      expect.objectContaining({ occurred_at: '2026-10-21T10:00:02Z' }),
      { outbox: true }
    );
  });

  it('skips a row whose event is not in the vocabulary', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    rpc.mockResolvedValue({
      data: [
        { id: 3, account_id: 'a', event: 'nope', payload: {}, created_at: 'x' },
      ],
      error: null,
    });
    expect(await drainWebhookOutbox(db)).toEqual({
      claimed: 1,
      delivered: 0,
      failed: 1,
      stoppedEarly: false,
    });
    expect(deliverSigned).not.toHaveBeenCalled();
  });

  const full = (n: number) => ({
    data: Array.from({ length: n }, (_, i) => ({
      id: i,
      account_id: 'a',
      event: 'case.stage_changed',
      payload: {},
      created_at: 'x',
    })),
    error: null,
  });

  it('stops claiming once the deadline has passed, leaving the rest unclaimed', async () => {
    rpc.mockResolvedValue(full(OUTBOX_BATCH_SIZE));
    let t = 0;
    const now = vi.fn(() => {
      const v = t;
      t += 20_000; // start=0, first check 20s, second check 40s > 30s
      return v;
    });
    const res = await drainWebhookOutbox(db, { deadlineMs: 30_000, now });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(res).toEqual({
      claimed: OUTBOX_BATCH_SIZE,
      delivered: OUTBOX_BATCH_SIZE,
      failed: 0,
      stoppedEarly: true,
    });
  });

  it('stops when a claim returns fewer rows than asked', async () => {
    rpc
      .mockResolvedValueOnce(full(OUTBOX_BATCH_SIZE))
      .mockResolvedValueOnce(full(1))
      .mockResolvedValue(full(0));
    const res = await drainWebhookOutbox(db, { now: () => 0 });
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(res.claimed).toBe(OUTBOX_BATCH_SIZE + 1);
    expect(res.stoppedEarly).toBe(false);
  });

  it('stops at the overall row cap', async () => {
    rpc.mockResolvedValue(full(OUTBOX_BATCH_SIZE));
    const res = await drainWebhookOutbox(db, { now: () => 0 });
    expect(res.claimed).toBe(OUTBOX_CLAIM_LIMIT);
  });

  it('counts a rejected delivery as failed and still delivers the rest', async () => {
    rpc.mockResolvedValueOnce(full(2)).mockResolvedValue(full(0));
    deliverSigned.mockRejectedValueOnce(new Error('boom'));
    const res = await drainWebhookOutbox(db, { now: () => 0 });
    expect(res).toMatchObject({ claimed: 2, delivered: 1, failed: 1 });
  });

  it('gives a row back when its endpoints could not be read, and stops', async () => {
    const ids: unknown[] = [];
    rpc.mockImplementation(async (fn: string, args: { p_id?: unknown }) => {
      if (fn === 'webhook_outbox_release') {
        ids.push(args.p_id);
        return { data: true, error: null };
      }
      return full(OUTBOX_BATCH_SIZE);
    });
    deliverSigned.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const res = await drainWebhookOutbox(db, { now: () => 0 });
    // Only the row nothing was sent for; the delivered ones stay claimed.
    expect(ids).toEqual([1]);
    // One claim: the next would hand the same row out again.
    expect(res).toEqual({
      claimed: OUTBOX_BATCH_SIZE,
      delivered: OUTBOX_BATCH_SIZE - 1,
      failed: 1,
      stoppedEarly: true,
    });
  });

  const row = (id: number, account_id: string) => ({
    id,
    account_id,
    event: 'case.stage_changed',
    payload: {},
    created_at: 'x',
  });

  /** A queue as 333 hands it out: per account, skipping the named. */
  function queue(rows: ReturnType<typeof row>[]) {
    return async (
      fn: string,
      a: { p_limit: number; p_per_account?: number; p_skip?: string[] }
    ) => {
      expect(fn).toBe('webhook_outbox_claim_turns');
      const out: ReturnType<typeof row>[] = [];
      const n = new Map<string, number>();
      for (const r of [...rows]) {
        if (out.length >= a.p_limit || a.p_skip!.includes(r.account_id))
          continue;
        if ((n.get(r.account_id) ?? 0) >= a.p_per_account!) continue;
        n.set(r.account_id, (n.get(r.account_id) ?? 0) + 1);
        rows.splice(rows.indexOf(r), 1);
        out.push(r);
      }
      return { data: out, error: null };
    };
  }

  it('a workspace whose receiver hangs holds no other, and only its share', async () => {
    const slow = Array.from({ length: 50 }, (_, i) => row(i, 'slow'));
    const fast = Array.from({ length: 30 }, (_, i) => row(100 + i, 'fast'));
    const rows = [...slow, ...fast];
    rpc.mockImplementation(queue(rows) as never);
    const open: (() => void)[] = [];
    deliverSigned.mockImplementation((async (_db: unknown, acct: string) => {
      if (acct === 'slow') await new Promise<void>((r) => open.push(r));
      return true;
    }) as never);
    const res = await drainWebhookOutbox(db, { passMs: 60 });
    expect(res).toEqual({
      claimed: 32,
      delivered: 30,
      failed: 0,
      stoppedEarly: true,
    });
    expect(open).toHaveLength(OUTBOX_ACCOUNT_SHARE);
    // The next pass leaves it alone until its rows are sent.
    rows.push(row(200, 'fast'));
    expect(await drainWebhookOutbox(db, { passMs: 60 })).toMatchObject({
      claimed: 1,
      delivered: 1,
    });
    open.forEach((r) => r());
    await new Promise((r) => setTimeout(r, 0));
    deliverSigned.mockImplementation(async () => true);
    expect((await drainWebhookOutbox(db)).claimed).toBe(48);
  });

  it.each([
    ['all of a short queue', 20, 60],
    ['up to the limit', 100, OUTBOX_CLAIM_LIMIT],
  ])(
    'rows sent while a claim runs do not end the pass: %s',
    async (_name, each, claimed) => {
      const rows = ['a', 'b', 'c'].flatMap((acct, n) =>
        Array.from({ length: each }, (_, i) => row(n * 1000 + i, acct))
      );
      const claim = queue(rows);
      const open: (() => void)[] = [];
      // One row ends the wait; the others are sent during the next claim,
      // which still names their workspaces as busy.
      deliverSigned.mockImplementation((async () => {
        await new Promise<void>((r) => open.push(r));
        return true;
      }) as never);
      rpc.mockImplementation((async (fn: string, args: never) => {
        const answer = await claim(fn, args);
        const sendAll = () => open.splice(0).forEach((r) => r());
        sendAll();
        await new Promise((r) => setTimeout(r, 0));
        const last = rows.length === 3 * each - claimed;
        setTimeout(last ? sendAll : () => open.shift()?.(), 0);
        return answer;
      }) as never);
      const res = await drainWebhookOutbox(db, { now: () => 0, passMs: 5000 });
      deliverSigned.mockImplementation(async () => true);
      expect(res).toEqual({
        claimed,
        delivered: claimed,
        failed: 0,
        stoppedEarly: false,
      });
      expect(rows).toHaveLength(3 * each - claimed);
    }
  );

  it('does not spin for a workspace another pass is sending', async () => {
    const rows = Array.from({ length: 10 }, (_, i) => row(i, 'shared'));
    const claim = queue(rows);
    let hold: Promise<void> | null = null;
    let open = () => {};
    let claims = 0;
    rpc.mockImplementation((async (fn: string, args: never) => {
      // A spinning pass never lets a timer run: end it here instead.
      if (++claims > 20) throw new Error('spinning');
      const wait = hold;
      const answer = await claim(fn, args);
      await wait;
      return answer;
    }) as never);

    // The first pass has its two rows but not the answer yet, so a second
    // one takes two more of the same workspace, and hangs on them.
    let arrive = () => {};
    hold = new Promise<void>((r) => (arrive = r));
    const first = drainWebhookOutbox(db, { now: () => 0, passMs: 5000 });
    hold = null;
    deliverSigned.mockImplementation((async () => {
      await new Promise<void>((r) => {
        const before = open;
        open = () => (before(), r());
      });
      return true;
    }) as never);
    expect(await drainWebhookOutbox(db, { passMs: 20 })).toMatchObject({
      claimed: 2,
      delivered: 0,
      stoppedEarly: true,
    });

    deliverSigned.mockImplementation(async () => true);
    arrive();
    expect(await first).toEqual({
      claimed: 2,
      delivered: 2,
      failed: 0,
      stoppedEarly: false,
    });
    // Free again: the rest goes in one pass.
    open();
    await new Promise((r) => setTimeout(r, 0));
    claims = 0;
    expect((await drainWebhookOutbox(db)).claimed).toBe(6);
    expect(rows).toHaveLength(0);
  });

  it('a database before 333 is drained a batch at a time', async () => {
    rpc
      .mockResolvedValueOnce({ data: null, error: { code: 'PGRST202' } })
      .mockResolvedValueOnce(full(OUTBOX_BATCH_SIZE))
      .mockResolvedValueOnce(full(3));
    expect(await drainWebhookOutbox(db)).toMatchObject({
      claimed: OUTBOX_BATCH_SIZE + 3,
      delivered: OUTBOX_BATCH_SIZE + 3,
    });
    expect(rpc).toHaveBeenLastCalledWith('webhook_outbox_claim', {
      p_limit: OUTBOX_BATCH_SIZE,
    });
  });

  it('throws when the claim fails, delivering nothing', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'down' } });
    await expect(drainWebhookOutbox(db)).rejects.toThrow(/claim/);
    expect(deliverSigned).not.toHaveBeenCalled();
  });
});

describe('purgeWebhookOutbox', () => {
  it('returns the purged count', async () => {
    rpc.mockResolvedValue({ data: 4, error: null });
    expect(await purgeWebhookOutbox(db)).toBe(4);
    expect(rpc).toHaveBeenCalledWith('webhook_outbox_purge');
  });

  it('throws on failure', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'down' } });
    await expect(purgeWebhookOutbox(db)).rejects.toThrow(/purge/);
  });
});

describe('the vocabulary covers migration 134', () => {
  it('333 lets an endpoint subscribe to WEBHOOK_EVENTS and nothing else', () => {
    const sql = readFileSync(
      join(process.cwd(), 'supabase/migrations/333_fair_webhooks.sql'),
      'utf8'
    );
    const list = sql.match(/NEW\.events <@ ARRAY\[([^\]]+)\]/)![1];
    expect([...list.matchAll(/'([a-z_.]+)'/g)].map((m) => m[1]).sort()).toEqual(
      [...WEBHOOK_EVENTS].sort()
    );
  });

  it('every event 134 enqueues is a WEBHOOK_EVENTS entry', () => {
    const sql = readFileSync(
      join(process.cwd(), 'supabase/migrations/134_compass_case_sync.sql'),
      'utf8'
    );
    const enqueued = [
      ...sql.matchAll(/webhook_enqueue\([^,]+,\s*'([a-z_.]+)'/g),
    ].map((m) => m[1]);
    expect(enqueued).toHaveLength(6);
    for (const e of enqueued)
      expect(WEBHOOK_EVENTS as readonly string[]).toContain(e);
  });

  it('the event 184 enqueues is an outbox event', () => {
    const sql = readFileSync(
      join(process.cwd(), 'supabase/migrations/184_case_files_compass.sql'),
      'utf8'
    );
    const enqueued = [
      ...sql.matchAll(/webhook_enqueue\([^,]+,\s*'([a-z_.]+)'/g),
    ].map((m) => m[1]);
    expect(enqueued).toEqual(['case.file_ready']);
    expect(OUTBOX_EVENTS as readonly string[]).toContain('case.file_ready');
  });
});
