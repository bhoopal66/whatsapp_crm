import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const h = vi.hoisted(() => ({
  channels: [] as unknown[],
}));

vi.mock('./channels', () => ({
  loadLinkedChannelsForHealth: async () => h.channels,
}));

const samePhone = vi.hoisted(() => ({
  check: vi.fn(),
  disconnect: vi.fn(),
}));
const statusRead = vi.hoisted(() => vi.fn());
const webhook = vi.hoisted(() => ({ ensure: vi.fn() }));
vi.mock('./openwa-number', () => ({
  ensureWebhook: webhook.ensure,
  phoneAlreadyConnected: samePhone.check,
  disconnectOpenWANumber: samePhone.disconnect,
  probeOpenWANumber: statusRead,
}));

// The OpenWA sweeps run for real unless a test says otherwise.
const cleanup = vi.hoisted(() => ({
  sweep: vi.fn(),
  park: vi.fn(),
}));
vi.mock('./openwa-cleanup', async (importOriginal) => {
  const real = await importOriginal<typeof import('./openwa-cleanup')>();
  cleanup.sweep.mockImplementation(real.sweepAbandonedOpenWASessions);
  cleanup.park.mockImplementation(real.parkIdleOpenWASessions);
  return {
    ...real,
    sweepAbandonedOpenWASessions: cleanup.sweep,
    parkIdleOpenWASessions: cleanup.park,
  };
});

import {
  answerOpenWAStatus,
  channelHealthAlert,
  everyInterval,
  nextHealth,
  pairedNumberPatch,
  recheckNumber,
  runChannelHealthCheck,
  type HealthVerdict,
} from './channel-health';
import type { ChannelProbe } from './provider';
import type { WhatsAppChannel } from './channels';
import { isBanned } from './whapi-ban';

const up = (status: string) => ({ ok: true as const, status });
const refused = (httpStatus: number | null) => ({
  ok: false as const,
  httpStatus,
  message: 'Whapi request failed: timeout',
});

describe('nextHealth', () => {
  it('marks a paired channel connected, and alerts only when it was down', () => {
    expect(nextHealth('disconnected', up('AUTH'))).toMatchObject({
      status: 'connected',
      notify: 'up',
      reason: 'paired',
    });
    expect(nextHealth('connected', up('AUTH')).notify).toBeNull();
  });

  it('marks a logged-out (QR) or errored channel disconnected', () => {
    expect(nextHealth('connected', up('QR'))).toMatchObject({
      status: 'disconnected',
      notify: 'down',
      reason: 'logged_out',
      detail: 'QR',
    });
    expect(nextHealth('connected', up('ERROR'))).toMatchObject({
      status: 'disconnected',
      notify: 'down',
      reason: 'error_state',
    });
  });

  it('names the reason Whapi gives', () => {
    expect(
      nextHealth('connected', { ...up('ERROR'), reason: 'bad proxy' })
    ).toMatchObject({ reason: 'error_state', detail: 'ERROR (bad proxy)' });
    expect(
      nextHealth('connected', { ...up('ERROR'), reason: 'banned' })
    ).toMatchObject({
      status: 'disconnected',
      notify: 'down',
      reason: 'banned',
      detail: 'ERROR (banned)',
    });
  });

  it('alerts once per transition, not on every tick', () => {
    expect(nextHealth('disconnected', up('QR')).notify).toBeNull();
    expect(nextHealth('disconnected', refused(401)).notify).toBeNull();
  });

  it('treats a refused probe as down: token (401/403), channel gone (404), billing (402)', () => {
    for (const code of [401, 403, 404]) {
      expect(nextHealth('connected', refused(code))).toMatchObject({
        status: 'disconnected',
        notify: 'down',
        reason: 'token_refused',
        detail: `HTTP ${code}`,
      });
    }
    expect(nextHealth('connected', refused(402))).toMatchObject({
      status: 'disconnected',
      reason: 'billing',
    });
  });

  it('leaves the status alone on anything ambiguous', () => {
    // LAUNCH/INIT: starting or syncing (a re-pair passes through them).
    // NOT_INIT: what a body with no status text maps to. SLEEP: a word
    // outside the enum. 5xx/timeout: Whapi's blip, not the number's.
    for (const probe of [
      up('LAUNCH'),
      up('INIT'),
      up('NOT_INIT'),
      up('SLEEP'),
      refused(503),
      refused(500),
      refused(null),
    ]) {
      for (const prev of ['connected', 'disconnected']) {
        expect(nextHealth(prev, probe)).toMatchObject({
          status: prev,
          notify: null,
          reason: 'inconclusive',
        });
      }
    }
  });
});

