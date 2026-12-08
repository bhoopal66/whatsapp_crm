import { describe, expect, it } from 'vitest';

import {
  formatBytes,
  formatUptime,
  gatewayHeadroom,
  level,
  memUsed,
  numberRunState,
  numbersBehindMs,
  roundHourTicks,
  serverCpuShare,
  serviceLabelKey,
  seriesSummary,
  sortNumbers,
  uptimeShort,
  usedPct,
  volumeLabelKey,
} from './format';
import type { HostSample, ServiceSample } from './snapshot';
import type { MonitorGatewayView, MonitorNumber } from './view-types';

const MB = 1024 ** 2;
const GB = 1024 ** 3;
const TB = 1024 ** 4;

function num(over: Partial<MonitorNumber>): MonitorNumber {
  return {
    configId: 'c',
    label: 'n',
    personal: false,
    ownerUserId: null,
    status: 'connected',
    running: true,
    mem: GB,
    procs: 10,
    tasks: 100,
    cpuPct: 1,
    ...over,
  };
}

function gw(numbers: MonitorNumber[]): MonitorGatewayView {
  return {
    measuredAt: 1_800_000_000_000,
    service: 'openwa-api',
    numbers,
    others: { count: 0, mem: 0 },
    otherMem: 0,
  };
}

function svc(over: Partial<ServiceSample>): ServiceSample {
  return {
    key: 'openwa-api',
    kind: 'container',
    mem: 6 * GB,
    memLimit: 24 * GB,
    cpuPct: 10,
    tasks: 1_000,
    tasksLimit: 4_096,
    ...over,
  };
}

describe('formatBytes', () => {
  it('uses binary units with one decimal under 10', () => {
    expect(formatBytes(9.64 * GB)).toEqual({ value: 9.6, unit: 'GB' });
    expect(formatBytes(1.5 * TB)).toEqual({ value: 1.5, unit: 'TB' });
    expect(formatBytes(512 * MB)).toEqual({ value: 512, unit: 'MB' });
  });

  it('drops the decimal from 10 up', () => {
    expect(formatBytes(62.9 * GB)).toEqual({ value: 63, unit: 'GB' });
    expect(formatBytes(10 * GB)).toEqual({ value: 10, unit: 'GB' });
  });

  it('treats zero and below as 0 MB', () => {
    expect(formatBytes(0)).toEqual({ value: 0, unit: 'MB' });
    expect(formatBytes(-5)).toEqual({ value: 0, unit: 'MB' });
  });

  it('moves up a unit instead of showing 1024', () => {
    expect(formatBytes(1023.9 * MB)).toEqual({ value: 1, unit: 'GB' });
    expect(formatBytes(GB)).toEqual({ value: 1, unit: 'GB' });
  });
});

describe('usedPct and memUsed', () => {
  it('is the used share of the total', () => {
    expect(usedPct(100, 25)).toBe(75);
  });

  it('is 0 for a zero total and stays within 0 to 100', () => {
    expect(usedPct(0, 0)).toBe(0);
    expect(usedPct(100, 150)).toBe(0);
    expect(usedPct(100, -10)).toBe(100);
  });

  it('memory in use is total minus available', () => {
    const host = { memTotal: 64 * GB, memAvailable: 50 * GB } as HostSample;
    expect(memUsed(host)).toBe(14 * GB);
  });
});

describe('level', () => {
  it('cpu and memory: 85 warns, 95 is critical', () => {
    for (const kind of ['cpu', 'memory'] as const) {
      expect(level(kind, 84.9)).toBe('ok');
      expect(level(kind, 85)).toBe('warning');
      expect(level(kind, 94.9)).toBe('warning');
      expect(level(kind, 95)).toBe('critical');
    }
  });

  it('volume: warns under 10 GB free or from 90 % used', () => {
    // By the used share: 89.9 % and 90 %, with plenty free.
    expect(level('volume', 1_000 * GB, 101 * GB)).toBe('ok');
    expect(level('volume', 1_000 * GB, 100 * GB)).toBe('warning');
    // By what is free: 10 GB and just under, at about 83 % used.
    expect(level('volume', 60 * GB, 10 * GB)).toBe('ok');
    expect(level('volume', 60 * GB, 9.9 * GB)).toBe('warning');
  });

  it('volume: critical under 4 GB free or from 97 % used', () => {
    expect(level('volume', 1_000 * GB, 31 * GB)).toBe('warning'); // 96.9 %
    expect(level('volume', 1_000 * GB, 30 * GB)).toBe('critical'); // 97 %
    // 4 GB and just under, at about 80 % used.
    expect(level('volume', 20 * GB, 4 * GB)).toBe('warning');
    expect(level('volume', 20 * GB, 3.9 * GB)).toBe('critical');
    expect(level('volume', 0, 0)).toBe('critical');
  });

  it('limit: 80 warns, 92 is critical, no limit is ok', () => {
    expect(level('limit', 79, 100)).toBe('ok');
    expect(level('limit', 80, 100)).toBe('warning');
    expect(level('limit', 92, 100)).toBe('critical');
    expect(level('limit', 50, 0)).toBe('ok');
  });
});

