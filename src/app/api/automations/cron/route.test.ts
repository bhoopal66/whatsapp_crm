import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Every test re-imports the whole cron route after `vi.resetModules()`
// (the per-process throttles must start fresh). On a busy machine that
// import alone can pass vitest's default 5 s, and a timed-out test then
// leaks its after() work into the next ones. The assertions do not
// depend on wall time (timers are faked), only the import does.
vi.setConfig({ testTimeout: 30_000 });

const h = vi.hoisted(() => ({
  due: [] as Record<string, unknown>[],
  dueError: null as { message: string } | null,
  resume: vi.fn(),
  health: vi.fn(),
  lapse: vi.fn(),
  seatAccess: vi.fn(),
  sweep: vi.fn(),
  rpc: vi.fn(),
  journeyTick: vi.fn(),
  timeBased: vi.fn(),
  reconcile: vi.fn(),
  submissionGroups: vi.fn(),
  caseSla: vi.fn(),
  caseSweep: vi.fn(),
  caseRules: vi.fn(),
  memoryExpire: vi.fn(),
  kbGap: vi.fn(),
  kbLearn: vi.fn(),
  inboxTick: vi.fn(),
  outboxDrain: vi.fn(),
  outboxPurge: vi.fn(),
  keyPurge: vi.fn(),
  pbx: vi.fn(),
  chatFiles: vi.fn(),
  mediaRetry: vi.fn(),
  waHistory: vi.fn(),
  push: vi.fn(),
  recurring: vi.fn(),
  hrSweep: vi.fn(),
  automsgDrain: vi.fn(),
  notetaker: vi.fn(),
  docTick: vi.fn(),
  autoReviews: vi.fn(),
  staffAlerts: vi.fn(),
  toSubmit: vi.fn(),
  unfundedStaff: vi.fn(),
  fundingMessages: vi.fn(),
  changeChecks: vi.fn(),
  caseAgents: vi.fn(),
  ownerDrafts: vi.fn(),
  groupRetry: vi.fn(),
  personalHistory: vi.fn(),
  missedMessages: vi.fn(),
  personalGroups: vi.fn(),
  automsgNudges: vi.fn(),
  responseSweep: vi.fn(),
  interrupted: vi.fn(),
  claims: [] as unknown[],
  /** The claim-purge's calls and the error it should meet. */
  purge: {
    calls: [] as string[],
    selectError: null as { message: string } | null,
    deleteError: null as { message: string } | null,
    edge: null as string | null,
  },
  afterCallbacks: [] as (() => Promise<void>)[],
}));

vi.mock('next/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next/server')>();
  return {
    ...actual,
    after: (cb: () => Promise<void>) => {
      h.afterCallbacks.push(cb);
    },
  };
});

vi.mock('@/lib/automations/admin-client', () => ({
  supabaseAdmin: () => ({
    rpc: h.rpc,
    from: (table: string) => {
      if (table === 'automation_time_runs') {
        const done = (name: string, error: unknown) => {
          h.purge.calls.push(name);
          return Promise.resolve({ error });
        };
        const sel: Record<string, unknown> = {
          select: () => sel,
          lt: () => sel,
          order: () => sel,
          range: () => {
            h.purge.calls.push('select');
            return Promise.resolve({
              data: h.purge.edge ? [{ created_at: h.purge.edge }] : [],
              error: h.purge.selectError,
            });
          },
          delete: () => ({
            lte: () => done('delete-lte', h.purge.deleteError),
            lt: () => done('delete-lt', h.purge.deleteError),
          }),
        };
        return sel;
      }
      let excluded = '';
      const builder: Record<string, unknown> = {
        not: (_c: string, _op: string, list: string) => (
          (excluded = list),
          builder
        ),
        select: () => builder,
        eq: () => builder,
        lte: () => builder,
        order: () => builder,
        update: (p: unknown) => (h.claims.push(p), builder),
        limit: (n: number) =>
          Promise.resolve({
            data: h.dueError
              ? null
              : h.due
                  .filter((r) => !excluded.includes(String(r.account_id)))
                  .slice(0, n),
            error: h.dueError,
          }),
        maybeSingle: () => Promise.resolve({ data: { id: 'x' }, error: null }),
      };
      return builder;
    },
  }),
}));

vi.mock('@/lib/automations/engine', () => ({
  resumePendingExecution: h.resume,
  failInterruptedExecutions: h.interrupted,
}));

// Real `everyInterval`, stubbed sweep.
vi.mock('@/lib/whatsapp/channel-health', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runChannelHealthCheck: h.health,
}));

vi.mock('@/lib/meetings/lapse', () => ({
  runMeetingLapseSweep: h.lapse,
  runSeatAccessSweep: h.seatAccess,
}));

vi.mock('@/lib/team-activity/alert-sweep', () => ({
  runTeamActivityAlertSweep: h.sweep,
}));

vi.mock('@/lib/automations/time-based-run', () => ({
  runTimeBasedAutomations: h.timeBased,
}));
vi.mock('@/lib/journeys/host/tick', () => ({
  runJourneyTick: h.journeyTick,
}));

vi.mock('@/lib/deal-rooms/reconcile', () => ({
  reconcileCreatingRooms: h.reconcile,
}));
vi.mock('@/lib/submission-groups/cron', () => ({
  runSubmissionGroupsCron: h.submissionGroups,
}));
vi.mock('@/lib/cases/cron', () => ({
  evaluateCaseSla: h.caseSla,
  sweepCaseGroupEnds: h.caseSweep,
}));
vi.mock('@/lib/cases/server', () => ({
  caseSlaStore: () => 'sla-store',
  caseStore: (accountId?: string) => `case-store:${accountId ?? 'all'}`,
}));
vi.mock('@/lib/cases/rules', () => ({
  runCaseRulesSweep: h.caseRules,
}));
vi.mock('@/lib/memory/server', () => ({
  memoryStore: () => ({ expireDue: h.memoryExpire }),
}));
vi.mock('@/lib/kb/gap-recompute', () => ({
  runKbGapRecomputePass: h.kbGap,
}));
vi.mock('@/lib/kb/learn-run', () => ({
  runKbLearning: h.kbLearn,
}));
vi.mock('@/lib/whatsapp/inbound-drain', () => ({
  runInboundQueueTick: h.inboxTick,
}));
vi.mock('@/lib/webhooks/outbox', () => ({
  drainWebhookOutbox: h.outboxDrain,
  purgeWebhookOutbox: h.outboxPurge,
}));
vi.mock('@/lib/api/v1/message-keys', () => ({
  purgeMessageKeys: h.keyPurge,
}));
vi.mock('@/lib/pbx/housekeeping', () => ({ runPbxCron: h.pbx }));
vi.mock('@/lib/doc-reading/server', () => ({
  runDocReadingTickNow: h.docTick,
}));
vi.mock('@/lib/agent-reviews/auto-server', () => ({
  runAutoReviewsNow: h.autoReviews,
}));
vi.mock('@/lib/staff-alerts/runner', () => ({
  runStaffAlerts: h.staffAlerts,
}));
vi.mock('@/lib/staff-alerts/to-submit-run', () => ({
  runToSubmitAlerts: h.toSubmit,
}));
vi.mock('@/lib/staff-alerts/unfunded-run', () => ({
  runUnfundedStaff: h.unfundedStaff,
}));
vi.mock('@/lib/cases/funding-run', () => ({
  runFundingMessages: h.fundingMessages,
}));
vi.mock('@/lib/agent-work/agents/runner', () => ({
  runCaseAgents: h.caseAgents,
}));
vi.mock('@/lib/ai/owner-drafts', () => ({
  runOwnerDrafts: h.ownerDrafts,
}));
vi.mock('@/lib/change-checks/runner', () => ({
  runChangeChecks: h.changeChecks,
}));
vi.mock('@/lib/chat/file-cleanup', () => ({ runChatFileSweep: h.chatFiles }));
vi.mock('@/lib/whatsapp/inbound-media-retry', () => ({
  runInboundMediaRetry: h.mediaRetry,
}));
vi.mock('@/lib/wa-history/housekeeping', () => ({
  runWaHistoryHousekeeping: h.waHistory,
}));
vi.mock('@/lib/push/dispatch', () => ({ dispatchPush: h.push }));
vi.mock('@/lib/calendar/reminders', () => ({
  runRecurringReminders: h.recurring,
}));
vi.mock('@/lib/hr/sweep', () => ({ runHrSweep: h.hrSweep }));
vi.mock('@/lib/response-times/sweep', () => ({
  runResponseEscalationSweep: h.responseSweep,
}));
vi.mock('@/lib/hr/automsg/drain', () => ({
  runHrAutomsgDrain: h.automsgDrain,
  runHrAutomsgNudges: h.automsgNudges,
}));
vi.mock('@/lib/notetaker/sessions', () => ({
  refreshLiveSessions: h.notetaker,
}));
vi.mock('@/lib/desk/group-intake-retry', () => ({
  runGroupIntakeRetry: h.groupRetry,
}));
vi.mock('@/lib/whatsapp/personal-history-import', () => ({
  runPersonalHistoryImportTick: h.personalHistory,
}));
vi.mock('@/lib/whatsapp/missed-messages', () => ({
  runMissedMessages: h.missedMessages,
}));
vi.mock('@/lib/groups/personal-group-import', () => ({
  runPersonalGroupImportTick: h.personalGroups,
}));

/** Calls of one RPC: the edge purge, push purge and calendar sweep share `rpc`. */
const rpcCalls = (name: string) =>
  h.rpc.mock.calls.filter((c) => c[0] === name);

function req() {
  return new Request('http://localhost/api/automations/cron', {
    headers: { 'x-cron-secret': 's3cret' },
  });
}

async function runAfter() {
  const callbacks = h.afterCallbacks.splice(0);
  for (const cb of callbacks) await cb();
}