describe('channelHealthAlert', () => {
  const channel = {
    label: null,
    wabaId: '971500001234',
    phoneNumberId: 'NIGHTW-JJC9J',
  };
  const down = (reason: HealthVerdict['reason'], detail = 'QR') =>
    ({
      status: 'disconnected',
      notify: 'down',
      reason,
      detail,
    }) as HealthVerdict;

  it('names the number, the physical fix and who does it for a logout', () => {
    const alert = channelHealthAlert(channel, down('logged_out'))!;
    expect(alert.type).toBe('channel_disconnected');
    expect(alert.title).toBe('WhatsApp number …1234 is logged out');
    expect(alert.body).toContain('+971500001234');
    expect(alert.body).toContain('panel.whapi.cloud');
    expect(alert.body).toMatch(/whoever holds that phone scans it/);
    expect(alert.body).toMatch(/Linked devices → Link a device/);
    expect(alert.body).toMatch(/Do not re-save the token/);
  });

  it('sends a revoked token to Settings instead', () => {
    const alert = channelHealthAlert(
      channel,
      down('token_refused', 'HTTP 401')
    )!;
    expect(alert.title).toBe('WhatsApp number …1234 is disconnected');
    expect(alert.body).toContain('HTTP 401');
    expect(alert.body).toMatch(/Settings → WhatsApp/);
  });

  it('sends a channel that does not start to Whapi, not to a QR code', () => {
    const { body } = channelHealthAlert(
      channel,
      down('error_state', 'ERROR (bad proxy)')
    )!;
    expect(body).toContain('ERROR (bad proxy)');
    expect(body).toContain('channel ID NIGHTW-JJC9J');
    expect(body).toMatch(/Whapi support has to restart it/);
    expect(body).not.toMatch(/re-pair|scans it/);
  });

  it('sends a number that WhatsApp blocked to its phone, not to Whapi', () => {
    const { title, body } = channelHealthAlert(
      channel,
      down('banned', 'ERROR (banned)')
    )!;
    expect(title).toBe('WhatsApp has blocked the number …1234');
    expect(body).toMatch(/Open WhatsApp on the phone with \+971500001234/);
    expect(body).toMatch(/tap Request review/);
    expect(body).toMatch(/every reply from this number fails/);
    expect(body).not.toMatch(/scan|support/i);
  });

  it('words a lapsed subscription', () => {
    expect(
      channelHealthAlert(channel, down('billing', 'HTTP 402'))!.body
    ).toMatch(/subscription has lapsed/);
  });

  it('uses the label when there is one, and survives a row with no number', () => {
    expect(
      channelHealthAlert({ ...channel, label: 'Support' }, down('logged_out'))!
        .title
    ).toBe('WhatsApp number Support (…1234) is logged out');
    // The default label is the number itself: not repeated.
    expect(
      channelHealthAlert(
        { ...channel, label: 'WhatsApp 971500001234' },
        down('logged_out')
      )!.title
    ).toBe('WhatsApp number …1234 is logged out');
    const bare = channelHealthAlert(
      { ...channel, wabaId: null },
      down('logged_out')
    )!;
    expect(bare.title).toBe('WhatsApp number NIGHTW-JJC9J is logged out');
    expect(bare.body).toContain('The phone with this number');
  });

  it('announces a recovery, and that what was missed is on its way', () => {
    const alert = channelHealthAlert(channel, {
      status: 'connected',
      notify: 'up',
      reason: 'paired',
      detail: 'AUTH',
    })!;
    expect(alert.type).toBe('channel_reconnected');
    expect(alert.title).toBe('WhatsApp number …1234 is connected again');
    expect(alert.body).toMatch(/while it was down is fetched now/);
    expect(alert.body).toMatch(/Re-send any replies that failed/);
  });

  it('has nothing to say without a transition', () => {
    expect(
      channelHealthAlert(channel, {
        status: 'connected',
        notify: null,
        reason: 'paired',
        detail: 'AUTH',
      })
    ).toBeNull();
  });
});

// ------------------------------------------------------------
// The sweep, over a recording Supabase fake.
// ------------------------------------------------------------

interface Op {
  table: string;
  calls: Array<[string, unknown[]]>;
}

function fakeAdmin(opts: {
  /** Row ids whose conditional update matches nothing (moved by someone else). */
  stale?: string[];
  /** Row ids whose update errors. */
  broken?: string[];
  profiles?: Array<{ user_id: string }>;
  /** The profiles read errors. */
  profilesError?: string;
  /** The notifications insert errors (e.g. 065's CHECK not applied yet). */
  insertError?: string;
  /** How the second write to a row — the undo — answers. */
  undo?: 'moved' | 'broken';
}) {
  const ops: Op[] = [];
  const writes = new Map<string, number>();
  const db = {
    from(table: string) {
      const op: Op = { table, calls: [] };
      ops.push(op);
      const builder: Record<string, unknown> = {};
      for (const m of ['select', 'update', 'insert', 'eq', 'in', 'is']) {
        builder[m] = (...args: unknown[]) => {
          op.calls.push([m, args]);
          return builder;
        };
      }
      builder.then = (resolve: (r: unknown) => unknown) => {
        if (table === 'whatsapp_config') {
          const id = op.calls.find(
            ([m, a]) => m === 'eq' && a[0] === 'id'
          )?.[1][1] as string;
          const nth = (writes.get(id) ?? 0) + 1;
          writes.set(id, nth);
          if (nth === 2 && opts.undo === 'broken') {
            return resolve({ data: null, error: { message: 'undo boom' } });
          }
          if (nth === 2 && opts.undo === 'moved') {
            return resolve({ data: [], error: null });
          }
          if (opts.broken?.includes(id)) {
            return resolve({ data: null, error: { message: 'boom' } });
          }
          return resolve({
            data: opts.stale?.includes(id) ? [] : [{ id }],
            error: null,
          });
        }
        if (table === 'profiles') {
          if (opts.profilesError) {
            return resolve({
              data: null,
              error: { message: opts.profilesError },
            });
          }
          return resolve({
            data: opts.profiles ?? [{ user_id: 'owner-1' }],
            error: null,
          });
        }
        if (table === 'notifications' && opts.insertError) {
          return resolve({ error: { message: opts.insertError } });
        }
        return resolve({ error: null });
      };
      return builder;
    },
  } as unknown as SupabaseClient;
  const calls = (table: string, method: string) =>
    ops
      .filter((o) => o.table === table)
      .flatMap((o) => o.calls.filter(([m]) => m === method).map(([, a]) => a));
  return { db, ops, calls };
}

function whapi(
  id: string,
  status: string,
  accountId = 'acct-1'
): WhatsAppChannel {
  return {
    id,
    accountId,
    provider: 'whapi',
    label: null,
    phoneNumberId: `ch-${id}`,
    wabaId: '971500001234',
    accessToken: `tok-${id}`,
    appSecret: null,
    isPrimary: true,
    mirrorInboundMedia: true,
    status,
    isPersonal: false,
    personalUserId: null,
  };
}

const probeResult = (status: string): ChannelProbe => ({
  status,
  authorized: status === 'AUTH',
  phone: null,
});

const NOW = new Date('2026-09-29T13:00:00Z');

