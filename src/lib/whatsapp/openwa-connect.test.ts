import { describe, expect, it, vi } from 'vitest';

import {
  OPENWA_ADMIN_BASE,
  OPENWA_GIVE_UP_MS,
  OPENWA_PERSONAL_BASE,
  OPENWA_POLL_INTERVAL_MS,
  openwaPollDelayMs,
  cleanupPlan,
  connectReducer,
  initialConnectState,
  isKeepPollingStatus,
  isLinkedStatus,
  isNotLinkedStatus,
  isPolling,
  isStarting,
  openwaSessionUrls,
  needsCleanup,
  numberLinked,
  openwaStatusLabelKey,
  settleUnfinishedSession,
  wantsFreshStatus,
  type ConnectEvent,
  type ConnectState,
} from './openwa-connect';

function run(...events: ConnectEvent[]): ConnectState {
  return events.reduce(connectReducer, initialConnectState);
}

const T0 = 1_000_000;
const created: ConnectEvent[] = [
  { type: 'start' },
  { type: 'created', configId: 'cfg-1', at: T0 },
];

describe('status classes', () => {
  it('keeps polling only on the way to linked', () => {
    for (const s of ['created', 'initializing', 'qr_ready', 'authenticating'])
      expect(isKeepPollingStatus(s)).toBe(true);
    for (const s of ['ready', 'failed', 'action_required', 'disconnected'])
      expect(isKeepPollingStatus(s)).toBe(false);
  });

  it('treats only ready as linked', () => {
    expect(isLinkedStatus('ready')).toBe(true);
    expect(isLinkedStatus('authenticating')).toBe(false);
  });

  it('treats failed, action_required and disconnected as not linked', () => {
    for (const s of ['failed', 'action_required', 'disconnected'])
      expect(isNotLinkedStatus(s)).toBe(true);
    expect(isNotLinkedStatus('qr_ready')).toBe(false);
  });

  it('polls every 3 s and gives up after 5 minutes', () => {
    expect(OPENWA_POLL_INTERVAL_MS).toBe(3_000);
    expect(OPENWA_GIVE_UP_MS).toBe(300_000);
  });
});