const NO_REVIEWS = { done: 0, skipped: 0, retried: 0, failed: 0, paused: [] };
const NO_ALERTS = { queued: 0, sent: 0, failed: 0, skipped: 0, retried: 0 };
const NO_CHECKS = {
  scanned: 0,
  found: 0,
  notified: 0,
  resolved: 0,
  skipped: 0,
  failed: 0,
};
const NO_DRAFTS = {
  accounts: 0,
  candidates: 0,
  drafted: 0,
  skipped: 0,
  failed: 0,
};
const NO_AGENTS = {
  workspaces: 0,
  proposed: 0,
  refused: 0,
  skipped: 0,
  failed: 0,
};

beforeEach(() => {
  process.env.AUTOMATION_CRON_SECRET = 's3cret';
  h.due = [];
  h.dueError = null;
  h.afterCallbacks = [];
  h.resume.mockReset().mockResolvedValue(undefined);
  h.health
    .mockReset()
    .mockResolvedValue({ checked: 1, changed: 0, notified: 0, failed: 0 });
  h.lapse.mockReset().mockResolvedValue({ checked: 0, ended: 0 });
  h.seatAccess.mockReset().mockResolvedValue({ checked: 0, cut: 0 });
  h.sweep.mockReset().mockResolvedValue({ alerts: 0, notifications: 0 });
  h.responseSweep.mockReset().mockResolvedValue({
    accounts: 0,
    failed: 0,
    chats: 0,
    notifications: 0,
  });
  h.rpc.mockReset().mockResolvedValue({ data: 3, error: null });
  h.pbx.mockReset().mockResolvedValue({ outOfTime: [], errors: {} });
  h.push.mockReset().mockResolvedValue({
    claimed: 0,
    sent: 0,
    held: 0,
    skipped: 0,
    failed: 0,
  });
  h.recurring.mockReset().mockResolvedValue(0);
  h.hrSweep.mockReset().mockResolvedValue({ created: 0, skipped: 0 });
  h.automsgDrain.mockReset().mockResolvedValue(null);
  h.notetaker
    .mockReset()
    .mockResolvedValue({ checked: 0, finished: 0, failed: 0 });
  h.docTick
    .mockReset()
    .mockResolvedValue({ claimed: 0, settled: {}, stoppedEarly: false });
  h.autoReviews.mockReset().mockResolvedValue(NO_REVIEWS);
  h.staffAlerts.mockReset().mockResolvedValue(NO_ALERTS);
  h.toSubmit.mockReset().mockResolvedValue({ sent: 0, failed: 0 });
  h.unfundedStaff.mockReset().mockResolvedValue({ sent: 0, failed: 0 });
  h.fundingMessages
    .mockReset()
    .mockResolvedValue({ sent: 0, held: 0, failed: 0 });
  h.changeChecks.mockReset().mockResolvedValue(NO_CHECKS);
  h.caseAgents.mockReset().mockResolvedValue(NO_AGENTS);
  h.ownerDrafts.mockReset().mockResolvedValue(NO_DRAFTS);
  h.automsgNudges.mockReset().mockResolvedValue(0);
  h.personalHistory.mockReset().mockResolvedValue(undefined);
  h.missedMessages.mockReset().mockResolvedValue(null);
  h.personalGroups.mockReset().mockResolvedValue(undefined);
  h.groupRetry
    .mockReset()
    .mockResolvedValue({ claimed: 0, rerun: 0, skipped: 0, failed: 0 });
  h.submissionGroups.mockReset().mockResolvedValue({ errors: [] });
  h.caseSla.mockReset().mockResolvedValue({
    evaluated: 0,
    changes: [],
    errors: [],
    stoppedEarly: false,
  });
  h.caseRules.mockReset().mockResolvedValue({
    ok: true,
    fired: 0,
    runs: 0,
    noActivity: 0,
    slaOverdue: 0,
  });
  h.caseSweep
    .mockReset()
    .mockResolvedValue({ attempted: 0, results: [], stopped: false });
  h.memoryExpire.mockReset().mockResolvedValue(0);
  h.kbGap.mockReset().mockResolvedValue({ accounts: 0, failed: 0 });
  h.kbLearn.mockReset().mockResolvedValue({ accounts: 0, drafted: 0 });
  h.inboxTick.mockReset().mockResolvedValue(undefined);
  h.outboxDrain.mockReset().mockResolvedValue({ claimed: 0, delivered: 0 });
  h.outboxPurge.mockReset().mockResolvedValue(0);
  h.keyPurge.mockReset().mockResolvedValue(undefined);
  h.chatFiles
    .mockReset()
    .mockResolvedValue({ found: 0, deleted: 0, failed: [] });
  h.mediaRetry
    .mockReset()
    .mockResolvedValue({ found: 0, tried: 0, stored: 0, results: [] });
  h.waHistory.mockReset().mockResolvedValue({ errors: {} });
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-29T13:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('GET /api/automations/cron — the personal-number imports', () => {
  it('runs the group import only after the 191 history import has finished', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    const log: string[] = [];
    h.personalHistory.mockImplementation(async () => {
      log.push('history:start');
      await new Promise((r) => setTimeout(r, 1_000));
      log.push('history:end');
    });
    h.personalGroups.mockImplementation(async () => {
      log.push('groups:start');
    });
    await GET(req());
    // Every after() callback runs side by side, as in production.
    const all = Promise.all(h.afterCallbacks.splice(0).map((cb) => cb()));
    await vi.advanceTimersByTimeAsync(2_000);
    await all;
    expect(log).toEqual(['history:start', 'history:end', 'groups:start']);
  });

  it('still runs the group import when the history import throws', async () => {
    vi.resetModules();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { GET } = await import('./route');
    h.personalHistory.mockRejectedValue(new Error('boom'));
    await GET(req());
    await runAfter();
    expect(h.personalGroups).toHaveBeenCalledTimes(1);
  });
});

describe('GET /api/automations/cron — the messages a number missed', () => {
  it('works one number a minute, and none while the last one is still at it', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    let finish = () => {};
    h.missedMessages.mockImplementation(
      () => new Promise((resolve) => (finish = () => resolve(null)))
    );
    const tick = async () => {
      await GET(req());
      return Promise.all(h.afterCallbacks.splice(0).map((cb) => cb()));
    };
    const first = tick();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.missedMessages).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    await tick();
    expect(h.missedMessages).toHaveBeenCalledTimes(1);

    finish();
    await first;
    // Another tick within the minute.
    await vi.advanceTimersByTimeAsync(10_000);
    await tick();
    expect(h.missedMessages).toHaveBeenCalledTimes(1);

    h.missedMessages.mockResolvedValue(null);
    await vi.advanceTimersByTimeAsync(60_000);
    await tick();
    expect(h.missedMessages).toHaveBeenCalledTimes(2);
  });

  it('a failure is logged and stops nothing else', async () => {
    vi.resetModules();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { GET } = await import('./route');
    h.missedMessages.mockRejectedValue(new Error('outage claim: 57014'));
    expect((await GET(req())).status).toBe(200);
    await runAfter();
    expect(error).toHaveBeenCalledWith(
      '[automations-cron] missed messages failed:',
      'outage claim: 57014'
    );
    expect(h.personalGroups).toHaveBeenCalledTimes(1);
  });
});

describe('GET /api/automations/cron — a workspace never holds the others', () => {
  const due = (account: string, n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: `${account}-${i}`,
      account_id: account,
    }));
  const ran = (account: string) =>
    h.resume.mock.calls.filter(([r]) => r.account_id === account).length;

  it('runs the one row of B in the first tick, behind 60 of A', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    h.due = [...due('acct-a', 60), ...due('acct-b', 1)];
    await GET(req());
    expect(ran('acct-b')).toBe(1);
    // Nobody else waits for the slots that are left.
    expect(ran('acct-a')).toBe(49);
  });

  it('gives an account alone the whole page', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    h.due = due('acct-a', 60);
    expect(await (await GET(req())).json()).toEqual({ processed: 50 });
  });

  it('answers and runs the schedulers while a run never ends', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    h.due = [...due('acct-a', 3), ...due('acct-b', 2)];
    h.resume.mockImplementation((r: { account_id: string }) =>
      r.account_id === 'acct-a' ? new Promise(() => {}) : Promise.resolve()
    );
    const answer = GET(req());
    // Scheduled before the drain, so before anything it waits for.
    expect(h.afterCallbacks.length).toBeGreaterThan(5);
    // B is done while A's run hangs; A's other rows wait for it to end.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ran('acct-b')).toBe(2);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await (await answer).json()).toMatchObject({ processed: 2 });
    expect(ran('acct-a')).toBe(1);
  });

  it('a run over 5 s holds its account only until it ends', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    h.due = due('acct-a', 3);
    let now = 0;
    let most = 0;
    h.resume.mockImplementation(async () => {
      most = Math.max(most, ++now);
      await new Promise((done) => setTimeout(done, 6_000));
      now--;
    });
    const answer = GET(req());
    await vi.advanceTimersByTimeAsync(25_000);
    expect((await answer).status).toBe(200);
    // The last one goes on after the answer.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ran('acct-a')).toBe(3);
    expect(most).toBe(1);
  });

  it('lets six accounts go on while one run hangs', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    const others = ['b', 'c', 'd', 'e', 'f', 'g'].map((x) => `acct-${x}`);
    h.due = [...due('acct-a', 2), ...others.flatMap((a) => due(a, 2))];
    h.resume.mockImplementation((r: { account_id: string }) =>
      r.account_id === 'acct-a'
        ? new Promise(() => {})
        : new Promise((done) => setTimeout(done, 1_000))
    );
    const answer = GET(req());
    await vi.advanceTimersByTimeAsync(25_000);
    expect((await answer).status).toBe(200);
    expect(others.map(ran)).toEqual([2, 2, 2, 2, 2, 2]);
    expect(ran('acct-a')).toBe(1);
  });

  it('claims nothing after its 25 seconds', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    h.due = due('acct-a', 50);
    h.resume.mockImplementation(
      () => new Promise((done) => setTimeout(done, 4_000))
    );
    const answer = GET(req());
    await vi.advanceTimersByTimeAsync(25_000);
    expect((await answer).status).toBe(200);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.resume).toHaveBeenCalledTimes(7);
  });

  it('goes on with the next row when a run throws', async () => {
    vi.resetModules();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { GET } = await import('./route');
    h.due = due('acct-a', 2);
    h.resume.mockRejectedValueOnce(new Error('boom'));
    expect(await (await GET(req())).json()).toEqual({ processed: 1 });
  });
});