describe('runChannelHealthCheck', () => {
  beforeEach(() => {
    h.channels = [];
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('marks a logged-out number down, scoped to its account, and alerts owners and admins', async () => {
    h.channels = [whapi('w1', 'connected')];
    const { db, calls } = fakeAdmin({
      profiles: [{ user_id: 'owner-1' }, { user_id: 'admin-2' }],
    });

    const summary = await runChannelHealthCheck(db, {
      probe: async () => probeResult('QR'),
      now: () => NOW,
    });

    expect(summary).toEqual({ checked: 1, changed: 1, notified: 2, failed: 0 });
    expect(calls('whatsapp_config', 'update')).toEqual([
      [{ status: 'disconnected' }],
    ]);
    // By id AND account, and only if nobody moved it since it was read.
    expect(calls('whatsapp_config', 'eq')).toEqual([
      ['id', 'w1'],
      ['account_id', 'acct-1'],
      ['status', 'connected'],
    ]);
    expect(calls('profiles', 'eq')).toEqual([['account_id', 'acct-1']]);
    expect(calls('profiles', 'in')).toEqual([
      ['account_role', ['owner', 'admin']],
    ]);
    expect(calls('profiles', 'is')).toEqual([['deactivated_at', null]]);
    const [[rows]] = calls('notifications', 'insert') as [
      [Array<Record<string, unknown>>],
    ];
    expect(rows.map((r) => r.user_id)).toEqual(['owner-1', 'admin-2']);
    expect(rows[0]).toMatchObject({
      account_id: 'acct-1',
      type: 'channel_disconnected',
      conversation_id: null,
      title: 'WhatsApp number …1234 is logged out',
    });
  });

  it('stamps connected_at when a number comes back', async () => {
    h.channels = [whapi('w1', 'disconnected')];
    const { db, calls } = fakeAdmin({});
    await runChannelHealthCheck(db, {
      probe: async () => probeResult('AUTH'),
      now: () => NOW,
    });
    expect(calls('whatsapp_config', 'update')).toEqual([
      [{ status: 'connected', connected_at: NOW.toISOString() }],
    ]);
    const [[rows]] = calls('notifications', 'insert') as [
      [Array<Record<string, unknown>>],
    ];
    expect(rows[0].type).toBe('channel_reconnected');
  });

  it('writes nothing when nothing changed or the probe is inconclusive', async () => {
    h.channels = [whapi('w1', 'connected'), whapi('w2', 'connected')];
    const { db, ops } = fakeAdmin({});
    const summary = await runChannelHealthCheck(db, {
      probe: async (c) => probeResult(c.id === 'w1' ? 'AUTH' : 'LAUNCH'),
    });
    expect(summary).toEqual({ checked: 2, changed: 0, notified: 0, failed: 0 });
    expect(ops).toEqual([]);
  });

  it('logs each answer of a number that stays down once, and again after it was back', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { db } = fakeAdmin({});
    const tick = async (stored: string, status: string, reason?: string) => {
      h.channels = [whapi('w-log', stored)];
      await runChannelHealthCheck(db, {
        probe: async () => ({ ...probeResult(status), reason }),
      });
    };
    const said = () => {
      const lines = warn.mock.calls.flat();
      warn.mockClear();
      return lines;
    };
    for (let i = 0; i < 2; i++) {
      await tick('disconnected', 'ERROR', 'bad proxy');
      await tick('disconnected', 'LAUNCH');
    }
    expect(said()).toEqual([
      '[channel-health] w-log: still down (ERROR (bad proxy))',
      '[channel-health] w-log: still down (LAUNCH)',
    ]);
    // It comes up, and is down again at the next look.
    await tick('disconnected', 'AUTH');
    said();
    await tick('disconnected', 'LAUNCH');
    expect(said()).toEqual(['[channel-health] w-log: still down (LAUNCH)']);
    // One that works, and only starts up again, is not called down.
    await tick('connected', 'LAUNCH');
    expect(said()).toEqual([
      "[channel-health] w-log: inconclusive probe (LAUNCH); status left 'connected'",
    ]);
    warn.mockRestore();
  });

  it('keeps in mind that WhatsApp blocked a number until Whapi clearly says otherwise', async () => {
    const { db } = fakeAdmin({});
    h.channels = [whapi('w-ban', 'disconnected')];
    const tick = async (probe: () => ChannelProbe) => {
      await runChannelHealthCheck(db, { probe: async () => probe() });
      return isBanned('w-ban');
    };
    const says = (status: string, reason?: string) => () => ({
      ...probeResult(status),
      reason,
    });
    const noAnswer = () => {
      throw Object.assign(new Error('timeout'), { status: 503 });
    };
    expect(await tick(says('LAUNCH'))).toBe(false);
    expect(await tick(says('ERROR', 'banned'))).toBe(true);
    // Whapi goes on trying to start the channel.
    expect(await tick(says('INIT'))).toBe(true);
    expect(await tick(noAnswer)).toBe(true);
    expect(isBanned('w-other')).toBe(false);
    expect(await tick(says('ERROR', 'bad proxy'))).toBe(false);
    await tick(says('ERROR', 'banned'));
    expect(await tick(says('QR'))).toBe(false);
    await tick(says('ERROR', 'banned'));
    expect(await tick(says('AUTH'))).toBe(false);
  });

  it('treats a refused probe as down and a gateway timeout as nothing', async () => {
    h.channels = [whapi('w1', 'connected'), whapi('w2', 'connected')];
    const { db, calls } = fakeAdmin({});
    const summary = await runChannelHealthCheck(db, {
      probe: async (c) => {
        throw Object.assign(new Error('x'), {
          status: c.id === 'w1' ? 401 : 503,
        });
      },
    });
    expect(summary.changed).toBe(1);
    expect(calls('whatsapp_config', 'eq')[0]).toEqual(['id', 'w1']);
  });

  it('does not alert when another writer moved the row first', async () => {
    h.channels = [whapi('w1', 'connected')];
    const { db, calls } = fakeAdmin({ stale: ['w1'] });
    const summary = await runChannelHealthCheck(db, {
      probe: async () => probeResult('QR'),
    });
    expect(summary.changed).toBe(0);
    expect(calls('notifications', 'insert')).toEqual([]);
  });

  it('keeps going past a number whose write fails', async () => {
    h.channels = [whapi('w1', 'connected'), whapi('w2', 'connected', 'acct-2')];
    const { db, calls } = fakeAdmin({ broken: ['w1'] });
    const summary = await runChannelHealthCheck(db, {
      probe: async () => probeResult('QR'),
    });
    expect(summary).toMatchObject({ checked: 2, changed: 1, failed: 1 });
    const [[rows]] = calls('notifications', 'insert') as [
      [Array<Record<string, unknown>>],
    ];
    expect(rows[0].account_id).toBe('acct-2');
  });

  it('puts the status back when the alert cannot be saved, so the next tick alerts', async () => {
    // Before 065 widens the CHECK, the insert fails. Moving the status
    // anyway made the next tick see nothing to report: the owner was
    // never told the number was logged out.
    h.channels = [whapi('w1', 'connected')];
    const first = fakeAdmin({
      insertError:
        'new row for relation "notifications" violates check constraint "notifications_type_check"',
    });
    const probe = async () => probeResult('QR');

    const failed = await runChannelHealthCheck(first.db, { probe });
    expect(failed).toEqual({ checked: 1, changed: 0, notified: 0, failed: 1 });
    expect(first.calls('whatsapp_config', 'update')).toEqual([
      [{ status: 'disconnected' }],
      [{ status: 'connected' }],
    ]);
    // The undo only reverts what this tick wrote.
    expect(first.calls('whatsapp_config', 'eq').slice(3)).toEqual([
      ['id', 'w1'],
      ['account_id', 'acct-1'],
      ['status', 'disconnected'],
    ]);

    // Next tick: the row still says 'connected', so the transition and
    // its alert run again.
    h.channels = [whapi('w1', 'connected')];
    const second = fakeAdmin({});
    const summary = await runChannelHealthCheck(second.db, { probe });
    expect(summary).toEqual({ checked: 1, changed: 1, notified: 1, failed: 0 });
    const [[rows]] = second.calls('notifications', 'insert') as [
      [Array<Record<string, unknown>>],
    ];
    expect(rows[0]).toMatchObject({
      type: 'channel_disconnected',
      title: 'WhatsApp number …1234 is logged out',
    });
  });

  it('puts the status back when the owners cannot be read', async () => {
    h.channels = [whapi('w1', 'connected')];
    const { db, calls } = fakeAdmin({ profilesError: 'pooler timeout' });
    const summary = await runChannelHealthCheck(db, {
      probe: async () => probeResult('QR'),
    });
    expect(summary).toMatchObject({ changed: 0, failed: 1 });
    expect(calls('whatsapp_config', 'update')).toEqual([
      [{ status: 'disconnected' }],
      [{ status: 'connected' }],
    ]);
    expect(calls('notifications', 'insert')).toEqual([]);
  });

  it('keeps a recovered number connected when its alert cannot be saved', async () => {
    // Putting an 'up' change back left a working number 'disconnected'
    // (Compass refused every customer on it) for as long as the alert
    // kept failing, which before 065 is every tick. The lost "connected
    // again" notice is the cheaper failure.
    for (const failure of [
      { profilesError: 'pooler timeout' },
      {
        insertError:
          'new row for relation "notifications" violates check constraint "notifications_type_check"',
      },
    ]) {
      h.channels = [whapi('w1', 'disconnected')];
      const { db, calls } = fakeAdmin(failure);
      const summary = await runChannelHealthCheck(db, {
        probe: async () => probeResult('AUTH'),
        now: () => NOW,
      });
      expect(summary).toMatchObject({ changed: 0, failed: 1 });
      expect(calls('whatsapp_config', 'update')).toEqual([
        [{ status: 'connected', connected_at: NOW.toISOString() }],
      ]);
    }
  });

  it('still fails the number when the undo itself cannot be written', async () => {
    for (const undo of ['moved', 'broken'] as const) {
      h.channels = [whapi('w1', 'connected')];
      const { db, calls } = fakeAdmin({ insertError: 'boom', undo });
      const summary = await runChannelHealthCheck(db, {
        probe: async () => probeResult('QR'),
      });
      expect(summary).toMatchObject({ changed: 0, failed: 1 });
      expect(calls('whatsapp_config', 'update')).toHaveLength(2);
    }
  });

  it('does not undo a transition when the account has nobody to tell', async () => {
    h.channels = [whapi('w1', 'connected')];
    const { db, calls } = fakeAdmin({ profiles: [] });
    const summary = await runChannelHealthCheck(db, {
      probe: async () => probeResult('QR'),
    });
    expect(summary).toEqual({ checked: 1, changed: 1, notified: 0, failed: 0 });
    expect(calls('whatsapp_config', 'update')).toEqual([
      [{ status: 'disconnected' }],
    ]);
  });

  it('skips a number the probe has nothing to say about', async () => {
    h.channels = [whapi('w1', 'connected')];
    const { db, ops } = fakeAdmin({});
    const summary = await runChannelHealthCheck(db, {
      probe: async () => null,
    });
    expect(summary.checked).toBe(0);
    expect(ops).toEqual([]);
  });

  it('stores the number a re-paired channel now reports, and alerts with it', async () => {
    h.channels = [whapi('w1', 'disconnected')];
    const { db, calls } = fakeAdmin({});
    const summary = await runChannelHealthCheck(db, {
      probe: async () => ({ ...probeResult('AUTH'), phone: '971501234567' }),
      now: () => NOW,
    });
    expect(summary).toEqual({ checked: 1, changed: 1, notified: 1, failed: 0 });
    expect(calls('whatsapp_config', 'update')).toEqual([
      [{ waba_id: '971501234567' }],
      [{ status: 'connected', connected_at: NOW.toISOString() }],
    ]);
    // Only over the number it replaces: a token re-save at the same
    // moment wins.
    expect(calls('whatsapp_config', 'eq').slice(0, 4)).toEqual([
      ['id', 'w1'],
      ['account_id', 'acct-1'],
      ['provider', 'whapi'],
      ['waba_id', '971500001234'],
    ]);
    const [[rows]] = calls('notifications', 'insert') as [
      [Array<Record<string, unknown>>],
    ];
    expect(rows[0].title).toBe('WhatsApp number …4567 is connected again');
  });

  it('leaves the stored number alone when the same phone is paired', async () => {
    h.channels = [whapi('w1', 'connected')];
    const { db, ops } = fakeAdmin({});
    await runChannelHealthCheck(db, {
      probe: async () => ({ ...probeResult('AUTH'), phone: '971500001234' }),
    });
    expect(ops).toEqual([]);
  });

  it('still checks health when storing the number fails', async () => {
    h.channels = [whapi('w1', 'connected')];
    const { db, calls } = fakeAdmin({ broken: ['w1'] });
    const summary = await runChannelHealthCheck(db, {
      probe: async () => ({ ...probeResult('AUTH'), phone: '971501234567' }),
    });
    expect(summary).toEqual({ checked: 1, changed: 0, notified: 0, failed: 0 });
    expect(calls('whatsapp_config', 'update')).toEqual([
      [{ waba_id: '971501234567' }],
    ]);
  });

  it('parks idle OpenWA sessions after the abandoned sweep, with the same clock', async () => {
    const zeros = { checked: 0, parked: 0, kept: 0, failed: 0 };
    cleanup.sweep.mockResolvedValueOnce({
      found: 0,
      removed: 0,
      failed: 0,
      linked: 0,
      kept: 0,
    });
    cleanup.park.mockResolvedValueOnce(zeros);
    const { db } = fakeAdmin({});
    const now = () => NOW;
    await runChannelHealthCheck(db, { probe: async () => null, now });
    expect(cleanup.park).toHaveBeenCalledWith(db, { now });
    expect(cleanup.sweep.mock.invocationCallOrder.at(-1)).toBeLessThan(
      cleanup.park.mock.invocationCallOrder.at(-1)!
    );
  });

  it('still returns its summary when parking throws', async () => {
    h.channels = [whapi('w1', 'connected')];
    cleanup.park.mockRejectedValueOnce(new Error('gateway exploded'));
    const { db } = fakeAdmin({});
    const summary = await runChannelHealthCheck(db, {
      probe: async () => probeResult('AUTH'),
    });
    expect(summary).toEqual({ checked: 1, changed: 0, notified: 0, failed: 0 });
    expect(console.error).toHaveBeenCalledWith(
      '[channel-health] openwa park failed:',
      'gateway exploded'
    );
  });
});

describe('recheckNumber', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.channels = [whapi('w1', 'connected'), whapi('w2', 'connected')];
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('checks that number alone, stores it as down and alerts at once', async () => {
    const { db, calls } = fakeAdmin({});
    const probe = vi.fn(async () => probeResult('QR'));
    await recheckNumber(db, 'w1', { probe, now: () => NOW });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(calls('whatsapp_config', 'update')).toEqual([
      [{ status: 'disconnected' }],
    ]);
    expect(calls('whatsapp_config', 'eq')).toContainEqual(['id', 'w1']);
    expect(calls('notifications', 'insert')).toHaveLength(1);
  });

  it('leaves a number that is only starting up as it was', async () => {
    const { db, calls } = fakeAdmin({});
    await recheckNumber(db, 'w1', {
      probe: async () => probeResult('LAUNCH'),
      now: () => NOW,
    });
    expect(calls('whatsapp_config', 'update')).toEqual([]);
  });

  it('never throws, and asks nothing about an unknown or Meta number', async () => {
    const probe = vi.fn(async () => probeResult('QR'));
    const { db } = fakeAdmin({ broken: ['w1'] });
    await recheckNumber(db, 'w1', { probe, now: () => NOW });
    expect(probe).toHaveBeenCalledTimes(1);
    await recheckNumber(db, 'meta-1', { probe, now: () => NOW });
    expect(probe).toHaveBeenCalledTimes(1);
  });
});

