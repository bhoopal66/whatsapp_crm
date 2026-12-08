import { describe, expect, it } from 'vitest';

import {
  MAX_HISTORY,
  MAX_SERVICES,
  MAX_SESSIONS,
  MAX_VOLUMES,
  parseSnapshot,
  type MonitorSnapshot,
} from './snapshot';

const AT = 1_796_720_000_000;

function sample(): MonitorSnapshot {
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
      swapTotal: 2_147_000_000,
      swapFree: 2_147_000_000,
    },
    volumes: [
      { key: 'system', total: 83_000_000_000, free: 44_000_000_000 },
      { key: 'nas', error: 'unavailable' },
    ],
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
      {
        key: 'wacrm.service',
        kind: 'unit',
        mem: 260_000_000,
        memLimit: null,
        cpuPct: null,
        tasks: 11,
        tasksLimit: null,
      },
    ],
    gateway: {
      at: AT - 30_000,
      service: 'openwa-api',
      sessions: [
        {
          id: '0b1c2d3e-0000-4000-8000-e4b7aa132cee',
          mem: 1_050_000_000,
          procs: 11,
          tasks: 214,
          cpuPct: 2.4,
        },
        { id: 'abc', mem: 700_000_000, procs: 10, tasks: 202, cpuPct: null },
      ],
      otherMem: 250_000_000,
    },
    history: [
      [AT - 600_000, 4.2, 11, 15.1],
      [AT - 300_000, 5.1, 30.5, 15.3],
    ],
  };
}

type Box = Record<string, unknown>;

/** The object or list a dotted path ends in, and its last key. */
function at(root: unknown, path: string): [Box, string] {
  const keys = path.split('.');
  let node = root as Box;
  for (const key of keys.slice(0, -1)) node = node[key] as Box;
  return [node, keys[keys.length - 1]];
}

/** The sample as the file would hold it, with one value replaced. */
function withValue(path: string, value: unknown): unknown {
  const copy: unknown = JSON.parse(JSON.stringify(sample()));
  const [node, key] = at(copy, path);
  node[key] = value;
  return copy;
}

/** The sample with one field removed. */
function without(path: string): unknown {
  const copy: unknown = JSON.parse(JSON.stringify(sample()));
  const [node, key] = at(copy, path);
  delete node[key];
  return copy;
}