describe('GET /api/automations/cron — HR rule sweep piggy-back', () => {
  it('runs the HR sweep at most every 5 minutes', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    await GET(req());
    await runAfter();
    expect(h.hrSweep).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:04:00Z'));
    await GET(req());
    await runAfter();
    expect(h.hrSweep).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:05:00Z'));
    h.hrSweep.mockResolvedValue(null);
    expect((await GET(req())).status).toBe(200);
    await expect(runAfter()).resolves.toBeUndefined();
    expect(h.hrSweep).toHaveBeenCalledTimes(2);
  });
});

describe('GET /api/automations/cron — HR automated messages', () => {
  it('drains after the response, at most once a minute', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    await GET(req());
    expect(h.automsgDrain).not.toHaveBeenCalled();
    await runAfter();
    expect(h.automsgDrain).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:00:30Z'));
    await GET(req());
    await runAfter();
    expect(h.automsgDrain).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:01:00Z'));
    await GET(req());
    await runAfter();
    expect(h.automsgDrain).toHaveBeenCalledTimes(2);
  });

  it('queues nudges after the HR sweep, in the same 5-minute pass', async () => {
    vi.resetModules();
    const order: string[] = [];
    h.hrSweep.mockImplementation(async () => {
      order.push('sweep');
      return null;
    });
    h.automsgNudges.mockImplementation(async () => {
      order.push('nudges');
      return 2;
    });
    const { GET } = await import('./route');
    await GET(req());
    expect(h.automsgNudges).not.toHaveBeenCalled();
    await runAfter();
    expect(order).toEqual(['sweep', 'nudges']);

    vi.setSystemTime(new Date('2026-09-29T13:04:00Z'));
    await GET(req());
    await runAfter();
    expect(h.automsgNudges).toHaveBeenCalledTimes(1);
  });

  it('stays quiet when the drain finds nothing or returns null', async () => {
    vi.resetModules();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    h.automsgDrain.mockResolvedValue({ reviewed: 0, expired: 0, outcomes: {} });
    const { GET } = await import('./route');
    expect((await GET(req())).status).toBe(200);
    await expect(runAfter()).resolves.toBeUndefined();
    expect(log).not.toHaveBeenCalledWith(
      '[automations-cron] hr automsg drain:',
      expect.anything()
    );
    log.mockRestore();
  });

  it('only logs a drain that throws and still answers', async () => {
    vi.resetModules();
    h.automsgDrain.mockRejectedValue(new Error('boom'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { GET } = await import('./route');
    expect((await GET(req())).status).toBe(200);
    await expect(runAfter()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] hr automsg drain failed:',
      'boom'
    );
    log.mockRestore();
  });

  it('logs a drain that did work', async () => {
    vi.resetModules();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    h.automsgDrain.mockResolvedValue({
      reviewed: 0,
      expired: 1,
      outcomes: { sent: 2 },
    });
    const { GET } = await import('./route');
    await GET(req());
    await runAfter();
    expect(log).toHaveBeenCalledWith('[automations-cron] hr automsg drain:', {
      reviewed: 0,
      expired: 1,
      outcomes: { sent: 2 },
    });
    log.mockRestore();
  });
});

describe('GET /api/automations/cron — meeting lapse piggy-back', () => {
  it('runs the lapse sweep at most every 5 minutes and survives its failure', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    await GET(req());
    await runAfter();
    expect(h.lapse).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:01:00Z'));
    await GET(req());
    await runAfter();
    expect(h.lapse).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:05:00Z'));
    h.lapse.mockRejectedValue(new Error('db down'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await GET(req())).status).toBe(200);
    await expect(runAfter()).resolves.toBeUndefined();
    expect(h.lapse).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });
});

describe('GET /api/automations/cron — meeting access piggy-back', () => {
  it('runs every minute and survives its failure', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    await GET(req());
    await runAfter();
    expect(h.seatAccess).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:01:00Z'));
    h.seatAccess.mockRejectedValue(new Error('db down'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await GET(req())).status).toBe(200);
    await expect(runAfter()).resolves.toBeUndefined();
    expect(h.seatAccess).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });
});

describe('GET /api/automations/cron — channel health piggy-back', () => {
  it('runs the sweep after the automation work, at most every 5 minutes', async () => {
    // Fresh module per test: the throttle is per process.
    vi.resetModules();
    const { GET } = await import('./route');

    h.due = [{ id: 'p1', next_step_position: 1 }];
    const res = await GET(req());
    expect(await res.json()).toEqual({ processed: 1 });
    // Scheduled with after(), not awaited by the response.
    expect(h.health).not.toHaveBeenCalled();
    await runAfter();
    expect(h.health).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:01:00Z'));
    await GET(req());
    await runAfter();
    expect(h.health).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:05:00Z'));
    await GET(req());
    await runAfter();
    expect(h.health).toHaveBeenCalledTimes(2);
  });

  it('still runs when there is nothing to process or the queue read fails', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    h.dueError = { message: 'boom' };
    expect((await GET(req())).status).toBe(500);
    await runAfter();
    expect(h.health).toHaveBeenCalledTimes(1);
  });

  it('swallows a failing sweep', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    h.health.mockRejectedValue(new Error('channels unreadable'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await GET(req());
    expect(res.status).toBe(200);
    await expect(runAfter()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it('does not run for an unauthenticated caller', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    const res = await GET(new Request('http://localhost/api/automations/cron'));
    expect(res.status).toBe(401);
    expect(h.afterCallbacks).toEqual([]);
  });
});

describe('GET /api/automations/cron — team activity alerts piggy-back', () => {
  it('runs the sweep after the response, at most every 5 minutes', async () => {
    vi.resetModules();
    const { GET } = await import('./route');

    await GET(req());
    expect(h.sweep).not.toHaveBeenCalled();
    await runAfter();
    expect(h.sweep).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:04:00Z'));
    await GET(req());
    await runAfter();
    expect(h.sweep).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:05:00Z'));
    await GET(req());
    await runAfter();
    expect(h.sweep).toHaveBeenCalledTimes(2);
  });

  it('runs even when the channel health sweep fails', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    h.health.mockRejectedValue(new Error('channels unreadable'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await GET(req());
    await runAfter();
    expect(h.sweep).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });
});

describe('GET /api/automations/cron — response escalation piggy-back', () => {
  it('runs the sweep after the response, at most every 5 minutes', async () => {
    vi.resetModules();
    const { GET } = await import('./route');

    await GET(req());
    expect(h.responseSweep).not.toHaveBeenCalled();
    await runAfter();
    expect(h.responseSweep).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:04:00Z'));
    await GET(req());
    await runAfter();
    expect(h.responseSweep).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:05:00Z'));
    await GET(req());
    await runAfter();
    expect(h.responseSweep).toHaveBeenCalledTimes(2);
  });

  it('logs a pass that rang someone', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    h.responseSweep.mockResolvedValue({
      accounts: 1,
      failed: 0,
      chats: 2,
      notifications: 3,
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await GET(req());
    await runAfter();
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] response escalation:',
      expect.objectContaining({ notifications: 3 })
    );
    log.mockRestore();
  });
});

describe('GET /api/automations/cron — edge store purge', () => {
  it('runs edge_purge after the response, at most every 15 minutes', async () => {
    vi.resetModules();
    const { GET } = await import('./route');

    await GET(req());
    expect(h.rpc).not.toHaveBeenCalled();
    await runAfter();
    expect(rpcCalls('edge_purge')).toEqual([['edge_purge']]);

    vi.setSystemTime(new Date('2026-09-29T13:14:00Z'));
    await GET(req());
    await runAfter();
    expect(rpcCalls('edge_purge')).toHaveLength(1);

    vi.setSystemTime(new Date('2026-09-29T13:15:00Z'));
    await GET(req());
    await runAfter();
    expect(rpcCalls('edge_purge')).toHaveLength(2);
  });

  it('logs a failed purge and leaves the other jobs running', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    h.rpc.mockResolvedValue({ data: null, error: { message: 'boom' } });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await GET(req());
    expect(res.status).toBe(200);
    await runAfter();
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] edge purge failed:',
      'boom'
    );
    expect(h.health).toHaveBeenCalledTimes(1);
    expect(h.sweep).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });

  it('swallows a thrown purge', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    h.rpc.mockRejectedValue(new Error('network down'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await GET(req());
    await expect(runAfter()).resolves.toBeUndefined();
    log.mockRestore();
  });

  it('does not run for an unauthenticated caller', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    const res = await GET(
      new Request('http://localhost/api/automations/cron', {
        headers: { 'x-cron-secret': 'wrong!' },
      })
    );
    expect(res.status).toBe(401);
    await runAfter();
    expect(h.rpc).not.toHaveBeenCalled();
  });
});