describe('connectReducer', () => {
  it('walks idle → creating → waiting → QR → linking → connected', () => {
    let s = connectReducer(initialConnectState, { type: 'start' });
    expect(s.phase).toBe('creating');
    s = connectReducer(s, { type: 'created', configId: 'cfg-1', at: T0 });
    expect(s).toMatchObject({ phase: 'waitingForQr', configId: 'cfg-1' });
    expect(isPolling(s)).toBe(true);
    s = connectReducer(s, { type: 'polled', status: 'initializing', at: T0 });
    expect(s.phase).toBe('waitingForQr');
    s = connectReducer(s, {
      type: 'polled',
      status: 'qr_ready',
      qrCode: 'data:image/png;base64,AAA',
      at: T0 + 3_000,
    });
    expect(s).toMatchObject({
      phase: 'showingQr',
      qrCode: 'data:image/png;base64,AAA',
    });
    s = connectReducer(s, {
      type: 'polled',
      status: 'authenticating',
      at: T0 + 6_000,
    });
    expect(s).toMatchObject({ phase: 'linking', qrCode: null });
    s = connectReducer(s, {
      type: 'polled',
      status: 'ready',
      phone: '971501234567',
      at: T0 + 9_000,
    });
    expect(s).toMatchObject({ phase: 'connected', phone: '971501234567' });
    expect(isPolling(s)).toBe(false);
    expect(needsCleanup(s)).toBe(false);
  });

  it('keeps the last QR when a poll omits it', () => {
    const s = run(
      ...created,
      { type: 'polled', status: 'qr_ready', qrCode: 'qr-1', at: T0 },
      { type: 'polled', status: 'qr_ready', at: T0 + 3_000 }
    );
    expect(s.qrCode).toBe('qr-1');
  });

  it('fails as not linked on failed, action_required or disconnected', () => {
    for (const status of ['failed', 'action_required', 'disconnected']) {
      const s = run(
        ...created,
        { type: 'polled', status: 'qr_ready', qrCode: 'q', at: T0 },
        { type: 'polled', status, at: T0 + 3_000 }
      );
      expect(s).toMatchObject({ phase: 'failed', failure: 'notLinked' });
      expect(needsCleanup(s)).toBe(true);
    }
  });

  it('gives up after 5 minutes without ready, then allows a retry', () => {
    const still = run(...created, {
      type: 'polled',
      status: 'qr_ready',
      qrCode: 'q',
      at: T0 + OPENWA_GIVE_UP_MS - 1,
    });
    expect(still.phase).toBe('showingQr');
    const gone = connectReducer(still, {
      type: 'polled',
      status: 'qr_ready',
      qrCode: 'q',
      at: T0 + OPENWA_GIVE_UP_MS,
    });
    expect(gone).toMatchObject({ phase: 'failed', failure: 'timedOut' });
    const retry = connectReducer(gone, { type: 'start' });
    expect(retry).toMatchObject({ phase: 'creating', configId: null });
  });

  it('a ready answer at the deadline still connects', () => {
    const s = run(...created, {
      type: 'polled',
      status: 'ready',
      at: T0 + OPENWA_GIVE_UP_MS + 10,
    });
    expect(s.phase).toBe('connected');
  });

  it('treats a failed poll as transient until the clock runs out', () => {
    const s = run(...created, { type: 'pollFailed', at: T0 + 3_000 });
    expect(s.phase).toBe('waitingForQr');
    const t = connectReducer(s, {
      type: 'pollFailed',
      at: T0 + OPENWA_GIVE_UP_MS,
    });
    expect(t).toMatchObject({ phase: 'failed', failure: 'timedOut' });
  });

  it('reports a server without OpenWA set up', () => {
    const s = run(
      { type: 'start' },
      { type: 'createFailed', notConfigured: true }
    );
    expect(s).toMatchObject({ phase: 'failed', failure: 'notConfigured' });
    expect(needsCleanup(s)).toBe(false);
  });

  it('carries the server text when create fails', () => {
    const s = run(
      { type: 'start' },
      { type: 'createFailed', notConfigured: false, error: 'Gateway down' }
    );
    expect(s).toMatchObject({ failure: 'createFailed', error: 'Gateway down' });
  });

  it('tells a server that found no code from any other failed create', () => {
    const s = run(
      { type: 'start' },
      {
        type: 'createFailed',
        notConfigured: false,
        noCode: true,
        error: 'No code',
      }
    );
    expect(s).toMatchObject({
      phase: 'failed',
      failure: 'noCode',
      leftover: false,
    });
    expect(needsCleanup(s)).toBe(false);
  });

  it('keeps what a failed create or start says about a leftover', () => {
    const failed = { noCode: true, leftover: true };
    const create = run(
      { type: 'start' },
      { type: 'createFailed', notConfigured: false, ...failed }
    );
    expect(create.leftover).toBe(true);
    const relink: ConnectEvent = { type: 'relink', configId: 'c', at: T0 };
    const start = run(relink, {
      type: 'startAnswered',
      ok: false,
      ...failed,
    });
    expect(start.leftover).toBe(true);
    // The next try starts clean.
    expect(connectReducer(create, { type: 'start' }).leftover).toBe(false);
    expect(connectReducer(start, relink).leftover).toBe(false);
  });

  it('is starting only until the server has answered', () => {
    expect(isStarting(initialConnectState)).toBe(false);
    expect(isStarting(run({ type: 'start' }))).toBe(true);
    expect(isStarting(run(...created))).toBe(false);
    const relink: ConnectEvent = { type: 'relink', configId: 'c', at: T0 };
    expect(isStarting(run(relink))).toBe(true);
    expect(isStarting(run(relink, { type: 'startAnswered', ok: true }))).toBe(
      false
    );
  });

  it('cancel while linking asks for cleanup and ignores late polls', () => {
    let s = run(...created, {
      type: 'polled',
      status: 'qr_ready',
      qrCode: 'q',
      at: T0,
    });
    s = connectReducer(s, { type: 'cancel' });
    expect(s.phase).toBe('cancelled');
    expect(needsCleanup(s)).toBe(true);
    const late = connectReducer(s, {
      type: 'polled',
      status: 'ready',
      at: T0 + 1,
    });
    expect(late.phase).toBe('cancelled');
  });

  it('cannot cancel a connected number', () => {
    const s = run(...created, { type: 'polled', status: 'ready', at: T0 });
    expect(connectReducer(s, { type: 'cancel' }).phase).toBe('connected');
  });

  it('ignores a second start while creating', () => {
    const s = run({ type: 'start' });
    expect(connectReducer(s, { type: 'start' })).toBe(s);
  });
});

