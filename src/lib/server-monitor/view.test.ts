import { describe, expect, it } from 'vitest';

import type { MonitorSnapshot } from './snapshot';
import {
  NUMBER_COLUMNS,
  STALE_FLOOR_MS,
  buildView,
  type NumberRow,
} from './view';

const AT = 1_796_720_000_000;
const S1 = '0b1c2d3e-0000-4000-8000-e4b7aa132cee';
const S2 = '1c2d3e4f-0000-4000-8000-83d1fa8a4a00';
const S3 = '2d3e4f50-0000-4000-8000-452fe17b432a';

function snapshot(over: Partial<MonitorSnapshot> = {}): MonitorSnapshot {
  return {
    v: 1,
    at: AT,
    intervalMs: 15_000,
    host: {
      uptimeS: 9300,
      cores: 24,
      load: [2.1, 2.2, 2.4],
      cpuPct: 5.5,
      memTotal: 67_000_000_000,
      memAvailable: 57_000_000_000,
      swapTotal: 0,
      swapFree: 0,
    },
    volumes: [{ key: 'system', total: 83_000_000_000, free: 44_000_000_000 }],
    services: [
      {
        key: 'openwa-api',
        kind: 'container',
        mem: 6_700_000_000,
        memLimit: 25_769_803_776,
        cpuPct: 17.5,
        tasks: 1520,
        tasksLimit: 4096,
      },
    ],
    gateway: {
      at: AT - 30_000,
      service: 'openwa-api',
      sessions: [
        { id: S1, mem: 1_000_000_000, procs: 11, tasks: 214, cpuPct: 2.4 },
        { id: S2, mem: 800_000_000, procs: 11, tasks: 208, cpuPct: null },
        { id: S3, mem: 700_000_000, procs: 10, tasks: 202, cpuPct: 1 },
      ],
      otherMem: 250_000_000,
    },
    history: [[AT - 300_000, 5, 30, 15]],
    ...over,
  };
}

function row(over: Partial<NumberRow> & { id: string }): NumberRow {
  return {
    label: 'Sales line',
    phone_number_id: null,
    is_personal: false,
    user_id: 'user-1',
    status: 'connected',
    ...over,
  };
}