describe('answerOpenWAStatus', () => {
  const stored = (status: string, connected_at: string | null) => ({
    id: 'o1',
    phone_number_id: 'sess-1',
    access_token: 'enc',
    waba_id: '971509999999',
    status,
    connected_at,
  });
  const LINKED = '2026-09-01T00:00:00Z';
  const answered = (status: string, httpStatus = 200) =>
    statusRead.mockResolvedValueOnce(
      Response.json({ status, phone: '971509999999' }, { status: httpStatus })
    );
  const probe = vi.fn(async (): Promise<ChannelProbe> => ({
    status: 'ready',
    authorized: true,
    phone: '971509999999',
  }));

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    probe.mockClear();
    h.channels = [{ ...whapi('o1', 'disconnected'), provider: 'openwa' }];
  });
  afterEach(() => vi.restoreAllMocks());

  it('marks a number whose phone was scanned again connected at once, and says so', async () => {
    const { db, calls } = fakeAdmin({});
    answered('ready');
    const row = stored('disconnected', LINKED);
    const answer = await answerOpenWAStatus(
      db,
      'acct-1',
      row,
      { fresh: true },
      { probe, now: () => NOW }
    );
    expect(statusRead).toHaveBeenLastCalledWith(db, 'acct-1', row, {
      fresh: true,
    });
    expect(calls('whatsapp_config', 'update')).toEqual([
      [{ status: 'connected', connected_at: NOW.toISOString() }],
    ]);
    const [[rows]] = calls('notifications', 'insert') as [
      [Array<Record<string, unknown>>],
    ];
    expect(rows[0].type).toBe('channel_reconnected');
    // The dialog still reads its own answer.
    expect(await answer.json()).toEqual({
      status: 'ready',
      phone: '971509999999',
    });
  });

  it.each([
    ['still waiting for the scan', 'qr_ready', 200, 'disconnected', LINKED],
    ['stored as connected', 'ready', 200, 'connected', LINKED],
    // The status read itself stamps it, with its number.
    ['on its first link', 'ready', 200, 'disconnected', null],
    ['the gateway did not answer for', 'ready', 502, 'disconnected', LINKED],
  ])(
    'asks nothing more about a number %s',
    async (_name, status, httpStatus, before, connectedAt) => {
      const { db, calls } = fakeAdmin({});
      answered(status, httpStatus);
      await answerOpenWAStatus(
        db,
        'acct-1',
        stored(before, connectedAt),
        {},
        { probe, now: () => NOW }
      );
      expect(probe).not.toHaveBeenCalled();
      expect(calls('whatsapp_config', 'update')).toEqual([]);
    }
  );
});