describe('openwaStatusLabelKey', () => {
  it('maps every OpenWA status to a label key', () => {
    expect(openwaStatusLabelKey('created')).toBe('starting');
    expect(openwaStatusLabelKey('initializing')).toBe('starting');
    expect(openwaStatusLabelKey('qr_ready')).toBe('scan');
    expect(openwaStatusLabelKey('authenticating')).toBe('linking');
    expect(openwaStatusLabelKey('ready')).toBe('ready');
    expect(openwaStatusLabelKey('disconnected')).toBe('disconnected');
    expect(openwaStatusLabelKey('action_required')).toBe('actionRequired');
    expect(openwaStatusLabelKey('failed')).toBe('failed');
    expect(openwaStatusLabelKey('something_new')).toBe('starting');
  });
});

describe('late link on close', () => {
  const timedOutState = run(...created, {
    type: 'polled',
    status: 'qr_ready',
    qrCode: 'q',
    at: T0 + OPENWA_GIVE_UP_MS,
  });

  it('checks first when the dialog gave up or is closed mid-poll', () => {
    expect(timedOutState).toMatchObject({
      phase: 'failed',
      failure: 'timedOut',
    });
    expect(cleanupPlan(timedOutState)).toBe('checkFirst');
    const midPoll = run(...created, {
      type: 'polled',
      status: 'authenticating',
      at: T0,
    });
    expect(cleanupPlan(midPoll)).toBe('checkFirst');
  });

  it('removes straight away when OpenWA said it will not link', () => {
    const s = run(...created, { type: 'polled', status: 'failed', at: T0 });
    expect(cleanupPlan(s)).toBe('remove');
  });

  it('has nothing to clean up once connected or before a session', () => {
    expect(
      cleanupPlan(run(...created, { type: 'polled', status: 'ready', at: T0 }))
    ).toBe('none');
    expect(cleanupPlan(initialConnectState)).toBe('none');
  });

  it('keeps a session that linked after the give-up, without deleting it', async () => {
    const remove = vi.fn(async () => null);
    const outcome = await settleUnfinishedSession(cleanupPlan(timedOutState), {
      checkStatus: async () => ({ status: 'ready', phone: '971500000001' }),
      remove,
    });
    expect(outcome).toEqual({ kind: 'kept', phone: '971500000001' });
    expect(remove).not.toHaveBeenCalled();
  });

  it('leaves the row for the sweep when the check does not answer, or the phone is mid-link', async () => {
    for (const checkStatus of [
      async () => null,
      async () => {
        throw new Error('network error');
      },
      async () => ({ status: 'authenticating' }),
    ]) {
      const remove = vi.fn(async () => null);
      const outcome = await settleUnfinishedSession('checkFirst', {
        checkStatus,
        remove,
      });
      expect(outcome).toEqual({ kind: 'leftForSweep' });
      expect(remove).not.toHaveBeenCalled();
    }
  });

  it('deletes when the check says not linked', async () => {
    for (const answer of [
      { status: 'qr_ready' },
      { status: 'failed' },
      { status: 'disconnected' },
    ]) {
      const remove = vi.fn(async () => null);
      const outcome = await settleUnfinishedSession('checkFirst', {
        checkStatus: async () => answer,
        remove,
      });
      expect(outcome).toEqual({ kind: 'removed' });
      expect(remove).toHaveBeenCalledTimes(1);
    }
  });

  it('does not ask before a plain remove, and reports a failed one', async () => {
    const checkStatus = vi.fn(async () => ({ status: 'ready' }));
    const outcome = await settleUnfinishedSession('remove', {
      checkStatus,
      remove: async () => 'HTTP 500',
    });
    expect(outcome).toEqual({ kind: 'removeFailed', error: 'HTTP 500' });
    expect(checkStatus).not.toHaveBeenCalled();
  });

  it('lateLinked turns a timed-out dialog into connected, and nothing else', () => {
    const s = connectReducer(timedOutState, {
      type: 'lateLinked',
      phone: '971500000001',
    });
    expect(s).toMatchObject({ phase: 'connected', phone: '971500000001' });
    expect(needsCleanup(s)).toBe(false);
    const notLinked = run(...created, {
      type: 'polled',
      status: 'failed',
      at: T0,
    });
    expect(connectReducer(notLinked, { type: 'lateLinked' })).toBe(notLinked);
  });
});