describe('buildView', () => {
  it('shows each number of the workspace with its own browser’s figures', () => {
    const view = buildView(
      snapshot(),
      [
        row({ id: 'cfg-1', phone_number_id: S1 }),
        row({
          id: 'cfg-2',
          phone_number_id: S2,
          label: '  HR  ',
        }),
      ],
      AT + 5_000
    );
    expect(view.gateway?.numbers).toEqual([
      {
        configId: 'cfg-1',
        label: 'Sales line',
        personal: false,
        ownerUserId: null,
        status: 'connected',
        running: true,
        mem: 1_000_000_000,
        procs: 11,
        tasks: 214,
        cpuPct: 2.4,
      },
      {
        configId: 'cfg-2',
        label: 'HR',
        personal: false,
        ownerUserId: null,
        status: 'connected',
        running: true,
        mem: 800_000_000,
        procs: 11,
        tasks: 208,
        cpuPct: null,
      },
    ]);
  });

  it('only counts a browser that belongs to none of the caller’s numbers', () => {
    const view = buildView(
      snapshot(),
      [row({ id: 'cfg-1', phone_number_id: S1 })],
      AT
    );
    expect(view.gateway?.others).toEqual({ count: 2, mem: 1_500_000_000 });
    expect(view.gateway?.otherMem).toBe(250_000_000);
    expect(view.gateway?.service).toBe('openwa-api');
    expect(view.gateway?.measuredAt).toBe(AT - 30_000);
  });

  it('matches a session id exactly, so ids that differ only in letter case stay two browsers', () => {
    const LOWER = 'abcdef00-0000-4000-8000-00000000abcd';
    const UPPER = LOWER.toUpperCase();
    const view = buildView(
      snapshot({
        gateway: {
          at: AT,
          service: 'openwa-api',
          sessions: [
            { id: LOWER, mem: 100, procs: 1, tasks: 10, cpuPct: 1 },
            { id: UPPER, mem: 900, procs: 9, tasks: 90, cpuPct: 9 },
          ],
          otherMem: 0,
        },
      }),
      [row({ id: 'cfg-1', phone_number_id: UPPER })],
      AT
    );
    expect(view.gateway?.numbers[0]).toMatchObject({
      running: true,
      mem: 900,
      procs: 9,
      tasks: 90,
      cpuPct: 9,
    });
    expect(view.gateway?.others).toEqual({ count: 1, mem: 100 });
  });

  it('never lets a gateway session id out', () => {
    const view = buildView(
      snapshot(),
      [row({ id: 'cfg-1', phone_number_id: S1 })],
      AT
    );
    const wire = JSON.stringify(view);
    for (const id of [S1, S2, S3]) expect(wire).not.toContain(id);
    expect(wire).not.toContain('phone_number_id');
  });

  it('lists a number that is not running, with no figures', () => {
    const view = buildView(
      snapshot(),
      [
        row({
          id: 'cfg-9',
          phone_number_id: '9f9f9f9f-0000-4000-8000-000000000000',
          status: null,
        }),
      ],
      AT
    );
    expect(view.gateway?.numbers[0]).toMatchObject({
      configId: 'cfg-9',
      running: false,
      status: 'disconnected',
      mem: null,
      procs: null,
      tasks: null,
      cpuPct: null,
    });
    expect(view.gateway?.others.count).toBe(3);
  });

  it('names the owner of a personal number, and of no other', () => {
    const view = buildView(
      snapshot(),
      [
        row({
          id: 'p',
          phone_number_id: S1,
          is_personal: true,
          user_id: 'u-9',
        }),
        row({
          id: 's',
          phone_number_id: S2,
          is_personal: null,
          user_id: 'u-1',
        }),
      ],
      AT
    );
    expect(
      view.gateway?.numbers.map((n) => [n.personal, n.ownerUserId])
    ).toEqual([
      [true, 'u-9'],
      [false, null],
    ]);
  });

  it('cuts an over-long label and status', () => {
    const view = buildView(
      snapshot(),
      [
        row({
          id: 'c',
          phone_number_id: S1,
          label: 'x'.repeat(500),
          status: 's'.repeat(100),
        }),
      ],
      AT
    );
    expect(view.gateway?.numbers[0].label).toHaveLength(120);
    expect(view.gateway?.numbers[0].status).toHaveLength(32);
  });

  it('has no WhatsApp part when the server runs no browser and the workspace has no number', () => {
    expect(buildView(snapshot({ gateway: null }), [], AT).gateway).toBeNull();
  });

  it('still lists the workspace’s numbers when no browser runs at all', () => {
    const view = buildView(
      snapshot({ gateway: null }),
      [row({ id: 'cfg-1', phone_number_id: S1 })],
      AT
    );
    expect(view.gateway).toEqual({
      measuredAt: AT,
      service: null,
      numbers: [expect.objectContaining({ configId: 'cfg-1', running: false })],
      others: { count: 0, mem: 0 },
      otherMem: 0,
    });
  });

  it('counts every browser as another’s when the workspace has no number', () => {
    const view = buildView(snapshot(), [], AT);
    expect(view.gateway?.numbers).toEqual([]);
    expect(view.gateway?.others.count).toBe(3);
  });

  it('calls the figures old after three missed rounds, never under 90 seconds', () => {
    expect(buildView(snapshot(), [], AT + STALE_FLOOR_MS).stale).toBe(false);
    expect(buildView(snapshot(), [], AT + STALE_FLOOR_MS + 1).stale).toBe(true);
    const slow = snapshot({ intervalMs: 60_000 });
    expect(buildView(slow, [], AT + 180_000).stale).toBe(false);
    expect(buildView(slow, [], AT + 180_001).stale).toBe(true);
  });

  it('never reports a negative age when the clocks disagree', () => {
    const view = buildView(snapshot(), [], AT - 60_000);
    expect(view.ageMs).toBe(0);
    expect(view.stale).toBe(false);
  });

  it('passes the server’s own figures through', () => {
    const s = snapshot();
    const view = buildView(s, [], AT + 1000);
    expect(view).toMatchObject({
      at: AT,
      ageMs: 1000,
      intervalMs: 15_000,
      host: s.host,
      volumes: s.volumes,
      services: s.services,
      history: s.history,
    });
  });
});

describe('NUMBER_COLUMNS', () => {
  it('selects no credential column', () => {
    expect(NUMBER_COLUMNS).not.toMatch(/token|secret|key/i);
    expect(NUMBER_COLUMNS.split(',').map((c) => c.trim())).toEqual([
      'id',
      'label',
      'phone_number_id',
      'is_personal',
      'user_id',
      'status',
    ]);
  });
});