describe('GET /api/automations/cron — inbound media retry', () => {
  it('asks again after the response, at most every 5 minutes', async () => {
    vi.resetModules();
    const { GET } = await import('./route');

    await GET(req());
    expect(h.mediaRetry).not.toHaveBeenCalled();
    await runAfter();
    expect(h.mediaRetry).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:04:00Z'));
    await GET(req());
    await runAfter();
    expect(h.mediaRetry).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:05:00Z'));
    await GET(req());
    await runAfter();
    expect(h.mediaRetry).toHaveBeenCalledTimes(2);
  });

  it('logs what a pass did by row id, and nothing when there was nothing to try', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await GET(req());
    await runAfter();
    expect(log).not.toHaveBeenCalledWith(
      expect.stringContaining('inbound media retry'),
      expect.anything()
    );

    vi.setSystemTime(new Date('2026-09-29T13:05:00Z'));
    h.mediaRetry.mockResolvedValue({
      found: 2,
      tried: 2,
      stored: 1,
      results: [
        { rowId: 'row-1', outcome: 'stored' },
        { rowId: 'row-2', outcome: 'no_file', reason: 'not found' },
      ],
    });
    await GET(req());
    await runAfter();
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] inbound media retry stored 1 of 2:',
      ['row-1 stored', 'row-2 no_file']
    );
    log.mockRestore();
  });

  it('logs a failed pass and leaves the other jobs running', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    h.mediaRetry.mockRejectedValue(new Error('messages: timeout'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await GET(req())).status).toBe(200);
    await expect(runAfter()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] inbound media retry failed:',
      'messages: timeout'
    );
    expect(h.chatFiles).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });

  it('does not run for an unauthenticated caller', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    const res = await GET(
      new Request('http://localhost/api/automations/cron', {
        headers: { 'x-cron-secret': 'wrong!' },
      })
    );
    expect(res.status).toBe(401);
    await runAfter();
    expect(h.mediaRetry).not.toHaveBeenCalled();
  });
});

describe('GET /api/automations/cron — chat file sweep', () => {
  it('runs the sweep after the response, at most every 15 minutes', async () => {
    vi.resetModules();
    const { GET } = await import('./route');

    await GET(req());
    expect(h.chatFiles).not.toHaveBeenCalled();
    await runAfter();
    expect(h.chatFiles).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:14:00Z'));
    await GET(req());
    await runAfter();
    expect(h.chatFiles).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:15:00Z'));
    await GET(req());
    await runAfter();
    expect(h.chatFiles).toHaveBeenCalledTimes(2);
  });

  it('logs a failed sweep or leftover files and leaves the other jobs running', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    h.chatFiles.mockRejectedValue(new Error('permission denied'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await GET(req())).status).toBe(200);
    await expect(runAfter()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] chat file sweep failed:',
      'permission denied'
    );
    expect(h.rpc).toHaveBeenCalledWith('edge_purge');
    expect(h.health).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:15:00Z'));
    h.chatFiles.mockResolvedValue({ found: 2, deleted: 1, failed: ['x'] });
    await GET(req());
    await runAfter();
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] chat file sweep left 1 of 2 file(s):',
      ['x']
    );
    log.mockRestore();
  });

  it('does not run for an unauthenticated caller', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    const res = await GET(
      new Request('http://localhost/api/automations/cron', {
        headers: { 'x-cron-secret': 'wrong!' },
      })
    );
    expect(res.status).toBe(401);
    await runAfter();
    expect(h.chatFiles).not.toHaveBeenCalled();
  });
});

describe('GET /api/automations/cron — WhatsApp history housekeeping', () => {
  it('runs after the response, at most once an hour', async () => {
    vi.resetModules();
    const { GET } = await import('./route');

    await GET(req());
    expect(h.waHistory).not.toHaveBeenCalled();
    await runAfter();
    expect(h.waHistory).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:59:00Z'));
    await GET(req());
    await runAfter();
    expect(h.waHistory).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T14:00:00Z'));
    await GET(req());
    await runAfter();
    expect(h.waHistory).toHaveBeenCalledTimes(2);
  });

  it('logs failed steps and leftover objects, and leaves the other jobs running', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    h.waHistory.mockResolvedValue({
      staging: { found: 2, deleted: 1, failed: ['s/1'] },
      orphans: { found: 0, deleted: 0, failed: [] },
      errors: { staleImports: 'timeout' },
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await GET(req())).status).toBe(200);
    await expect(runAfter()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] WhatsApp history housekeeping:',
      { staleImports: 'timeout' },
      '1 object(s) left'
    );
    expect(h.chatFiles).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T14:00:00Z'));
    h.waHistory.mockRejectedValue(new Error('boom'));
    await GET(req());
    await expect(runAfter()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] WhatsApp history housekeeping failed:',
      'boom'
    );
    log.mockRestore();
  });

  it('does not run for an unauthenticated caller', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    const res = await GET(
      new Request('http://localhost/api/automations/cron', {
        headers: { 'x-cron-secret': 'wrong!' },
      })
    );
    expect(res.status).toBe(401);
    await runAfter();
    expect(h.waHistory).not.toHaveBeenCalled();
  });
});

describe('GET /api/automations/cron — journey tick', () => {
  it('runs the journey tick after the response, at most once a minute', async () => {
    vi.resetModules();
    h.journeyTick.mockReset();
    h.journeyTick.mockResolvedValue({});
    vi.setSystemTime(new Date('2026-10-12T09:00:00Z'));
    const { GET } = await import('./route');

    await GET(req());
    expect(h.journeyTick).not.toHaveBeenCalled();
    await runAfter();
    expect(h.journeyTick).toHaveBeenCalledTimes(1);
    expect(h.journeyTick.mock.calls[0][0]).toHaveProperty('db');

    vi.setSystemTime(new Date('2026-10-12T09:00:30Z'));
    await GET(req());
    await runAfter();
    expect(h.journeyTick).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-10-12T09:01:00Z'));
    await GET(req());
    await runAfter();
    expect(h.journeyTick).toHaveBeenCalledTimes(2);
  });

  it('logs a failed journey tick and still answers', async () => {
    vi.resetModules();
    h.journeyTick.mockReset();
    h.journeyTick.mockRejectedValue(new Error('boom'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { GET } = await import('./route');

    const res = await GET(req());
    expect(res.status).toBe(200);
    await runAfter();
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] journey tick failed:',
      'boom'
    );
    log.mockRestore();
  });
});

describe('GET /api/automations/cron — time-based automations', () => {
  it('runs the time-based pass after the response, at most once a minute', async () => {
    vi.resetModules();
    h.timeBased.mockReset().mockResolvedValue({ due: 0, started: 0 });
    vi.setSystemTime(new Date('2026-10-12T09:00:00Z'));
    const { GET } = await import('./route');

    await GET(req());
    expect(h.timeBased).not.toHaveBeenCalled();
    await runAfter();
    expect(h.timeBased).toHaveBeenCalledTimes(1);

    // A second ping inside the minute does not start a second pass.
    vi.setSystemTime(new Date('2026-10-12T09:00:30Z'));
    await GET(req());
    await runAfter();
    expect(h.timeBased).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-10-12T09:01:00Z'));
    await GET(req());
    await runAfter();
    expect(h.timeBased).toHaveBeenCalledTimes(2);
  });

  it('logs a failed pass and still answers', async () => {
    vi.resetModules();
    h.timeBased.mockReset().mockRejectedValue(new Error('boom'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { GET } = await import('./route');

    const res = await GET(req());
    expect(res.status).toBe(200);
    await runAfter();
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] time-based automations failed:',
      'boom'
    );
    log.mockRestore();
  });
});

describe('GET /api/automations/cron — old time-based claims', () => {
  beforeEach(() => {
    h.purge.calls = [];
    h.purge.selectError = null;
    h.purge.deleteError = null;
    h.purge.edge = null;
    h.timeBased.mockReset().mockResolvedValue({ due: 0, started: 0 });
  });

  it('purges after the response, at most once an hour', async () => {
    vi.resetModules();
    vi.setSystemTime(new Date('2026-10-12T09:00:00Z'));
    const { GET } = await import('./route');

    await GET(req());
    expect(h.purge.calls).toEqual([]);
    await runAfter();
    expect(h.purge.calls).toEqual(['select', 'delete-lt']);

    vi.setSystemTime(new Date('2026-10-12T09:30:00Z'));
    await GET(req());
    await runAfter();
    expect(h.purge.calls).toHaveLength(2);

    vi.setSystemTime(new Date('2026-10-12T10:00:00Z'));
    await GET(req());
    await runAfter();
    expect(h.purge.calls).toHaveLength(4);
  });

  it('bounds the delete by the last row it may take', async () => {
    vi.resetModules();
    h.purge.edge = '2026-09-01T00:00:00Z';
    const { GET } = await import('./route');
    await GET(req());
    await runAfter();
    expect(h.purge.calls).toEqual(['select', 'delete-lte']);
  });

  it.each([
    ['read', 'selectError', ['select']],
    ['delete', 'deleteError', ['select', 'delete-lt']],
  ] as const)('logs a failed %s and still answers', async (_n, key, calls) => {
    vi.resetModules();
    h.purge[key] = { message: 'nope' };
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { GET } = await import('./route');

    const res = await GET(req());
    expect(res.status).toBe(200);
    await runAfter();
    expect(h.purge.calls).toEqual(calls);
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] time-based claim purge failed:',
      'nope'
    );
    log.mockRestore();
  });
});