describe('openwaSessionUrls', () => {
  it('builds the admin routes the dialog always used', () => {
    const urls = openwaSessionUrls(OPENWA_ADMIN_BASE);
    expect(urls.create).toBe('/api/whatsapp/config/openwa');
    expect(urls.status('a b')).toBe('/api/whatsapp/config/openwa/a%20b/status');
    expect(urls.session('a b')).toBe('/api/whatsapp/config/openwa/a%20b');
  });

  it('builds the personal routes', () => {
    const urls = openwaSessionUrls(OPENWA_PERSONAL_BASE);
    expect(urls.create).toBe('/api/whatsapp/personal');
    expect(urls.status('c1')).toBe('/api/whatsapp/personal/c1/status');
    expect(urls.session('c1')).toBe('/api/whatsapp/personal/c1');
  });

  it('gives the close-check a status read of its own on both bases', () => {
    for (const base of [OPENWA_ADMIN_BASE, OPENWA_PERSONAL_BASE]) {
      const url = openwaSessionUrls(base).freshStatus('c 1');
      expect(url).toBe(`${base}/c%201/status?fresh=1`);
      expect(wantsFreshStatus(`https://crm.test${url}`)).toBe(true);
    }
    const poll = openwaSessionUrls(OPENWA_ADMIN_BASE).status('c1');
    expect(wantsFreshStatus(`https://crm.test${poll}`)).toBe(false);
  });

  it('builds the "Scan again" start route on both bases', () => {
    for (const base of [OPENWA_ADMIN_BASE, OPENWA_PERSONAL_BASE]) {
      expect(openwaSessionUrls(base).start('x')).toBe(`${base}/x/start`);
      expect(openwaSessionUrls(base).start('c 1')).toBe(`${base}/c%201/start`);
    }
  });
});

