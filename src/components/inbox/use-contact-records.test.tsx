import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The chip loader: batches in list order, each contact asked once, a
// failed read retried with a growing wait, everything re-read on refresh.
vi.mock('react', async (importOriginal) => {
  const { mockReact } = await import('@/test/hook-renderer');
  return mockReact(await importOriginal<typeof import('react')>());
});
vi.mock('next-intl', () => ({ useTranslations: () => (k: string) => k }));
const fetchRecords = vi.hoisted(() => vi.fn());
vi.mock('@/lib/inbox/record-chips', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/inbox/record-chips')>()),
  fetchContactRecords: fetchRecords,
}));

import { render, resetHooks } from '@/test/hook-renderer';

import {
  RECORDS_REFRESH_MS,
  RECORDS_RETRY_MS,
  useContactRecords,
} from './record-chips';

const ids = (n: number, from = 0) =>
  Array.from({ length: n }, (_, i) => `c${from + i}`);
const empty = { cases: [], deals: [] };
const answer = (batch: string[]) =>
  new Map(batch.map((id) => [id, { ...empty }]));
/** Let the loader's awaits run. */
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

beforeEach(() => {
  vi.useFakeTimers();
  resetHooks();
  fetchRecords.mockReset();
  fetchRecords.mockImplementation(async (batch: string[]) => answer(batch));
});
afterEach(() => {
  vi.useRealTimers();
});

describe('useContactRecords', () => {
  it('reads in batches of 100, top of the list first, one at a time', async () => {
    const list = ids(150);
    render(() => useContactRecords(list));
    expect(fetchRecords).toHaveBeenCalledTimes(1);
    expect(fetchRecords.mock.calls[0][0]).toEqual(list.slice(0, 100));
    await flush();
    expect(fetchRecords).toHaveBeenCalledTimes(2);
    expect(fetchRecords.mock.calls[1][0]).toEqual(list.slice(100));
    await flush();
    expect(render(() => useContactRecords(list)).size).toBe(150);
  });

  it('asks each contact once, and only the new ones when rows change', async () => {
    render(() => useContactRecords(['c1', 'c2']));
    await flush();
    render(() => useContactRecords(['c1', 'c2']));
    render(() => useContactRecords(['c2', 'c1', 'c3']));
    await flush();
    expect(fetchRecords.mock.calls.map((c) => c[0])).toEqual([
      ['c1', 'c2'],
      ['c3'],
    ]);
  });

  it('retries a failed read after a wait that doubles', async () => {
    fetchRecords.mockRejectedValueOnce(new Error('down'));
    fetchRecords.mockRejectedValueOnce(new Error('down'));
    render(() => useContactRecords(['c1']));
    await flush();
    expect(fetchRecords).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(RECORDS_RETRY_MS);
    render(() => useContactRecords(['c1']));
    expect(fetchRecords).toHaveBeenCalledTimes(2);
    await flush();
    // The second failure waits twice as long.
    await vi.advanceTimersByTimeAsync(RECORDS_RETRY_MS);
    render(() => useContactRecords(['c1']));
    expect(fetchRecords).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(RECORDS_RETRY_MS);
    render(() => useContactRecords(['c1']));
    expect(fetchRecords).toHaveBeenCalledTimes(3);
    await flush();
    expect(render(() => useContactRecords(['c1'])).has('c1')).toBe(true);
  });

  it('reads everything again on the refresh', async () => {
    render(() => useContactRecords(['c1', 'c2']));
    await flush();
    await vi.advanceTimersByTimeAsync(RECORDS_REFRESH_MS);
    render(() => useContactRecords(['c1', 'c2']));
    expect(fetchRecords).toHaveBeenCalledTimes(2);
    expect(fetchRecords.mock.calls[1][0]).toEqual(['c1', 'c2']);
  });
});
