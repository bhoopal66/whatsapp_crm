import { describe, expect, it } from 'vitest';

import { FairQueue, QueueFullError } from './fair-queue';

describe('FairQueue', () => {
  it('a full lane refuses its own jobs and no other lane of its key', async () => {
    const q = new FairQueue({
      total: 1,
      perKey: 1,
      maxWaiting: 2,
      maxWaitingPerKey: 10,
    });
    const ran: string[] = [];
    let release = () => {};
    const job = (name: string) => async () => {
      ran.push(name);
      if (name === 'held') await new Promise<void>((r) => (release = r));
    };
    const jobs = [
      q.run('acct', 'slow', job('held')),
      q.run('acct', 'slow', job('s1')),
      q.run('acct', 'slow', job('s2')),
    ];
    await expect(q.run('acct', 'slow', job('s3'))).rejects.toThrow(
      QueueFullError
    );
    jobs.push(q.run('acct', 'good', job('g1')));
    jobs.push(q.run('other', 'slow', job('o1')));
    release();
    await Promise.all(jobs);
    expect(ran).toEqual(['held', 's1', 'o1', 's2', 'g1']);
    // Room again once they ran.
    await q.run('acct', 'slow', job('s4'));
    expect(ran).toContain('s4');
  });

  it('a key with its whole share waiting refuses every lane, and no other key', async () => {
    const q = new FairQueue({
      total: 1,
      perKey: 1,
      maxWaiting: 3,
      maxWaitingPerKey: 4,
    });
    const ran: string[] = [];
    let release = () => {};
    const job = (name: string) => async () => {
      ran.push(name);
      if (name === 'held') await new Promise<void>((r) => (release = r));
    };
    const jobs = [q.run('acct', 'a', job('held'))];
    // Four waiting over two lanes, neither lane full.
    for (const name of ['a1', 'b1', 'a2', 'b2'])
      jobs.push(q.run('acct', name[0], job(name)));
    await expect(q.run('acct', 'c', job('c1'))).rejects.toThrow(QueueFullError);
    await expect(q.run('acct', 'a', job('a3'))).rejects.toThrow(QueueFullError);
    jobs.push(q.run('other', 'c', job('o1')));
    release();
    await Promise.all(jobs);
    // Keys in turns; within a key the oldest job of a lane not running
    // (nothing runs when 'held' ends).
    expect(ran).toEqual(['held', 'a1', 'o1', 'b1', 'a2', 'b2']);
    // Room again once they ran.
    await q.run('acct', 'c', job('c2'));
    expect(ran).toContain('c2');
  });

  it('keeps every lane in its own order through a long burst', async () => {
    const q = new FairQueue({
      total: 2,
      perKey: 2,
      maxWaiting: 5000,
      maxWaitingPerKey: 20_000,
    });
    const ran: string[] = [];
    const jobs: Promise<void>[] = [];
    for (let i = 0; i < 5000; i++)
      for (const lane of ['x', 'y', 'z'])
        jobs.push(
          q.run('acct', lane, async () => {
            ran.push(`${lane}${i}`);
          })
        );
    await Promise.all(jobs);
    expect(ran).toHaveLength(15_000);
    for (const lane of ['x', 'y', 'z']) {
      const order = ran.filter((r) => r[0] === lane).map((r) => +r.slice(1));
      expect(order).toEqual([...order].sort((a, b) => a - b));
    }
  });
});
