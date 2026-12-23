import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ process: vi.fn(), settle: vi.fn() }));

vi.mock('@/lib/edge', () => ({
  confirmAccepted: vi.fn(),
  releaseAccepted: vi.fn(),
}));
vi.mock('./inbound-events', () => ({ processInboundEvent: h.process }));
vi.mock('./webhook-inbox', () => ({ settleInboundEvent: h.settle }));

import { runDeliveredEvents, runRecordedEvent } from './inbound-delivery';

describe('runDeliveredEvents', () => {
  it('hands the attempt over, so a redelivery after a failure is a retry', async () => {
    h.settle.mockResolvedValue('done');
    h.process.mockResolvedValue({ outcome: 'done' });
    const config = { id: 'ch-1' };
    const recorded = [1, 2].map((attempt) => ({
      event: { config, decision: {} },
      id: `row-${attempt}`,
      attempt,
      state: 'claimed',
    }));
    await runDeliveredEvents(
      {} as never,
      recorded as unknown as Parameters<typeof runDeliveredEvents>[1],
      []
    );
    expect(h.process.mock.calls.map((c) => c[1])).toEqual([
      { config, later: [], attempt: 1 },
      { config, later: [], attempt: 2 },
    ]);
  });
});

describe('runRecordedEvent', () => {
  const recorded = {
    event: { kind: 'message' },
    id: 'row-1',
    attempt: 1,
    state: 'new',
  } as unknown as Parameters<typeof runRecordedEvent>[0];

  it('settles the row with the outcome, and says whether it is done', async () => {
    const failed = { outcome: 'failed', reason: 'conversation unavailable' };
    h.process.mockResolvedValueOnce(failed);
    h.settle.mockResolvedValueOnce('retry');
    expect(await runRecordedEvent(recorded, {}, [])).toEqual({
      done: false,
      known: false,
      settled: 'retry',
    });
    expect(h.settle).toHaveBeenLastCalledWith('row-1', 1, failed);

    // Done, though its row could not be marked so.
    h.process.mockResolvedValueOnce({ outcome: 'done' });
    h.settle.mockResolvedValueOnce(null);
    expect(await runRecordedEvent(recorded, {}, [])).toEqual({
      done: true,
      known: false,
      settled: null,
    });

    // The CRM had this message: done all the same.
    h.process.mockResolvedValueOnce({ outcome: 'done', known: true });
    h.settle.mockResolvedValueOnce('done');
    expect(await runRecordedEvent(recorded, {}, [])).toEqual({
      done: true,
      known: true,
      settled: 'done',
    });
  });
});
