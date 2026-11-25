import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clearMediaViewers,
  mediaViewer,
  VIEWER_CACHE_MAX,
  VIEWER_TTL_MS,
} from './media-viewer';

const A = { accountId: 'A', role: 'agent' as const };
const B = { accountId: 'B', role: 'agent' as const };
let t = 0;
const now = () => t;

beforeEach(() => {
  clearMediaViewers();
  t = 1_000_000;
});

describe('mediaViewer', () => {
  it('checks once for a burst of files', async () => {
    const load = vi.fn(async () => A);
    await Promise.all(
      Array.from({ length: 30 }, () => mediaViewer('tok', 'A', load, now))
    );
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('keeps an answer at most 30 seconds', async () => {
    expect(VIEWER_TTL_MS).toBeLessThanOrEqual(30_000);
    const load = vi.fn(async () => A);
    await mediaViewer('tok', 'A', load, now);
    t += VIEWER_TTL_MS;
    await mediaViewer('tok', 'A', load, now);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('never answers one session with another', async () => {
    expect(await mediaViewer('one', 'A', async () => A, now)).toBe(A);
    expect(await mediaViewer('two', 'B', async () => B, now)).toBe(B);
  });

  it('asks again, once, after a workspace switch', async () => {
    await mediaViewer('tok', 'A', async () => A, now);
    t += 5_000;
    const load = vi.fn(async () => B);
    const got = await Promise.all(
      Array.from({ length: 5 }, () => mediaViewer('tok', 'B', load, now))
    );
    expect(got).toEqual([B, B, B, B, B]);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('never keeps a failure', async () => {
    const fail = async () => {
      throw new Error('signed out');
    };
    await expect(mediaViewer('tok', 'A', fail, now)).rejects.toThrow();
    expect(await mediaViewer('tok', 'A', async () => A, now)).toBe(A);
  });

  it('is bounded', async () => {
    for (let i = 0; i <= VIEWER_CACHE_MAX; i++) {
      await mediaViewer(`t${i}`, 'A', async () => A, now);
    }
    const load = vi.fn(async () => A);
    await mediaViewer('t0', 'A', load, now);
    expect(load).toHaveBeenCalledTimes(1);
  });
});