describe('pairedNumberPatch', () => {
  const row = { wabaId: '971500001234', label: 'Support' };

  it('stores a different paired number and keeps a typed name', () => {
    expect(pairedNumberPatch(row, '971501234567')).toEqual({
      waba_id: '971501234567',
    });
  });

  it('moves a default label along with the number', () => {
    expect(
      pairedNumberPatch(
        { wabaId: '971500001234', label: 'WhatsApp 971500001234' },
        '971501234567'
      )
    ).toEqual({ waba_id: '971501234567', label: 'WhatsApp 971501234567' });
  });

  it('fills in a number that was never stored', () => {
    expect(
      pairedNumberPatch({ wabaId: null, label: null }, '971501234567')
    ).toEqual({ waba_id: '971501234567' });
  });

  it('changes nothing for the same digits or no paired phone', () => {
    expect(pairedNumberPatch(row, '+971 50 000 1234')).toBeNull();
    expect(pairedNumberPatch(row, null)).toBeNull();
    expect(pairedNumberPatch(row, '')).toBeNull();
  });
});

describe('everyInterval', () => {
  it('lets one call through per interval', () => {
    const due = everyInterval(300_000);
    expect(due(1_000_000)).toBe(true);
    expect(due(1_000_000 + 60_000)).toBe(false);
    expect(due(1_000_000 + 294_999)).toBe(false);
    expect(due(1_000_000 + 300_000)).toBe(true);
    expect(due(1_000_000 + 300_001)).toBe(false);
  });

  it('does not skip a once-a-minute job when the ping lands a little early', () => {
    const due = everyInterval(60_000);
    expect(due(1_000_000)).toBe(true);
    // The next ping arrives 30 ms short of a minute: still this minute's run.
    expect(due(1_000_000 + 59_970)).toBe(true);
    // A second ping in the same minute is still refused.
    expect(due(1_000_000 + 59_970 + 20_000)).toBe(false);
    // Slack is 5 s at most.
    expect(due(1_000_000 + 59_970 + 54_999)).toBe(false);
    expect(due(1_000_000 + 59_970 + 55_000)).toBe(true);
  });
});