describe('Scan again (relink)', () => {
  const relink: ConnectEvent = { type: 'relink', configId: 'cfg-9', at: T0 };
  const started: ConnectEvent = { type: 'startAnswered', ok: true };

  it('create flow never holds polls for a start', () => {
    const s = run(...created);
    expect(s.startPending).toBe(false);
    expect(
      connectReducer(s, { type: 'polled', status: 'qr_ready', at: T0 + 1 })
        .phase
    ).toBe('showingQr');
  });

  it('polls the existing number without creating one', () => {
    const s = run(relink);
    expect(s).toMatchObject({
      phase: 'waitingForQr',
      configId: 'cfg-9',
      startedAt: T0,
      relink: true,
    });
    expect(isPolling(s)).toBe(true);
  });

  it('holds every poll until the start has answered', () => {
    const pending = run(relink);
    expect(pending.startPending).toBe(true);
    const polled = connectReducer(pending, {
      type: 'polled',
      status: 'failed',
      at: T0,
    });
    // A `failed` read before the start took effect must not end the dialog.
    expect(polled).toBe(pending);
    const answered = connectReducer(pending, started);
    expect(answered).toMatchObject({
      phase: 'waitingForQr',
      startPending: false,
    });
    expect(
      connectReducer(answered, { type: 'polled', status: 'failed', at: T0 })
    ).toMatchObject({ phase: 'failed', failure: 'notLinked' });
  });

  it('a start that failed ends in the failed state with the server text', () => {
    const s = run(relink, { type: 'startAnswered', ok: false, error: 'busy' });
    expect(s).toMatchObject({
      phase: 'failed',
      failure: 'createFailed',
      error: 'busy',
      startPending: false,
    });
    expect(isPolling(s)).toBe(false);
    expect(needsCleanup(s)).toBe(false);
    const bare = run(relink, { type: 'startAnswered', ok: false });
    expect(bare).toMatchObject({ failure: 'createFailed', error: null });
    const none = run(relink, {
      type: 'startAnswered',
      ok: false,
      noCode: true,
    });
    expect(none).toMatchObject({ phase: 'failed', failure: 'noCode' });
  });

  it('Retry repeats the hold: pending again, then polls after the answer', () => {
    const failed = run(relink, { type: 'startAnswered', ok: false });
    const again = connectReducer(failed, { ...relink, at: T0 + 60_000 });
    expect(again).toMatchObject({ phase: 'waitingForQr', startPending: true });
    const ok = connectReducer(again, started);
    expect(ok.startPending).toBe(false);
    expect(
      connectReducer(ok, {
        type: 'polled',
        status: 'qr_ready',
        at: T0 + 61_000,
      }).phase
    ).toBe('showingQr');
  });

  it('ignores a start answer outside a pending relink', () => {
    const create = run(...created);
    expect(connectReducer(create, started)).toBe(create);
    const ok = run(relink, started);
    expect(connectReducer(ok, { type: 'startAnswered', ok: false })).toBe(ok);
  });

  it('shows the QR, then connects', () => {
    let s = run(relink, started, {
      type: 'polled',
      status: 'qr_ready',
      qrCode: 'data:image/png;base64,QQ',
      at: T0 + 3_000,
    });
    expect(s).toMatchObject({
      phase: 'showingQr',
      qrCode: 'data:image/png;base64,QQ',
    });
    s = connectReducer(s, {
      type: 'polled',
      status: 'ready',
      phone: '971500000000',
      at: T0 + 6_000,
    });
    expect(s).toMatchObject({ phase: 'connected', phone: '971500000000' });
  });

  it('never plans to delete the number, mid-poll, failed or timed out', () => {
    const polling = run(relink, started, {
      type: 'polled',
      status: 'qr_ready',
      at: T0 + 3_000,
    });
    expect(needsCleanup(polling)).toBe(false);
    expect(cleanupPlan(polling)).toBe('none');
    const failed = run(relink, started, {
      type: 'polled',
      status: 'failed',
      at: T0,
    });
    expect(failed).toMatchObject({ phase: 'failed', failure: 'notLinked' });
    expect(cleanupPlan(failed)).toBe('none');
    const timedOut = run(relink, started, {
      type: 'polled',
      status: 'qr_ready',
      at: T0 + OPENWA_GIVE_UP_MS,
    });
    expect(timedOut).toMatchObject({ phase: 'failed', failure: 'timedOut' });
    expect(cleanupPlan(timedOut)).toBe('none');
    expect(cleanupPlan(connectReducer(timedOut, { type: 'cancel' }))).toBe(
      'none'
    );
  });

  it('waits through disconnected while OpenWA restarts the session', () => {
    const s = run(relink, started, {
      type: 'polled',
      status: 'disconnected',
      at: T0 + 3_000,
    });
    expect(s.phase).toBe('waitingForQr');
    // A new number's dialog still fails on it: the phone refused.
    const fresh = run(...created, {
      type: 'polled',
      status: 'disconnected',
      at: T0 + 3_000,
    });
    expect(fresh).toMatchObject({ phase: 'failed', failure: 'notLinked' });
  });

  it('starts again after a failure, and not while polling', () => {
    const failed = run(relink, started, {
      type: 'polled',
      status: 'failed',
      at: T0,
    });
    const again = connectReducer(failed, { ...relink, at: T0 + 60_000 });
    expect(again).toMatchObject({
      phase: 'waitingForQr',
      startedAt: T0 + 60_000,
      failure: null,
      relink: true,
    });
    const polling = run(relink, started);
    expect(connectReducer(polling, { ...relink, configId: 'other' })).toBe(
      polling
    );
  });

  it('only closing (reset) leaves relink mode; then Connect works', () => {
    const failed = run(relink, started, {
      type: 'polled',
      status: 'failed',
      at: T0,
    });
    const reset = connectReducer(failed, { type: 'reset' });
    expect(reset.relink).toBe(false);
    expect(connectReducer(reset, { type: 'start' })).toMatchObject({
      phase: 'creating',
      relink: false,
    });
  });
});