describe('GET /api/automations/cron — send protection decision purge', () => {
  const PURGE = 'send_protection_decisions_purge';

  /** Answers PURGE with `batch()` and every other RPC as the default. */
  function purgeAnswers(batch: () => unknown) {
    h.rpc.mockImplementation((name: string) =>
      name === PURGE
        ? Promise.resolve(batch())
        : Promise.resolve({ data: 3, error: null })
    );
  }

  it('purges rows past 90 days after the response, at most once a day', async () => {
    vi.resetModules();
    vi.setSystemTime(new Date('2026-10-12T09:00:00Z'));
    const { GET } = await import('./route');

    await GET(req());
    expect(rpcCalls(PURGE)).toHaveLength(0);
    await runAfter();
    expect(rpcCalls(PURGE)).toEqual([
      [PURGE, { p_before: '2026-07-14T09:00:00.000Z', p_limit: 5_000 }],
    ]);

    vi.setSystemTime(new Date('2026-10-13T08:00:00Z'));
    await GET(req());
    await runAfter();
    expect(rpcCalls(PURGE)).toHaveLength(1);

    vi.setSystemTime(new Date('2026-10-13T09:00:00Z'));
    await GET(req());
    await runAfter();
    expect(rpcCalls(PURGE)).toHaveLength(2);
  });

  it('takes batches until one comes back short, with one cut-off', async () => {
    vi.resetModules();
    const counts = [5_000, 5_000, 12, 5_000];
    purgeAnswers(() => ({ data: counts.shift(), error: null }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { GET } = await import('./route');

    await GET(req());
    await runAfter();
    const calls = rpcCalls(PURGE);
    expect(calls).toHaveLength(3);
    expect(new Set(calls.map((c) => c[1].p_before)).size).toBe(1);
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] send protection purge removed',
      10_012
    );
    log.mockRestore();
  });

  it('stops once the time budget is spent, even with full batches', async () => {
    vi.resetModules();
    purgeAnswers(() => {
      vi.setSystemTime(Date.now() + 8_000);
      return { data: 5_000, error: null };
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { GET } = await import('./route');

    await GET(req());
    await runAfter();
    expect(rpcCalls(PURGE)).toHaveLength(3);
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] send protection purge removed',
      15_000
    );
    log.mockRestore();
  });

  it.each([
    ['an error answer', () => ({ data: null, error: { message: 'nope' } })],
    [
      'a thrown error',
      () => {
        throw new Error('nope');
      },
    ],
  ] as const)('logs %s, stops and still answers', async (_n, batch) => {
    vi.resetModules();
    purgeAnswers(batch);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { GET } = await import('./route');

    const res = await GET(req());
    expect(res.status).toBe(200);
    await runAfter();
    expect(rpcCalls(PURGE)).toHaveLength(1);
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] send protection purge failed:',
      'nope'
    );
    log.mockRestore();
  });
});

describe('GET /api/automations/cron — deal-room reconcile', () => {
  it('runs the reconcile after the response, at most every 2 minutes', async () => {
    vi.resetModules();
    vi.setSystemTime(new Date('2026-10-12T09:00:00Z'));
    const { GET } = await import('./route');

    await GET(req());
    expect(h.reconcile).not.toHaveBeenCalled();
    await runAfter();
    expect(h.reconcile).toHaveBeenCalledTimes(1);
    expect(h.reconcile.mock.calls[0][0]).toHaveProperty('from');

    vi.setSystemTime(new Date('2026-10-12T09:01:30Z'));
    await GET(req());
    await runAfter();
    expect(h.reconcile).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-10-12T09:02:00Z'));
    await GET(req());
    await runAfter();
    expect(h.reconcile).toHaveBeenCalledTimes(2);
  });
});

describe('GET /api/automations/cron — submission groups', () => {
  it('runs after the response, at most every 2 minutes, and survives a throw', async () => {
    vi.resetModules();
    vi.setSystemTime(new Date('2026-10-16T09:00:00Z'));
    const { GET } = await import('./route');

    await GET(req());
    expect(h.submissionGroups).not.toHaveBeenCalled();
    await runAfter();
    expect(h.submissionGroups).toHaveBeenCalledTimes(1);
    expect(h.submissionGroups.mock.calls[0][0]).toHaveProperty('from');

    vi.setSystemTime(new Date('2026-10-16T09:01:30Z'));
    await GET(req());
    await runAfter();
    expect(h.submissionGroups).toHaveBeenCalledTimes(1);

    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.submissionGroups.mockRejectedValueOnce(new Error('boom'));
    vi.setSystemTime(new Date('2026-10-16T09:02:00Z'));
    const res = await GET(req());
    expect(res.status).toBe(200);
    await runAfter();
    expect(h.submissionGroups).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] submission groups failed:',
      'boom'
    );
    log.mockRestore();
  });
});

describe('GET /api/automations/cron — cases and memory', () => {
  it('runs the case SLA job and the group-end sweeper after the response, at most every 5 minutes', async () => {
    vi.resetModules();
    vi.setSystemTime(new Date('2026-10-19T09:00:00Z'));
    const { GET } = await import('./route');

    await GET(req());
    expect(h.caseSla).not.toHaveBeenCalled();
    expect(h.caseSweep).not.toHaveBeenCalled();
    await runAfter();
    expect(h.caseSla).toHaveBeenCalledWith({
      store: 'sla-store',
      deadlineMs: 20_000,
    });
    expect(h.caseSweep).toHaveBeenCalledTimes(1);
    const sweep = h.caseSweep.mock.calls[0][0];
    expect(sweep).toMatchObject({
      store: 'case-store:all',
      deadlineMs: 20_000,
    });
    expect(sweep.storeFor('acct-1')).toBe('case-store:acct-1');

    vi.setSystemTime(new Date('2026-10-19T09:04:00Z'));
    await GET(req());
    await runAfter();
    expect(h.caseSla).toHaveBeenCalledTimes(1);
    expect(h.caseSweep).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-10-19T09:05:00Z'));
    await GET(req());
    await runAfter();
    expect(h.caseSla).toHaveBeenCalledTimes(2);
    expect(h.caseSweep).toHaveBeenCalledTimes(2);
  });

  it('a failing case job is only logged and spares the others', async () => {
    vi.resetModules();
    vi.setSystemTime(new Date('2026-10-19T09:00:00Z'));
    const { GET } = await import('./route');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.caseSla.mockRejectedValueOnce(new Error('sla boom'));
    h.caseSweep.mockRejectedValueOnce(new Error('sweep boom'));
    const res = await GET(req());
    expect(res.status).toBe(200);
    await runAfter();
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] case SLA failed:',
      'sla boom'
    );
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] case group ends failed:',
      'sweep boom'
    );
    expect(h.memoryExpire).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });

  it('runs the case rules sweep after the SLA job, in the same 5-minute step', async () => {
    vi.resetModules();
    vi.setSystemTime(new Date('2026-10-19T09:00:00Z'));
    const { GET } = await import('./route');
    const order: string[] = [];
    h.caseSla.mockImplementation(async () => {
      order.push('sla');
      return { evaluated: 0, changes: [], errors: [], stoppedEarly: false };
    });
    h.caseRules.mockImplementation(async () => {
      order.push('rules');
      return { ok: true, fired: 0, runs: 0, noActivity: 0, slaOverdue: 0 };
    });

    await GET(req());
    expect(h.caseRules).not.toHaveBeenCalled();
    await runAfter();
    expect(order).toEqual(['sla', 'rules']);
    expect(h.caseRules).toHaveBeenCalledWith({
      admin: expect.objectContaining({ rpc: h.rpc }),
    });

    vi.setSystemTime(new Date('2026-10-19T09:04:00Z'));
    await GET(req());
    await runAfter();
    expect(h.caseRules).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-10-19T09:05:00Z'));
    await GET(req());
    await runAfter();
    expect(h.caseRules).toHaveBeenCalledTimes(2);
  });

  it('a case rules sweep error does not fail the cron, and runs after a failed SLA job', async () => {
    vi.resetModules();
    vi.setSystemTime(new Date('2026-10-19T09:00:00Z'));
    const { GET } = await import('./route');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.caseSla.mockRejectedValueOnce(new Error('sla boom'));
    h.caseRules.mockRejectedValueOnce(new Error('rules boom'));
    const res = await GET(req());
    expect(res.status).toBe(200);
    await expect(runAfter()).resolves.toBeUndefined();
    expect(h.caseRules).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] case rules sweep failed:',
      'rules boom'
    );
    expect(h.memoryExpire).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });

  it('logs the SLA cases that failed by id only', async () => {
    vi.resetModules();
    vi.setSystemTime(new Date('2026-10-19T09:00:00Z'));
    const { GET } = await import('./route');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.caseSla.mockResolvedValueOnce({
      evaluated: 3,
      changes: [],
      errors: ['case-2'],
      stoppedEarly: false,
    });
    await GET(req());
    await runAfter();
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] case SLA failed for:',
      ['case-2']
    );
    log.mockRestore();
  });

  it('expires memory once a day per process, and survives a throw', async () => {
    vi.resetModules();
    vi.setSystemTime(new Date('2026-10-19T09:00:00Z'));
    const { GET } = await import('./route');

    await GET(req());
    await runAfter();
    expect(h.memoryExpire).toHaveBeenCalledWith(null);

    vi.setSystemTime(new Date('2026-10-20T08:59:00Z'));
    await GET(req());
    await runAfter();
    expect(h.memoryExpire).toHaveBeenCalledTimes(1);

    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.memoryExpire.mockRejectedValueOnce(new Error('mem boom'));
    vi.setSystemTime(new Date('2026-10-20T09:00:00Z'));
    const res = await GET(req());
    expect(res.status).toBe(200);
    await runAfter();
    expect(h.memoryExpire).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] memory expiry failed:',
      'mem boom'
    );
    log.mockRestore();
  });

  it('recomputes knowledge-gap topics once a day per process, and survives a throw', async () => {
    vi.resetModules();
    vi.setSystemTime(new Date('2026-10-19T09:00:00Z'));
    const { GET } = await import('./route');

    await GET(req());
    await runAfter();
    expect(h.kbGap).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-10-20T08:59:00Z'));
    await GET(req());
    await runAfter();
    expect(h.kbGap).toHaveBeenCalledTimes(1);

    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.kbGap.mockRejectedValueOnce(new Error('gap boom'));
    vi.setSystemTime(new Date('2026-10-20T09:00:00Z'));
    const res = await GET(req());
    expect(res.status).toBe(200);
    await runAfter();
    expect(h.kbGap).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] knowledge-gap recompute failed:',
      'gap boom'
    );
    log.mockRestore();
  });

  it('checks for knowledge-base learning once an hour per process, and survives a throw', async () => {
    vi.resetModules();
    vi.setSystemTime(new Date('2026-10-22T09:00:00Z'));
    const { GET } = await import('./route');

    await GET(req());
    await runAfter();
    expect(h.kbLearn).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-10-22T09:59:00Z'));
    await GET(req());
    await runAfter();
    expect(h.kbLearn).toHaveBeenCalledTimes(1);

    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.kbLearn.mockRejectedValueOnce(new Error('learn boom'));
    vi.setSystemTime(new Date('2026-10-22T10:00:00Z'));
    const res = await GET(req());
    expect(res.status).toBe(200);
    await runAfter();
    expect(h.kbLearn).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] knowledge-base learning failed:',
      'learn boom'
    );
    log.mockRestore();
  });
});

