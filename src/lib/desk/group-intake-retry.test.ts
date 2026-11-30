import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// runGroupIntakeRetry: claim due failed group files (372), re-run each
// through processGroupFile, never throw. The store and the re-run are
// fakes; the admin answers the number's row.

import {
  GROUP_RETRY_BATCH,
  GROUP_RETRY_DELAYS_MIN,
  groupRetryDelayMs,
  runGroupIntakeRetry,
  type GroupRetryDeps,
} from './group-intake-retry';
import {
  DeskGroupIntakeStore,
  type GroupRetryClaim,
} from './group-intake-store';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const CHANNEL = '00000000-0000-4000-8000-0000000000c1';

function claim(over: Partial<GroupRetryClaim> = {}): GroupRetryClaim {
  return {
    accountId: ACCOUNT,
    groupMessageId: '00000000-0000-4000-8000-0000000000m1',
    waMessageId: 'wamid-1',
    waGroupId: '120363000000000001@g.us',
    channelId: CHANNEL,
    retryCount: 1,
    ...over,
  };
}

const CONFIG = {
  id: CHANNEL,
  account_id: ACCOUNT,
  provider: 'whapi',
  label: null,
  phone_number_id: 'p1',
  waba_id: null,
  access_token: 'not-decrypted-here',
  app_secret: null,
  is_primary: true,
  mirror_inbound_media: true,
  status: 'connected',
};

function fakeAdmin(
  answer: { data: unknown; error: unknown } = { data: CONFIG, error: null }
) {
  const eqs: [string, unknown][] = [];
  const chain = {
    select: () => chain,
    eq: (col: string, v: unknown) => {
      eqs.push([col, v]);
      return chain;
    },
    maybeSingle: vi.fn(async () => answer),
  };
  const admin = {
    from: vi.fn(() => chain),
    rpc: vi.fn(),
    storage: {},
  } as unknown as GroupRetryDeps['admin'];
  return { admin, eqs, chain };
}

let errors: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => errors.mockRestore());

describe('groupRetryDelayMs (372 desk_group_retry_delay)', () => {
  it('waits 5, 15 then 40 minutes, within the hour', () => {
    expect(groupRetryDelayMs(1)).toBe(5 * 60_000);
    expect(groupRetryDelayMs(2)).toBe(15 * 60_000);
    expect(groupRetryDelayMs(3)).toBe(40 * 60_000);
    expect(GROUP_RETRY_DELAYS_MIN.reduce((a, b) => a + b, 0)).toBe(60);
  });

  it('stops after the third retry', () => {
    expect(groupRetryDelayMs(4)).toBeNull();
    expect(groupRetryDelayMs(0)).toBeNull();
    expect(groupRetryDelayMs(-1)).toBeNull();
    expect(groupRetryDelayMs(1.5)).toBeNull();
  });
});

/** A claim fake answering each call with the next batch, then nothing. */
function queue(...batches: GroupRetryClaim[][]) {
  const left = [...batches];
  return vi.fn(async (_limit: number) => left.shift() ?? []);
}

