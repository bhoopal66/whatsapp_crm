import { describe, expect, it } from 'vitest';

import { FairQueue, QueueFullError } from './fair-queue';

describe('FairQueue', () => {
  it('a full lane refuses its own jobs and no other lane of its key', async () => {
    const q = new FairQueue({ total: 1, perKey: 1, maxWaiting: 2 });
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
});