describe('GET /api/automations/cron — inbound queue piggy-back', () => {
  it('runs once a minute, after the response; a throw is only logged', async () => {
    vi.resetModules();
    vi.setSystemTime(new Date('2026-10-21T09:00:00Z'));
    const { GET } = await import('./route');

    await GET(req());
    expect(h.inboxTick).not.toHaveBeenCalled();
    await runAfter();
    expect(h.inboxTick).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-10-21T09:00:30Z'));
    await GET(req());
    await runAfter();
    expect(h.inboxTick).toHaveBeenCalledTimes(1);

    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.inboxTick.mockRejectedValueOnce(new Error('queue boom'));
    vi.setSystemTime(new Date('2026-10-21T09:01:00Z'));
    const res = await GET(req());
    expect(res.status).toBe(200);
    await runAfter();
    expect(h.inboxTick).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] inbound queue failed:',
      'queue boom'
    );
    log.mockRestore();
  });
});

describe('GET /api/automations/cron — waiting automation runs', () => {
  it('stamps the claim and hands over where and how often', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    h.claims = [];
    h.interrupted.mockRejectedValueOnce(new Error('boom'));
    vi.spyOn(console, 'error').mockImplementationOnce(() => {});
    h.due = [{ id: 'p1', wait_step_id: 'w1', attempts: 2 }];
    const res = await GET(req());
    h.due = [];
    // A failed sweep of interrupted runs does not stop the due ones.
    expect(res.status).toBe(200);
    expect(h.interrupted).toHaveBeenCalled();
    expect(h.claims).toContainEqual({
      status: 'running',
      claimed_at: expect.any(String),
    });
    expect(h.resume).toHaveBeenCalledWith(
      expect.objectContaining({ wait_step_id: 'w1', attempts: 2 })
    );
  });
});

describe('GET /api/automations/cron — webhook outbox piggy-back', () => {
  it('drains once a minute and purges once a day, after the response; a throw is only logged', async () => {
    vi.resetModules();
    vi.setSystemTime(new Date('2026-10-21T09:00:00Z'));
    const { GET } = await import('./route');

    await GET(req());
    expect(h.outboxDrain).not.toHaveBeenCalled();
    await runAfter();
    expect(h.outboxDrain).toHaveBeenCalledTimes(1);
    expect(h.outboxPurge).toHaveBeenCalledTimes(1);
    expect(h.keyPurge).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-10-21T09:00:30Z'));
    await GET(req());
    await runAfter();
    expect(h.outboxDrain).toHaveBeenCalledTimes(1);

    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.outboxDrain.mockRejectedValueOnce(new Error('outbox boom'));
    vi.setSystemTime(new Date('2026-10-21T09:01:00Z'));
    const res = await GET(req());
    expect(res.status).toBe(200);
    await runAfter();
    expect(h.outboxDrain).toHaveBeenCalledTimes(2);
    expect(h.outboxPurge).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] webhook outbox drain failed:',
      'outbox boom'
    );
    log.mockRestore();
  });
});

describe('GET /api/automations/cron — phone system piggy-back', () => {
  it('runs the PBX work after the response, at most once a minute', async () => {
    vi.resetModules();
    const { GET } = await import('./route');

    await GET(req());
    expect(h.pbx).not.toHaveBeenCalled();
    await runAfter();
    expect(h.pbx).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:00:30Z'));
    await GET(req());
    await runAfter();
    expect(h.pbx).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:01:00Z'));
    await GET(req());
    await runAfter();
    expect(h.pbx).toHaveBeenCalledTimes(2);
  });

  it('swallows a thrown PBX run and leaves the other jobs running', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    h.pbx.mockRejectedValue(new Error('pbx down'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await GET(req())).status).toBe(200);
    await expect(runAfter()).resolves.toBeUndefined();
    expect(h.health).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] pbx run failed:',
      'pbx down'
    );
    log.mockRestore();
  });

  it('does not run for an unauthenticated caller', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    await GET(new Request('http://localhost/api/automations/cron'));
    await runAfter();
    expect(h.pbx).not.toHaveBeenCalled();
  });
});
describe('GET /api/automations/cron — web push fallback', () => {
  it('dispatches and purges after the response, at most once a minute', async () => {
    vi.resetModules();
    const { GET } = await import('./route');

    await GET(req());
    expect(h.push).not.toHaveBeenCalled();
    await runAfter();
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(rpcCalls('push_purge')).toHaveLength(1);
    // The purge runs after the dispatch pass, not before it.
    expect(h.push.mock.invocationCallOrder[0]).toBeLessThan(
      h.rpc.mock.invocationCallOrder[
        h.rpc.mock.calls.findIndex((c) => c[0] === 'push_purge')
      ]
    );

    vi.setSystemTime(new Date('2026-09-29T13:00:30Z'));
    await GET(req());
    await runAfter();
    expect(h.push).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:01:00Z'));
    await GET(req());
    await runAfter();
    expect(h.push).toHaveBeenCalledTimes(2);
    expect(rpcCalls('push_purge')).toHaveLength(2);
  });

  it('swallows a thrown dispatch and leaves the other jobs running', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    h.push.mockRejectedValue(new Error('push down'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await GET(req())).status).toBe(200);
    await expect(runAfter()).resolves.toBeUndefined();
    expect(h.pbx).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] push run failed:',
      'push down'
    );
    log.mockRestore();
  });

  it('does not run for an unauthenticated caller', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    await GET(new Request('http://localhost/api/automations/cron'));
    await runAfter();
    expect(h.push).not.toHaveBeenCalled();
  });
});

describe('GET /api/automations/cron — calendar reminders', () => {
  it('runs the SQL sweep and the recurring reminders after the response, at most once a minute', async () => {
    vi.resetModules();
    const { GET } = await import('./route');

    await GET(req());
    expect(rpcCalls('calendar_reminder_sweep')).toEqual([]);
    expect(h.recurring).not.toHaveBeenCalled();
    await runAfter();
    expect(rpcCalls('calendar_reminder_sweep')).toEqual([
      ['calendar_reminder_sweep', { p_now: '2026-09-29T13:00:00.000Z' }],
    ]);
    expect(h.recurring).toHaveBeenCalledTimes(1);
    expect(h.recurring.mock.calls[0][0]).toHaveProperty('rpc', h.rpc);

    vi.setSystemTime(new Date('2026-09-29T13:00:30Z'));
    await GET(req());
    await runAfter();
    expect(rpcCalls('calendar_reminder_sweep')).toHaveLength(1);

    vi.setSystemTime(new Date('2026-09-29T13:01:00Z'));
    await GET(req());
    await runAfter();
    expect(rpcCalls('calendar_reminder_sweep')).toHaveLength(2);
    expect(h.recurring).toHaveBeenCalledTimes(2);
  });

  it('logs a failed SQL sweep and still runs the recurring reminders', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    h.rpc.mockResolvedValue({ data: null, error: { message: 'boom' } });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await GET(req())).status).toBe(200);
    await runAfter();
    expect(log).toHaveBeenCalledWith(
      '[calendar] reminder sweep failed',
      'boom'
    );
    expect(h.recurring).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });

  it('swallows a thrown run and leaves the other jobs running', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    h.recurring.mockRejectedValue(new Error('down'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await GET(req())).status).toBe(200);
    await expect(runAfter()).resolves.toBeUndefined();
    expect(h.pbx).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      '[calendar] reminder sweep failed',
      expect.any(Error)
    );
    log.mockRestore();
  });

  it('does not run for an unauthenticated caller', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    await GET(new Request('http://localhost/api/automations/cron'));
    await runAfter();
    expect(rpcCalls('calendar_reminder_sweep')).toEqual([]);
    expect(h.recurring).not.toHaveBeenCalled();
  });
});

describe('GET /api/automations/cron — assistant safety housekeeping', () => {
  it('expires stale pending actions once a minute and prunes rate events once an hour', async () => {
    vi.resetModules();
    const { GET } = await import('./route');

    await GET(req());
    expect(rpcCalls('assist_pending_expire')).toEqual([]);
    await runAfter();
    expect(rpcCalls('assist_pending_expire')).toEqual([
      ['assist_pending_expire', { p_actor: 'system:sweep' }],
    ]);
    expect(rpcCalls('assist_rate_prune')).toEqual([['assist_rate_prune', {}]]);

    vi.setSystemTime(new Date('2026-09-29T13:01:00Z'));
    await GET(req());
    await runAfter();
    expect(rpcCalls('assist_pending_expire')).toHaveLength(2);
    expect(rpcCalls('assist_rate_prune')).toHaveLength(1);

    vi.setSystemTime(new Date('2026-09-29T14:00:00Z'));
    await GET(req());
    await runAfter();
    expect(rpcCalls('assist_pending_expire')).toHaveLength(3);
    expect(rpcCalls('assist_rate_prune')).toHaveLength(2);
  });

  it('logs a failed sweep and still prunes', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    h.rpc.mockResolvedValue({ data: null, error: { message: 'boom' } });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await GET(req())).status).toBe(200);
    await expect(runAfter()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] assist pending sweep failed:',
      'assist_pending_expire failed'
    );
    expect(rpcCalls('assist_rate_prune')).toHaveLength(1);
    log.mockRestore();
  });
});