describe('numberLinked', () => {
  it('follows the live answer when there is one', () => {
    expect(numberLinked('connected', 'qr_ready')).toBe(false);
    expect(numberLinked('disconnected', 'ready')).toBe(true);
  });
  it('reads the saved status in the CRM’s own words otherwise', () => {
    expect(numberLinked('connected', null)).toBe(true);
    expect(numberLinked('disconnected', null)).toBe(false);
    // The old badge compared the saved status with OpenWA's `ready`.
    expect(numberLinked('ready', null)).toBe(false);
  });
});

describe('Scan again never creates', () => {
  it('ignores start for as long as the dialog is in relink mode', () => {
    const timedOut = run(
      { type: 'relink', configId: 'cfg-9', at: T0 },
      { type: 'pollFailed', at: T0 + OPENWA_GIVE_UP_MS }
    );
    expect(timedOut).toMatchObject({ phase: 'failed', failure: 'timedOut' });
    expect(connectReducer(timedOut, { type: 'start' })).toBe(timedOut);
  });
});

describe('openwaPollDelayMs', () => {
  it('polls at once first, then every interval', () => {
    expect(openwaPollDelayMs(0, false)).toBe(0);
    expect(openwaPollDelayMs(1, false)).toBe(OPENWA_POLL_INTERVAL_MS);
  });

  it('does not poll while the tab is hidden', () => {
    expect(openwaPollDelayMs(0, true)).toBeNull();
    expect(openwaPollDelayMs(7, true)).toBeNull();
  });
});

describe('connectReducer — a refused phone', () => {
  it('fails with the server text and leaves nothing to clean up', () => {
    let state = connectReducer(initialConnectState, { type: 'start' });
    state = connectReducer(state, { type: 'created', configId: 'c1', at: 0 });
    state = connectReducer(state, { type: 'refused', error: 'in use' });
    expect(state).toMatchObject({
      phase: 'failed',
      failure: 'refused',
      error: 'in use',
      configId: null,
    });
    expect(cleanupPlan(state)).toBe('none');
  });

  it('is ignored once the dialog is no longer polling', () => {
    const state = connectReducer(initialConnectState, {
      type: 'refused',
      error: 'in use',
    });
    expect(state).toBe(initialConnectState);
  });
});