describe('gatewayHeadroom', () => {
  it('takes the tighter of memory and tasks', () => {
    // 2 running numbers: 1 GB and 100 tasks each.
    const g = gw([num({}), num({}), num({ running: false, mem: null })]);
    // memory: (24 - 6) / 1 = 18; tasks: (4096 - 1000) / 100 = 30.96
    expect(gatewayHeadroom(g, svc({}))).toBe(18);
    expect(gatewayHeadroom(g, svc({ tasks: 3_000 }))).toBe(10);
  });

  it('uses only the limits that exist', () => {
    const g = gw([num({})]);
    expect(gatewayHeadroom(g, svc({ memLimit: null }))).toBe(30);
    expect(gatewayHeadroom(g, svc({ tasksLimit: null }))).toBe(18);
    expect(gatewayHeadroom(g, svc({ tasks: null }))).toBe(18);
  });

  it('is null with neither limit, no service or no running number', () => {
    const g = gw([num({})]);
    expect(
      gatewayHeadroom(g, svc({ memLimit: null, tasksLimit: null }))
    ).toBeNull();
    expect(gatewayHeadroom(g, null)).toBeNull();
    expect(gatewayHeadroom(gw([]), svc({}))).toBeNull();
    expect(
      gatewayHeadroom(gw([num({ running: false, mem: null })]), svc({}))
    ).toBeNull();
  });

  it('is never negative', () => {
    const g = gw([num({})]);
    expect(gatewayHeadroom(g, svc({ mem: 30 * GB }))).toBe(0);
  });
});

describe('labels', () => {
  it('names the known services', () => {
    expect(serviceLabelKey('supabase-db')).toBe('serviceNames.database');
    expect(serviceLabelKey('supabase-envoy')).toBe('serviceNames.apiGateway');
    expect(serviceLabelKey('supabase-kong')).toBe('serviceNames.apiGateway');
    expect(serviceLabelKey('wacrm.service')).toBe('serviceNames.app');
    expect(serviceLabelKey('realtime-dev.supabase-realtime')).toBe(
      'serviceNames.realtime'
    );
  });

  it('returns null for an unknown service, even an inherited name', () => {
    expect(serviceLabelKey('redis')).toBeNull();
    expect(serviceLabelKey('toString')).toBeNull();
    expect(serviceLabelKey('__proto__')).toBeNull();
  });

  it('names the known volumes and nothing else', () => {
    expect(volumeLabelKey('system')).toBe('volumeNames.system');
    expect(volumeLabelKey('backup')).toBe('volumeNames.backup');
    expect(volumeLabelKey('scratch')).toBeNull();
  });
});

describe('sortNumbers', () => {
  it('puts running numbers first by memory, then the rest by label', () => {
    const sorted = sortNumbers([
      num({ label: 'Zed', running: false, mem: null }),
      num({ label: 'Small', mem: GB }),
      num({ label: 'Alpha', running: false, mem: null }),
      num({ label: 'Big', mem: 3 * GB }),
    ]);
    expect(sorted.map((n) => n.label)).toEqual([
      'Big',
      'Small',
      'Alpha',
      'Zed',
    ]);
  });

  it('does not change its input', () => {
    const input = [num({ label: 'b', mem: 1 }), num({ label: 'a', mem: 2 })];
    sortNumbers(input);
    expect(input.map((n) => n.label)).toEqual(['b', 'a']);
  });
});

describe('numberRunState', () => {
  it('is running whenever a browser runs', () => {
    expect(numberRunState(num({ running: true }))).toBe('running');
    expect(numberRunState(num({ running: true, status: 'disconnected' }))).toBe(
      'running'
    );
  });

  it('flags a linked number with no browser', () => {
    expect(numberRunState(num({ running: false, status: 'connected' }))).toBe(
      'linkedNotRunning'
    );
  });

  it('is plainly not running for any other status', () => {
    for (const status of ['disconnected', 'qr', 'error']) {
      expect(numberRunState(num({ running: false, status }))).toBe(
        'notRunning'
      );
    }
  });
});

describe('formatUptime', () => {
  it('splits seconds into days, hours and minutes', () => {
    expect(formatUptime(2 * 86_400 + 4 * 3_600 + 5 * 60 + 59)).toEqual({
      days: 2,
      hours: 4,
      minutes: 5,
    });
  });

  it('is zero for zero or negative seconds', () => {
    expect(formatUptime(0)).toEqual({ days: 0, hours: 0, minutes: 0 });
    expect(formatUptime(-1)).toEqual({ days: 0, hours: 0, minutes: 0 });
  });
});