describe('GET /api/automations/cron — meeting note taker', () => {
  it('refreshes live bots after the response, at most once per 2 minutes', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    await GET(req());
    expect(h.notetaker).not.toHaveBeenCalled();
    await runAfter();
    expect(h.notetaker).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:01:00Z'));
    await GET(req());
    await runAfter();
    expect(h.notetaker).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:02:00Z'));
    await GET(req());
    await runAfter();
    expect(h.notetaker).toHaveBeenCalledTimes(2);
  });

  it('skips a tick while the previous refresh is still running', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    let finish!: () => void;
    h.notetaker.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve({ checked: 1, finished: 0, failed: 0 });
      })
    );
    await GET(req());
    const slow = runAfter();
    await vi.waitFor(() => expect(h.notetaker).toHaveBeenCalledTimes(1));

    vi.setSystemTime(new Date('2026-09-29T13:02:00Z'));
    await GET(req());
    await runAfter();
    expect(h.notetaker).toHaveBeenCalledTimes(1);

    finish();
    await slow;
    vi.setSystemTime(new Date('2026-09-29T13:04:00Z'));
    await GET(req());
    await runAfter();
    expect(h.notetaker).toHaveBeenCalledTimes(2);
  });
});

describe('GET /api/automations/cron — desk group retries', () => {
  it('runs the retries after the response, at most once per tick', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    await GET(req());
    expect(h.groupRetry).not.toHaveBeenCalled();
    await runAfter();
    expect(h.groupRetry).toHaveBeenCalledTimes(1);
    expect(h.groupRetry.mock.calls[0][0]).toHaveProperty('admin');

    vi.setSystemTime(new Date('2026-09-29T13:00:30Z'));
    await GET(req());
    await runAfter();
    expect(h.groupRetry).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:01:00Z'));
    await GET(req());
    await runAfter();
    expect(h.groupRetry).toHaveBeenCalledTimes(2);
  });
});

describe('GET /api/automations/cron — document reading', () => {
  it('starts no second tick while the first is still running', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    let finish!: () => void;
    h.docTick.mockImplementationOnce(
      () =>
        new Promise((done) => {
          finish = () => done({ claimed: 0, settled: {}, stoppedEarly: false });
        })
    );
    // The first tick hangs, so its callback is started, not awaited.
    await GET(req());
    h.afterCallbacks.splice(0).forEach((cb) => void cb());
    await vi.advanceTimersByTimeAsync(0);
    expect(h.docTick).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:01:00Z'));
    await GET(req());
    h.afterCallbacks.splice(0).forEach((cb) => void cb());
    await vi.advanceTimersByTimeAsync(0);
    expect(h.docTick).toHaveBeenCalledTimes(1);

    finish();
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(new Date('2026-09-29T13:02:00Z'));
    await GET(req());
    await runAfter();
    expect(h.docTick).toHaveBeenCalledTimes(2);
  });
});

describe('GET /api/automations/cron — agent call reviews', () => {
  it('runs after the response, at most once per five minutes', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    await GET(req());
    expect(h.autoReviews).not.toHaveBeenCalled();
    await runAfter();
    expect(h.autoReviews).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:04:00Z'));
    await GET(req());
    await runAfter();
    expect(h.autoReviews).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:05:00Z'));
    await GET(req());
    await runAfter();
    expect(h.autoReviews).toHaveBeenCalledTimes(2);
  });

  it('starts no second run beside one still going', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    let finish!: () => void;
    h.autoReviews.mockImplementationOnce(
      () =>
        new Promise((done) => {
          finish = () => done(NO_REVIEWS);
        })
    );
    // The first run hangs, so its callback is started, not awaited.
    await GET(req());
    h.afterCallbacks.splice(0).forEach((cb) => void cb());
    await vi.advanceTimersByTimeAsync(0);
    expect(h.autoReviews).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:05:00Z'));
    await GET(req());
    h.afterCallbacks.splice(0).forEach((cb) => void cb());
    await vi.advanceTimersByTimeAsync(0);
    expect(h.autoReviews).toHaveBeenCalledTimes(1);

    finish();
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(new Date('2026-09-29T13:10:00Z'));
    await GET(req());
    await runAfter();
    expect(h.autoReviews).toHaveBeenCalledTimes(2);
  });

  it('logs only a settled call or a pause, and a failure by its name', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const lines = () =>
      log.mock.calls.filter((c) => String(c[0]).includes('agent call reviews'));
    const tick = async (minute: string) => {
      vi.setSystemTime(new Date(`2026-09-29T13:${minute}:00Z`));
      await GET(req());
      await runAfter();
    };
    await tick('00');
    expect(lines()).toHaveLength(0);
    h.autoReviews.mockResolvedValueOnce({ ...NO_REVIEWS, done: 1 });
    await tick('05');
    expect(lines()).toHaveLength(1);
    h.autoReviews.mockResolvedValueOnce({ ...NO_REVIEWS, paused: ['ai_off'] });
    await tick('10');
    expect(lines()).toHaveLength(2);
    h.autoReviews.mockRejectedValueOnce(new TypeError('secret words'));
    await tick('15');
    expect(error).toHaveBeenCalledWith(
      '[automations-cron] agent call reviews failed:',
      'TypeError'
    );
    log.mockRestore();
    error.mockRestore();
  });
});

describe('GET /api/automations/cron — staff alerts', () => {
  it('runs after the response, at most once a minute', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    await GET(req());
    expect(h.staffAlerts).not.toHaveBeenCalled();
    await runAfter();
    expect(h.staffAlerts).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:00:30Z'));
    await GET(req());
    await runAfter();
    expect(h.staffAlerts).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:01:00Z'));
    await GET(req());
    await runAfter();
    expect(h.staffAlerts).toHaveBeenCalledTimes(2);
  });

  it('never starts a second run while one is still sending', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    let finish!: () => void;
    h.staffAlerts.mockImplementationOnce(
      () =>
        new Promise((done) => {
          finish = () => done(NO_ALERTS);
        })
    );
    // The first run hangs, so its callback is started, not awaited.
    vi.setSystemTime(new Date('2026-09-29T13:00:00Z'));
    await GET(req());
    h.afterCallbacks.splice(0).forEach((cb) => void cb());
    await vi.advanceTimersByTimeAsync(0);
    expect(h.staffAlerts).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-09-29T13:01:00Z'));
    await GET(req());
    h.afterCallbacks.splice(0).forEach((cb) => void cb());
    await vi.advanceTimersByTimeAsync(0);
    expect(h.staffAlerts).toHaveBeenCalledTimes(1);

    finish();
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(new Date('2026-09-29T13:02:00Z'));
    await GET(req());
    await runAfter();
    expect(h.staffAlerts).toHaveBeenCalledTimes(2);
  });

  it('logs only when something happened, and never throws', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const lines = () =>
      log.mock.calls.filter((c) => String(c[0]).includes('staff alerts'));
    const tick = async (minute: string) => {
      vi.setSystemTime(new Date(`2026-09-29T13:${minute}:00Z`));
      await GET(req());
      await runAfter();
    };
    await tick('00');
    expect(lines()).toHaveLength(0);
    h.staffAlerts.mockResolvedValueOnce({ ...NO_ALERTS, sent: 2 });
    await tick('01');
    expect(lines()).toHaveLength(1);
    h.staffAlerts.mockRejectedValueOnce(new Error('claim failed'));
    await tick('02');
    expect(error).toHaveBeenCalledWith(
      '[automations-cron] staff alerts failed:',
      'claim failed'
    );
    log.mockRestore();
    error.mockRestore();
  });
});

describe('GET /api/automations/cron — cases in To submit', () => {
  it('runs every minute after the response, one run at a time, beside a failed staff alert run', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.staffAlerts.mockRejectedValue(new Error('claim failed'));
    vi.setSystemTime(new Date('2026-12-16T06:00:00Z'));
    h.toSubmit.mockResolvedValueOnce({ sent: 2, failed: 0 });
    await GET(req());
    expect(h.toSubmit).not.toHaveBeenCalled();
    await runAfter();
    expect(h.toSubmit).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] to-submit summaries:',
      { sent: 2, failed: 0 }
    );

    vi.setSystemTime(new Date('2026-12-16T06:00:30Z'));
    await GET(req());
    await runAfter();
    expect(h.toSubmit).toHaveBeenCalledTimes(1);

    // Still sending a minute later: no second run beside it.
    let finish!: () => void;
    h.toSubmit.mockImplementationOnce(
      () =>
        new Promise((done) => {
          finish = () => done({ sent: 1, failed: 0 });
        })
    );
    for (const minute of ['01', '02']) {
      vi.setSystemTime(new Date(`2026-12-16T06:${minute}:00Z`));
      await GET(req());
      h.afterCallbacks.splice(0).forEach((cb) => void cb());
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(h.toSubmit).toHaveBeenCalledTimes(2);
    finish();
    await vi.advanceTimersByTimeAsync(0);

    h.toSubmit.mockRejectedValueOnce(new Error('no database'));
    vi.setSystemTime(new Date('2026-12-16T06:03:00Z'));
    await GET(req());
    await runAfter();
    expect(error).toHaveBeenCalledWith(
      '[automations-cron] to-submit summaries failed:',
      'no database'
    );
    log.mockRestore();
    error.mockRestore();
  });
});