describe('parseSnapshot', () => {
  it('accepts a full snapshot and gives the same values back', () => {
    expect(parseSnapshot(JSON.parse(JSON.stringify(sample())))).toEqual(
      sample()
    );
  });

  it('accepts a server with no gateway, no volumes and no history', () => {
    const bare = {
      ...sample(),
      gateway: null,
      volumes: [],
      services: [],
      history: [],
    };
    const parsed = parseSnapshot(JSON.parse(JSON.stringify(bare)));
    expect(parsed).toEqual(bare);
  });

  it('keeps only the fields it names', () => {
    const copy: unknown = JSON.parse(JSON.stringify(sample()));
    const extras: [string, string][] = [
      ['cmdline', '/usr/bin/chrome --user-data-dir=/secret'],
      ['host.hostname', 'prod-1'],
      ['services.0.image', 'registry/openwa:1'],
      ['gateway.sessions.0.phone', '971500000000'],
      ['volumes.0.source', '//192.168.0.5/share'],
    ];
    for (const [path, value] of extras) {
      const [node, key] = at(copy, path);
      node[key] = value;
    }
    const parsed = parseSnapshot(copy);
    expect(parsed).toEqual(sample());
    expect(JSON.stringify(parsed)).not.toMatch(
      /secret|prod-1|registry|9715|192\.168/
    );
  });

  it.each<[string, unknown]>([
    ['a string', 'x'],
    ['a list', []],
    ['null', null],
    ['another version', withValue('v', 2)],
    ['a missing version', without('v')],
    ['a time that is a string', withValue('at', String(AT))],
    ['a time before 2020', withValue('at', 1000)],
    ['an interval under a second', withValue('intervalMs', 5)],
    ['an interval that is not whole', withValue('intervalMs', 15_000.5)],
    [
      'more memory available than there is',
      withValue('host.memAvailable', 67_000_000_001),
    ],
    ['more swap free than there is', withValue('host.swapFree', 2_147_000_001)],
    ['a missing host', without('host')],
    ['no cores', withValue('host.cores', 0)],
    ['half a core', withValue('host.cores', 1.5)],
    ['CPU above 100', withValue('host.cpuPct', 100.1)],
    ['negative memory', withValue('host.memAvailable', -1)],
    ['a load of two values', withValue('host.load', [1, 2])],
    ['a load that is not a number', withValue('host.load.1', '2')],
    ['a number that is not finite', withValue('host.uptimeS', null)],
    ['volumes that are not a list', withValue('volumes', {})],
    ['a volume key with a slash', withValue('volumes.0.key', '/mnt/x')],
    ['a volume with more free than total', withValue('volumes.0.free', 9e12)],
    ['an unknown volume error', withValue('volumes.1.error', 'EIO at /mnt')],
    ['two volumes with one key', withValue('volumes.1.key', 'system')],
    ['a service of an unknown kind', withValue('services.0.kind', 'vm')],
    ['a service name with a space', withValue('services.0.key', 'a b')],
    [
      'a service name of 65 characters',
      withValue('services.0.key', 'a'.repeat(65)),
    ],
    ['an empty service name', withValue('services.0.key', '')],
    ['a memory limit that is a word', withValue('services.0.memLimit', 'max')],
    ['a missing memory limit', without('services.0.memLimit')],
    ['a fractional task count', withValue('services.0.tasks', 1.5)],
    ['a gateway that is a string', withValue('gateway', 'none')],
    ['a gateway service with a path', withValue('gateway.service', '../x')],
    [
      'a session id with a path',
      withValue('gateway.sessions.0.id', 'session/../../etc'),
    ],
    [
      'a session id with markup',
      withValue('gateway.sessions.0.id', '<img src=x>'),
    ],
    [
      'two sessions with one id',
      withValue(
        'gateway.sessions.1.id',
        '0b1c2d3e-0000-4000-8000-e4b7aa132cee'
      ),
    ],
    ['a session without memory', without('gateway.sessions.0.mem')],
    [
      'a history point of three values',
      withValue('history.0', [AT - 600_000, 1, 2]),
    ],
    ['history that goes backwards', withValue('history.1.0', AT - 900_000)],
    ['history with a repeated time', withValue('history.1.0', AT - 600_000)],
    ['history with memory above 100', withValue('history.0.3', 120)],
  ])('refuses %s', (_name, value) => {
    expect(parseSnapshot(value)).toBeNull();
  });

  it('refuses a list longer than its cap, and takes one that just fits', () => {
    const fill = <T>(n: number, make: (i: number) => T) =>
      Array.from({ length: n }, (_, i) => make(i));
    const volume = (i: number) => ({ key: `v${i}`, total: 10, free: 1 });
    const service = (i: number) => ({
      key: `s${i}`,
      kind: 'unit',
      mem: 1,
      memLimit: null,
      cpuPct: null,
      tasks: null,
      tasksLimit: null,
    });
    const session = (i: number) => ({
      id: `id${i}`,
      mem: 1,
      procs: 1,
      tasks: 1,
      cpuPct: null,
    });
    const point = (i: number) => [AT + i * 300_000, 1, 2, 3];

    const cases: [string, number, (i: number) => unknown][] = [
      ['volumes', MAX_VOLUMES, volume],
      ['services', MAX_SERVICES, service],
      ['gateway.sessions', MAX_SESSIONS, session],
      ['history', MAX_HISTORY, point],
    ];
    for (const [path, max, make] of cases) {
      expect(parseSnapshot(withValue(path, fill(max, make)))).not.toBeNull();
      expect(parseSnapshot(withValue(path, fill(max + 1, make)))).toBeNull();
    }
  });
});