describe('OpenWA numbers', () => {
  const owa = (status: string) => ({ ok: true as const, status });
  const wa = 'openwa' as const;

  it.each([
    ['ready', 'disconnected', 'connected', 'up'],
    ['qr_ready', 'connected', 'disconnected', 'down'],
    ['failed', 'connected', 'disconnected', 'down'],
    ['action_required', 'connected', 'disconnected', 'down'],
  ])('%s from %s moves to %s', (word, prev, next, notify) => {
    expect(nextHealth(prev, owa(word), wa)).toMatchObject({
      status: next,
      notify,
    });
  });

  it.each(['created', 'initializing', 'authenticating', 'AUTH', 'QR', 'weird'])(
    '%s changes nothing',
    (word) => {
      for (const prev of ['connected', 'disconnected']) {
        expect(nextHealth(prev, owa(word), wa)).toMatchObject({
          status: prev,
          notify: null,
          reason: 'inconclusive',
        });
      }
    }
  );

  it.each([401, 403, 404])('HTTP %i marks it disconnected', (code) => {
    expect(nextHealth('connected', refused(code), wa)).toMatchObject({
      status: 'disconnected',
      notify: 'down',
      reason: 'token_refused',
    });
  });

  it.each([402, 409, 500, 503, null])('HTTP %s changes nothing', (code) => {
    expect(nextHealth('connected', refused(code), wa)).toMatchObject({
      status: 'connected',
      notify: null,
    });
  });

  it('keeps Whapi mapping unchanged and separate', () => {
    expect(nextHealth('connected', up('ready'))).toMatchObject({
      notify: null,
    });
    expect(nextHealth('connected', up('QR'))).toMatchObject({ notify: 'down' });
    expect(nextHealth('connected', refused(402))).toMatchObject({
      reason: 'billing',
    });
  });

  it('words alerts for OpenWA without Whapi', () => {
    const ch = { label: null, wabaId: '971500001234', phoneNumberId: 's1' };
    for (const v of [
      nextHealth('connected', up('qr_ready'), wa),
      nextHealth('connected', up('failed'), wa),
      nextHealth('connected', refused(404), wa),
      nextHealth('disconnected', up('ready'), wa),
    ]) {
      const alert = channelHealthAlert({ ...ch, provider: wa }, v)!;
      expect(alert.body).not.toMatch(/whapi/i);
      if (v.notify === 'down') {
        expect(alert.body).toContain('Settings → WhatsApp by scanning the QR');
      }
    }
  });

  describe('sweep', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => vi.restoreAllMocks());

    const openwaRow = (status: string): WhatsAppChannel => ({
      ...whapi('o1', status),
      provider: 'openwa',
    });
    const readyProbe = async (): Promise<ChannelProbe> => ({
      status: 'ready',
      authorized: true,
      phone: '971509999999',
    });

    it('disconnected → connected alerts once and leaves waba_id alone', async () => {
      h.channels = [openwaRow('disconnected')];
      const { db, calls } = fakeAdmin({});
      const summary = await runChannelHealthCheck(db, {
        probe: readyProbe,
        now: () => NOW,
      });
      expect(summary).toEqual({
        checked: 1,
        changed: 1,
        notified: 1,
        failed: 0,
      });
      expect(calls('whatsapp_config', 'update')).toEqual([
        [{ status: 'connected', connected_at: NOW.toISOString() }],
      ]);
      const [[rows]] = calls('notifications', 'insert') as [
        [Array<Record<string, unknown>>],
      ];
      expect(rows).toHaveLength(1);
      expect(rows[0].type).toBe('channel_reconnected');
    });

    it('a linked number has its webhook brought up to date, no other', async () => {
      webhook.ensure.mockClear();
      const { db } = fakeAdmin({});
      const check = (channel: WhatsAppChannel, status: string) => {
        h.channels = [channel];
        return runChannelHealthCheck(db, {
          probe: async () => ({ ...(await readyProbe()), status }),
          now: () => NOW,
        });
      };
      await check(whapi('w1', 'connected'), 'AUTH');
      await check(openwaRow('disconnected'), 'qr_ready');
      expect(webhook.ensure).not.toHaveBeenCalled();

      const row = openwaRow('connected');
      await check(row, 'ready');
      expect(webhook.ensure.mock.calls).toEqual([
        [row.id, { apiKey: row.accessToken, sessionId: row.phoneNumberId }],
      ]);
    });

    it('a gateway that hangs on the webhooks holds up no number and no bell', async () => {
      const { db, calls } = fakeAdmin({});
      // More than one batch; the last one is back.
      h.channels = Array.from({ length: 7 }, (_, i) => ({
        ...openwaRow(i < 6 ? 'connected' : 'disconnected'),
        id: `o${i}`,
      }));
      let release = () => {};
      const hangs = new Promise<void>((resolve) => (release = resolve));
      webhook.ensure.mockReset().mockReturnValue(hangs);
      const sweep = runChannelHealthCheck(db, {
        probe: readyProbe,
        now: () => NOW,
      });
      try {
        await vi.waitFor(() => expect(webhook.ensure).toHaveBeenCalled());
        expect(calls('whatsapp_config', 'update')).toHaveLength(1);
        expect(calls('notifications', 'insert')).toHaveLength(1);
      } finally {
        webhook.ensure.mockReset();
        release();
        await sweep;
      }
    });

    it('a first link of a phone connected elsewhere is removed, not stamped', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      samePhone.check.mockResolvedValueOnce('already connected');
      const row = { ...openwaRow('disconnected'), connectedAt: null };
      h.channels = [row];
      const { db, calls } = fakeAdmin({});
      await runChannelHealthCheck(db, { probe: readyProbe, now: () => NOW });
      expect(samePhone.disconnect).toHaveBeenCalledWith(
        db,
        row.accountId,
        { id: row.id, phone_number_id: row.phoneNumberId },
        { force: true }
      );
      expect(calls('whatsapp_config', 'update')).toEqual([]);
    });

    it('a failed same-phone read stamps and removes nothing', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      samePhone.disconnect.mockClear();
      samePhone.check.mockRejectedValueOnce(new Error('connection reset'));
      h.channels = [{ ...openwaRow('disconnected'), connectedAt: null }];
      const { db, calls } = fakeAdmin({});
      await runChannelHealthCheck(db, { probe: readyProbe, now: () => NOW });
      expect(samePhone.disconnect).not.toHaveBeenCalled();
      expect(calls('whatsapp_config', 'update')).toEqual([]);
    });

    it('a first link (never connected) is stamped with its number but not announced', async () => {
      h.channels = [{ ...openwaRow('disconnected'), connectedAt: null }];
      const { db, calls } = fakeAdmin({});
      const summary = await runChannelHealthCheck(db, {
        probe: readyProbe,
        now: () => NOW,
      });
      expect(summary).toEqual({
        checked: 1,
        changed: 1,
        notified: 0,
        failed: 0,
      });
      // The number too: once connected_at is set the status route no
      // longer writes the first link, so this is its only chance.
      expect(calls('whatsapp_config', 'update')).toEqual([
        [
          {
            status: 'connected',
            connected_at: NOW.toISOString(),
            waba_id: '971509999999',
          },
        ],
      ]);
      // Only while still unstamped: the status route may have won.
      expect(calls('whatsapp_config', 'is')).toEqual([['connected_at', null]]);
      expect(calls('notifications', 'insert')).toEqual([]);
    });

    it('a number connected before still announces coming back', async () => {
      h.channels = [
        { ...openwaRow('disconnected'), connectedAt: '2026-09-01T00:00:00Z' },
      ];
      const { db, calls } = fakeAdmin({});
      await runChannelHealthCheck(db, { probe: readyProbe, now: () => NOW });
      expect(calls('whatsapp_config', 'is')).toEqual([]);
      const [[rows]] = calls('notifications', 'insert') as [
        [Array<Record<string, unknown>>],
      ];
      expect(rows[0].type).toBe('channel_reconnected');
    });

    it('already connected → no write, no alert', async () => {
      h.channels = [openwaRow('connected')];
      const { db, calls } = fakeAdmin({});
      const summary = await runChannelHealthCheck(db, {
        probe: readyProbe,
        now: () => NOW,
      });
      expect(summary).toEqual({
        checked: 1,
        changed: 0,
        notified: 0,
        failed: 0,
      });
      expect(calls('whatsapp_config', 'update')).toEqual([]);
      expect(calls('notifications', 'insert')).toEqual([]);
    });

    describe('an OpenWA `disconnected`', () => {
      const at = (min: number) => () => new Date(NOW.getTime() + min * 60_000);
      const says = (status: string) => async (): Promise<ChannelProbe> => {
        if (status === 'timeout') throw new Error('timed out');
        return { status, authorized: status === 'ready', phone: null };
      };
      const tick = async (
        seen: Map<string, number>,
        status: string,
        min: number
      ) => {
        const { db, calls } = fakeAdmin({});
        await runChannelHealthCheck(db, {
          probe: says(status),
          now: at(min),
          disconnectedSince: seen,
        });
        return {
          status: calls('whatsapp_config', 'update'),
          alerts: calls('notifications', 'insert').length,
        };
      };
      const quiet = { status: [], alerts: 0 };
      const down = { status: [[{ status: 'disconnected' }]], alerts: 1 };

      it('seen in a gateway restart neither alerts nor moves the status', async () => {
        h.channels = [openwaRow('connected')];
        const seen = new Map<string, number>();
        expect(await tick(seen, 'disconnected', 0)).toEqual(quiet);
        // Back up: the run ends, so the next night starts from nothing.
        expect(await tick(seen, 'ready', 5)).toEqual(quiet);
        expect(await tick(seen, 'disconnected', 10)).toEqual(quiet);
        expect(await tick(seen, 'initializing', 15)).toEqual(quiet);
        expect(await tick(seen, 'ready', 20)).toEqual(quiet);
        expect(await tick(seen, 'disconnected', 25)).toEqual(quiet);
      });

      it.each(['initializing', 'authenticating', 'timeout'])(
        'is down when it alternates with %s',
        async (between) => {
          h.channels = [openwaRow('connected')];
          const seen = new Map<string, number>();
          expect(await tick(seen, 'disconnected', 0)).toEqual(quiet);
          expect(await tick(seen, between, 5)).toEqual(quiet);
          expect(await tick(seen, 'disconnected', 10)).toEqual(down);
        }
      );

      it('a run ends with an answer that is down on its own', async () => {
        h.channels = [openwaRow('connected')];
        const seen = new Map<string, number>();
        await tick(seen, 'disconnected', 0);
        expect(await tick(seen, 'qr_ready', 1)).toEqual(down);
        expect(seen.size).toBe(0);
      });

      it('forgets a number that is no longer probed', async () => {
        h.channels = [openwaRow('connected')];
        const seen = new Map([['gone', 0]]);
        await tick(seen, 'disconnected', 0);
        expect([...seen.keys()]).toEqual(['o1']);
      });

      it('is down once consecutive probes five minutes apart agree', async () => {
        h.channels = [openwaRow('connected')];
        const seen = new Map<string, number>();
        expect(await tick(seen, 'disconnected', 0)).toEqual(quiet);
        // The other cron's tick, too soon to prove anything.
        expect(await tick(seen, 'disconnected', 1)).toEqual(quiet);
        expect(await tick(seen, 'disconnected', 5)).toEqual(down);
      });

      it('qr_ready needs no second look', async () => {
        h.channels = [openwaRow('connected')];
        expect(await tick(new Map(), 'qr_ready', 0)).toEqual(down);
      });
    });

    describe('a personal number', () => {
      const personal = (status: string): WhatsAppChannel => ({
        ...openwaRow(status),
        isPersonal: true,
        personalUserId: 'holder-1',
        connectedAt: '2026-09-01T00:00:00Z',
      });
      const run = async (
        channel: WhatsAppChannel,
        probe: () => Promise<ChannelProbe>,
        profiles = [{ user_id: 'holder-1' }]
      ) => {
        h.channels = [channel];
        const { db, calls } = fakeAdmin({ profiles });
        await runChannelHealthCheck(db, { probe, now: () => NOW });
        const rows = calls('notifications', 'insert').flatMap(
          ([r]) => r as Array<{ user_id: string; body: string; type: string }>
        );
        return { rows, calls };
      };
      const qr = async (): Promise<ChannelProbe> => ({
        status: 'qr_ready',
        authorized: false,
        phone: null,
      });

      it('down is told to its active holder, not to the admins', async () => {
        const { rows, calls } = await run(personal('connected'), qr);
        expect(calls('profiles', 'in')).toEqual([]);
        expect(calls('profiles', 'eq')).toContainEqual(['user_id', 'holder-1']);
        expect(calls('profiles', 'is')).toEqual([['deactivated_at', null]]);
        expect(rows).toHaveLength(1);
        expect(rows[0].body).toContain('Settings → Profile → My WhatsApp');
        expect(rows[0].body).not.toContain('admin');
        expect(rows[0]).toMatchObject({ meta: { personal: true } });
      });

      it('a shared number alert carries no personal marker', async () => {
        const { rows } = await run(
          { ...personal('connected'), isPersonal: false, personalUserId: null },
          qr,
          [{ user_id: 'admin-1' }]
        );
        expect(rows).toHaveLength(1);
        expect(rows[0]).not.toHaveProperty('meta');
      });

      it('the automatic messages number tells owners and admins, marked for the bell (443)', async () => {
        const { rows, calls } = await run(
          {
            ...personal('connected'),
            isPersonal: false,
            personalUserId: null,
            automationOnly: true,
          },
          qr,
          [{ user_id: 'admin-1' }]
        );
        expect(calls('profiles', 'in')).toEqual([
          ['account_role', ['owner', 'admin']],
        ]);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          type: 'channel_disconnected',
          meta: { automation: true },
        });
        expect(rows[0].body).toContain('Settings → Staff alerts');
      });

      it('up again is told to its holder too', async () => {
        const { rows, calls } = await run(personal('disconnected'), readyProbe);
        expect(rows.map((r) => [r.type, r.user_id])).toEqual([
          ['channel_reconnected', 'holder-1'],
        ]);
        expect(calls('profiles', 'in')).toEqual([]);
      });

      it('rings nobody when its holder is gone', async () => {
        expect((await run(personal('connected'), qr, [])).rows).toEqual([]);
        const orphan = { ...personal('connected'), personalUserId: null };
        expect((await run(orphan, qr)).rows).toEqual([]);
      });

      it('a refused session names their own screen', () => {
        const alert = channelHealthAlert(
          personal('connected'),
          nextHealth('connected', refused(404), 'openwa')
        );
        expect(alert?.body).toContain('Settings → Profile → My WhatsApp');
        expect(alert?.body).not.toContain('admin');
      });
    });
  });
});