describe('GET /api/automations/cron — approved, not funded', () => {
  it.each([
    ['funding reminders', 'unfundedStaff', { sent: 1, failed: 0 }],
    ['funding messages', 'fundingMessages', { sent: 0, held: 1, failed: 0 }],
  ] as const)(
    'runs the %s every minute after the response, one run at a time',
    async (label, job, counts) => {
      vi.resetModules();
      const { GET } = await import('./route');
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const said = () =>
        log.mock.calls.filter(([m]) => String(m).includes(label));
      const tick = async (time: string) => {
        vi.setSystemTime(new Date(`2026-12-17T06:${time}Z`));
        await GET(req());
        h.afterCallbacks.splice(0).forEach((cb) => void cb());
        await vi.advanceTimersByTimeAsync(0);
      };
      vi.setSystemTime(new Date('2026-12-17T06:00:00Z'));
      await GET(req());
      expect(h[job]).not.toHaveBeenCalled();
      await runAfter();
      expect(h[job]).toHaveBeenCalledTimes(1);
      expect(said()).toEqual([]);

      await tick('00:30');
      expect(h[job]).toHaveBeenCalledTimes(1);

      let finish!: () => void;
      h[job].mockImplementationOnce(
        () => new Promise((done) => (finish = () => done(counts)))
      );
      await tick('01:00');
      await tick('02:00');
      expect(h[job]).toHaveBeenCalledTimes(2);
      finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(said()).toEqual([[`[automations-cron] ${label}:`, counts]]);

      h[job].mockRejectedValueOnce(new Error('no database'));
      await tick('03:00');
      expect(error).toHaveBeenCalledWith(
        `[automations-cron] ${label} failed:`,
        'no database'
      );
      log.mockRestore();
      error.mockRestore();
    }
  );
});

describe('GET /api/automations/cron — agent proposal expiry', () => {
  it('expires waiting proposals after the response, at most once per 5 minutes', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    vi.setSystemTime(new Date('2026-12-13T10:00:00Z'));
    await GET(req());
    expect(rpcCalls('agent_proposal_expire')).toEqual([]);
    await runAfter();
    expect(rpcCalls('agent_proposal_expire')).toEqual([
      ['agent_proposal_expire'],
    ]);

    vi.setSystemTime(new Date('2026-12-13T10:04:00Z'));
    await GET(req());
    await runAfter();
    expect(rpcCalls('agent_proposal_expire')).toHaveLength(1);

    vi.setSystemTime(new Date('2026-12-13T10:05:00Z'));
    await GET(req());
    await runAfter();
    expect(rpcCalls('agent_proposal_expire')).toHaveLength(2);
  });

  it('only logs a failed sweep', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    h.rpc.mockResolvedValue({ data: null, error: { message: 'boom' } });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await GET(req())).status).toBe(200);
    await expect(runAfter()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(
      '[automations-cron] agent proposal expiry failed:',
      'agent_proposal_expire failed'
    );
    log.mockRestore();
  });
});

describe('GET /api/automations/cron — change checks', () => {
  it('runs after the response, at most once per 5 minutes', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    vi.setSystemTime(new Date('2026-12-13T10:00:00Z'));
    await GET(req());
    expect(h.changeChecks).not.toHaveBeenCalled();
    await runAfter();
    expect(h.changeChecks).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-12-13T10:04:00Z'));
    await GET(req());
    await runAfter();
    expect(h.changeChecks).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-12-13T10:05:00Z'));
    await GET(req());
    await runAfter();
    expect(h.changeChecks).toHaveBeenCalledTimes(2);
  });

  it('never starts a second run while one is still going', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    let finish!: () => void;
    h.changeChecks.mockImplementationOnce(
      () =>
        new Promise((done) => {
          finish = () => done(NO_CHECKS);
        })
    );
    vi.setSystemTime(new Date('2026-12-13T10:00:00Z'));
    await GET(req());
    h.afterCallbacks.splice(0).forEach((cb) => void cb());
    await vi.advanceTimersByTimeAsync(0);
    expect(h.changeChecks).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-12-13T10:05:00Z'));
    await GET(req());
    h.afterCallbacks.splice(0).forEach((cb) => void cb());
    await vi.advanceTimersByTimeAsync(0);
    expect(h.changeChecks).toHaveBeenCalledTimes(1);

    finish();
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(new Date('2026-12-13T10:10:00Z'));
    await GET(req());
    await runAfter();
    expect(h.changeChecks).toHaveBeenCalledTimes(2);
  });

  it('logs only when something happened, and never throws', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const lines = () =>
      log.mock.calls.filter((c) => String(c[0]).includes('change checks'));
    const tick = async (minute: string) => {
      vi.setSystemTime(new Date(`2026-12-13T10:${minute}:00Z`));
      await GET(req());
      await runAfter();
    };
    await tick('00');
    expect(lines()).toHaveLength(0);
    h.changeChecks.mockResolvedValueOnce({ ...NO_CHECKS, found: 1 });
    await tick('05');
    expect(lines()).toHaveLength(1);
    h.changeChecks.mockRejectedValueOnce(new Error('db down'));
    await tick('10');
    expect(error).toHaveBeenCalledWith(
      '[automations-cron] change checks failed:',
      'db down'
    );
    log.mockRestore();
    error.mockRestore();
  });
});

describe('GET /api/automations/cron — case agents', () => {
  it('runs after the response, at most once per 5 minutes', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    vi.setSystemTime(new Date('2026-12-14T10:00:00Z'));
    await GET(req());
    expect(h.caseAgents).not.toHaveBeenCalled();
    await runAfter();
    expect(h.caseAgents).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-12-14T10:04:00Z'));
    await GET(req());
    await runAfter();
    expect(h.caseAgents).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-12-14T10:05:00Z'));
    await GET(req());
    await runAfter();
    expect(h.caseAgents).toHaveBeenCalledTimes(2);
  });

  it('never starts a second run while one is still going', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    let finish!: () => void;
    h.caseAgents.mockImplementationOnce(
      () =>
        new Promise((done) => {
          finish = () => done(NO_AGENTS);
        })
    );
    vi.setSystemTime(new Date('2026-12-14T10:00:00Z'));
    await GET(req());
    h.afterCallbacks.splice(0).forEach((cb) => void cb());
    await vi.advanceTimersByTimeAsync(0);
    expect(h.caseAgents).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-12-14T10:05:00Z'));
    await GET(req());
    h.afterCallbacks.splice(0).forEach((cb) => void cb());
    await vi.advanceTimersByTimeAsync(0);
    expect(h.caseAgents).toHaveBeenCalledTimes(1);

    finish();
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(new Date('2026-12-14T10:10:00Z'));
    await GET(req());
    await runAfter();
    expect(h.caseAgents).toHaveBeenCalledTimes(2);
  });

  it('logs only when something happened, and never throws', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const lines = () =>
      log.mock.calls.filter((c) => String(c[0]).includes('case agents'));
    const tick = async (minute: string) => {
      vi.setSystemTime(new Date(`2026-12-14T10:${minute}:00Z`));
      expect((await GET(req())).status).toBe(200);
      await runAfter();
    };
    await tick('00');
    expect(lines()).toHaveLength(0);
    h.caseAgents.mockResolvedValueOnce({ ...NO_AGENTS, proposed: 2 });
    await tick('05');
    expect(lines()).toHaveLength(1);
    h.caseAgents.mockRejectedValueOnce(new Error('db down'));
    await tick('10');
    expect(error).toHaveBeenCalledWith(
      '[automations-cron] case agents failed:',
      'db down'
    );
    log.mockRestore();
    error.mockRestore();
  });
});

describe('GET /api/automations/cron — owner drafts (432)', () => {
  it('runs after the response, at most once a minute', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    vi.setSystemTime(new Date('2026-12-14T10:00:00Z'));
    await GET(req());
    expect(h.ownerDrafts).not.toHaveBeenCalled();
    await runAfter();
    expect(h.ownerDrafts).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-12-14T10:00:30Z'));
    await GET(req());
    await runAfter();
    expect(h.ownerDrafts).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-12-14T10:01:00Z'));
    await GET(req());
    await runAfter();
    expect(h.ownerDrafts).toHaveBeenCalledTimes(2);
  });

  it('never starts a second run while one is still going', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    let finish!: () => void;
    h.ownerDrafts.mockImplementationOnce(
      () =>
        new Promise((done) => {
          finish = () => done(NO_DRAFTS);
        })
    );
    vi.setSystemTime(new Date('2026-12-14T10:00:00Z'));
    await GET(req());
    h.afterCallbacks.splice(0).forEach((cb) => void cb());
    await vi.advanceTimersByTimeAsync(0);

    vi.setSystemTime(new Date('2026-12-14T10:01:00Z'));
    await GET(req());
    h.afterCallbacks.splice(0).forEach((cb) => void cb());
    await vi.advanceTimersByTimeAsync(0);
    expect(h.ownerDrafts).toHaveBeenCalledTimes(1);

    finish();
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(new Date('2026-12-14T10:02:00Z'));
    await GET(req());
    await runAfter();
    expect(h.ownerDrafts).toHaveBeenCalledTimes(2);
  });

  it('logs only when something happened, and never throws', async () => {
    vi.resetModules();
    const { GET } = await import('./route');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const lines = () =>
      log.mock.calls.filter((c) => String(c[0]).includes('owner drafts'));
    const tick = async (minute: string) => {
      vi.setSystemTime(new Date(`2026-12-14T10:${minute}:00Z`));
      expect((await GET(req())).status).toBe(200);
      await runAfter();
    };
    await tick('00');
    expect(lines()).toHaveLength(0);
    h.ownerDrafts.mockResolvedValueOnce({ ...NO_DRAFTS, skipped: 1 });
    await tick('01');
    expect(lines()).toHaveLength(1);
    h.ownerDrafts.mockRejectedValueOnce(new Error('db down'));
    await tick('02');
    expect(error).toHaveBeenCalledWith(
      '[automations-cron] owner drafts failed:',
      'db down'
    );
    log.mockRestore();
    error.mockRestore();
  });
});