describe('serverCpuShare', () => {
  it('divides a percent of one core by the cores', () => {
    // 42 % of one core on 24 cores is 1.75 % of the server.
    expect(serverCpuShare(42, 24)).toEqual({ value: 1.8, digits: 1 });
    expect(serverCpuShare(100, 4)).toEqual({ value: 25, digits: 0 });
  });

  it('keeps one decimal under 10 and whole numbers from 10 up', () => {
    expect(serverCpuShare(9.94, 1)).toEqual({ value: 9.9, digits: 1 });
    expect(serverCpuShare(9.96, 1)).toEqual({ value: 10, digits: 0 });
    expect(serverCpuShare(10.4, 1)).toEqual({ value: 10, digits: 0 });
    expect(serverCpuShare(2_400, 24)).toEqual({ value: 100, digits: 0 });
  });

  it('is tiny for a non-zero share that rounds to nothing, 0 for zero', () => {
    expect(serverCpuShare(1, 24)).toBe('tiny'); // 0.04 %
    expect(serverCpuShare(2.4, 24)).toEqual({ value: 0.1, digits: 1 });
    expect(serverCpuShare(0, 24)).toEqual({ value: 0, digits: 0 });
  });

  it('is null without cores', () => {
    expect(serverCpuShare(10, 0)).toBeNull();
  });
});

describe('uptimeShort', () => {
  it('shows days and hours from one day up', () => {
    expect(uptimeShort(2 * 86_400 + 4 * 3_600 + 5 * 60)).toEqual({
      key: 'uptimeDays',
      values: { days: 2, hours: 4 },
    });
    expect(uptimeShort(86_400)).toEqual({
      key: 'uptimeDays',
      values: { days: 1, hours: 0 },
    });
  });

  it('shows hours and minutes from one hour up', () => {
    expect(uptimeShort(3 * 3_600 + 36 * 60 + 59)).toEqual({
      key: 'uptimeHours',
      values: { hours: 3, minutes: 36 },
    });
  });

  it('shows minutes alone under an hour', () => {
    expect(uptimeShort(12 * 60 + 5)).toEqual({
      key: 'uptimeMinutes',
      values: { minutes: 12 },
    });
    expect(uptimeShort(0)).toEqual({
      key: 'uptimeMinutes',
      values: { minutes: 0 },
    });
  });
});

describe('roundHourTicks', () => {
  const HOUR = 3_600_000;
  // Local time, so the test holds in any time zone.
  const from = new Date(2026, 11, 7, 14, 17).getTime();
  const to = from + 24 * HOUR;

  it('marks every sixth round hour of the local clock in the range', () => {
    const ticks = roundHourTicks(from, to);
    expect(ticks).toHaveLength(4);
    for (const at of ticks) {
      const d = new Date(at);
      expect(d.getMinutes()).toBe(0);
      expect(d.getSeconds()).toBe(0);
      expect(d.getHours() % 6).toBe(0);
      expect(at).toBeGreaterThanOrEqual(from);
      expect(at).toBeLessThanOrEqual(to);
    }
    expect(new Date(ticks[0]).getHours()).toBe(18);
  });

  it('takes a wider step', () => {
    const ticks = roundHourTicks(from, to, 12);
    expect(ticks.map((at) => new Date(at).getHours())).toEqual([0, 12]);
  });

  it('includes a round hour at either end and nothing for a bad range', () => {
    const start = new Date(2026, 11, 7, 6, 0).getTime();
    expect(roundHourTicks(start, start + 6 * HOUR)).toEqual([
      start,
      start + 6 * HOUR,
    ]);
    expect(roundHourTicks(to, from)).toEqual([]);
  });
});

describe('seriesSummary', () => {
  it('gives the average and the highest value', () => {
    expect(seriesSummary([10, 20, 60])).toEqual({ avg: 30, max: 60 });
  });

  it('is null for an empty series', () => {
    expect(seriesSummary([])).toBeNull();
  });
});

describe('numbersBehindMs', () => {
  const AT = 1_800_000_000_000;
  const v = (behind: number, intervalMs = 60_000) => ({
    at: AT,
    intervalMs,
    gateway: { measuredAt: AT - behind },
  });

  it('is null without a gateway', () => {
    expect(
      numbersBehindMs({ at: AT, intervalMs: 60_000, gateway: null })
    ).toBeNull();
  });

  it('is null when measured at the same time, or 60 s behind', () => {
    expect(numbersBehindMs(v(0))).toBeNull();
    expect(numbersBehindMs(v(60_000))).toBeNull();
  });

  it('is null at exactly three rounds, the difference just over it', () => {
    expect(numbersBehindMs(v(180_000))).toBeNull();
    expect(numbersBehindMs(v(180_001))).toBe(180_001);
  });

  it('scales the limit with a 5-minute interval (15 min)', () => {
    expect(numbersBehindMs(v(900_000, 300_000))).toBeNull();
    expect(numbersBehindMs(v(900_001, 300_000))).toBe(900_001);
  });

  it('is null for a negative or non-finite difference', () => {
    expect(numbersBehindMs(v(-5_000_000))).toBeNull();
    expect(
      numbersBehindMs({
        at: AT,
        intervalMs: 60_000,
        gateway: { measuredAt: NaN },
      })
    ).toBeNull();
  });
});