describe('channelHealthAlert — the number for automatic messages (443)', () => {
  const channel = {
    label: 'Automatic messages',
    wabaId: '971500002504',
    phoneNumberId: 'sess-1',
    provider: 'openwa' as const,
    automationOnly: true,
  };

  it('says what stops while it is down, and where to scan again', () => {
    for (const [word, probe] of [
      ['logged out', up('qr_ready')],
      ['disconnected', up('failed')],
      ['disconnected', refused(404)],
    ] as const) {
      const alert = channelHealthAlert(
        channel,
        nextHealth('connected', probe, 'openwa')
      );
      expect(alert?.type).toBe('channel_disconnected');
      expect(alert?.title).toContain(`(…2504), is ${word}`);
      expect(alert?.body).toContain('no automatic message to staff');
      expect(alert?.body).toContain('Settings → Staff alerts');
      expect(alert?.body).toContain('Scan again');
      expect(alert?.body).toContain('Linked devices');
      expect(alert?.body).not.toMatch(/customer|inbox/i);
    }
  });

  it('says the messages go out again once it is up', () => {
    const alert = channelHealthAlert(
      channel,
      nextHealth('disconnected', up('ready'), 'openwa')
    );
    expect(alert).toEqual({
      type: 'channel_reconnected',
      title:
        'The number for automatic messages, Automatic messages (…2504), is connected again',
      body: 'Automatic messages to staff go out from it again.',
    });
  });
});