describe('runGroupIntakeRetry', () => {
  it('claims a batch and re-runs each through the inbound path', async () => {
    const { admin, eqs } = fakeAdmin();
    const claimRetries = queue([claim()]);
    const process = vi.fn(async () => undefined);
    const summary = await runGroupIntakeRetry({
      admin,
      store: { claimRetries },
      process,
    });
    // One row at a time, claimed just before its re-run.
    expect(claimRetries).toHaveBeenCalledWith(1);
    expect(summary).toEqual({ claimed: 1, rerun: 1, skipped: 0, failed: 0 });
    expect(eqs).toEqual([
      ['id', CHANNEL],
      ['account_id', ACCOUNT],
    ]);
    expect(process).toHaveBeenCalledTimes(1);
    const [deps, ref] = process.mock.calls[0] as unknown as [
      { admin: unknown; channel: unknown; loadChannel: unknown },
      unknown,
    ];
    expect(deps.admin).toBe(admin);
    expect(deps.channel).toEqual({ id: CHANNEL, accountId: ACCOUNT });
    // Lazy, as on the inbound path: nothing is decrypted unless a reply goes.
    expect(typeof deps.loadChannel).toBe('function');
    expect(ref).toEqual({
      id: 'wamid-1',
      waGroupId: '120363000000000001@g.us',
    });
  });

  it('skips a claim whose group has no number or whose number is gone', async () => {
    const { admin } = fakeAdmin({ data: null, error: null });
    const process = vi.fn(async () => undefined);
    const summary = await runGroupIntakeRetry({
      admin,
      store: {
        claimRetries: queue([claim({ channelId: null })], [claim()]),
      },
      process,
    });
    expect(process).not.toHaveBeenCalled();
    expect(summary).toEqual({ claimed: 2, rerun: 0, skipped: 2, failed: 0 });
  });

  it('never throws: a failed claim, read or re-run is only counted and logged', async () => {
    const { admin } = fakeAdmin();
    await expect(
      runGroupIntakeRetry({
        admin,
        store: {
          claimRetries: async () => {
            throw Object.assign(new Error('boom +971500000000'), {
              code: 'PGRST301',
            });
          },
        },
      })
    ).resolves.toEqual({ claimed: 0, rerun: 0, skipped: 0, failed: 0 });
    expect(errors).toHaveBeenCalledWith(
      '[desk-group] retry claim failed: PGRST301'
    );

    const bad = fakeAdmin({ data: null, error: { code: '57014' } });
    const process = vi.fn(async () => {
      throw new Error('caption text');
    });
    const summary = await runGroupIntakeRetry({
      admin: bad.admin,
      store: { claimRetries: queue([claim()]) },
      process,
    });
    expect(summary.failed).toBe(1);
    const good = fakeAdmin();
    const s2 = await runGroupIntakeRetry({
      admin: good.admin,
      store: {
        claimRetries: queue([claim()], [claim({ waMessageId: 'wamid-2' })]),
      },
      process,
    });
    expect(s2).toEqual({ claimed: 2, rerun: 0, skipped: 0, failed: 2 });
    expect(process).toHaveBeenCalledTimes(2);
    // Codes only: no text from the error reaches the log.
    for (const call of errors.mock.calls) {
      expect(String(call[0])).not.toMatch(/971|caption|boom/);
    }
  });

  it('claims nothing more once the time budget is spent, so no retry is lost', async () => {
    const { admin } = fakeAdmin();
    let t = 0;
    const process = vi.fn(async () => {
      t += 20_000;
    });
    const claimRetries = queue(
      [claim()],
      [claim({ waMessageId: 'wamid-2' })],
      [claim({ waMessageId: 'wamid-3' })]
    );
    const summary = await runGroupIntakeRetry({
      admin,
      store: { claimRetries },
      process,
      now: () => t,
      budgetMs: 30_000,
    });
    expect(process).toHaveBeenCalledTimes(2);
    // The third row was never claimed: it keeps its retry for the next run.
    expect(claimRetries).toHaveBeenCalledTimes(2);
    expect(summary).toEqual({ claimed: 2, rerun: 2, skipped: 0, failed: 0 });
  });

  it('stops at the batch size', async () => {
    const { admin } = fakeAdmin();
    const claimRetries = vi.fn(async () => [claim()]);
    const summary = await runGroupIntakeRetry({
      admin,
      store: { claimRetries },
      process: vi.fn(async () => undefined),
    });
    expect(claimRetries).toHaveBeenCalledTimes(GROUP_RETRY_BATCH);
    expect(summary.rerun).toBe(GROUP_RETRY_BATCH);
  });
});

describe('DeskGroupIntakeStore.claimRetries', () => {
  it('calls 372 claim with the clock and maps its rows', async () => {
    const rpc = vi.fn(async () => ({
      data: [
        {
          account_id: ACCOUNT,
          group_message_id: 'gm-1',
          wa_message_id: 'wamid-1',
          wa_group_id: 'g@g.us',
          channel_id: null,
          retry_count: 2,
        },
      ],
      error: null,
    }));
    const store = new DeskGroupIntakeStore(
      { rpc } as never,
      () => new Date('2026-11-30T10:00:00Z')
    );
    await expect(store.claimRetries(10)).resolves.toEqual([
      {
        accountId: ACCOUNT,
        groupMessageId: 'gm-1',
        waMessageId: 'wamid-1',
        waGroupId: 'g@g.us',
        channelId: null,
        retryCount: 2,
      },
    ]);
    expect(rpc).toHaveBeenCalledWith('desk_group_retry_claim', {
      p_now: '2026-11-30T10:00:00.000Z',
      p_limit: 10,
    });
  });
});
