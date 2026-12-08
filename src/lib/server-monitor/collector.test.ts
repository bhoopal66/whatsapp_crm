import { describe, expect, it } from 'vitest';

import {
  createCollector,
  gatewayEvery,
  loadConfig,
  removeLeftoverTemps,
  stuckBudgets,
  stuckCap,
  tempPath,
  watchdogExpired,
  type MonitorConfig,
  type MonitorIo,
  type StatfsResult,
} from './collector';
import {
  HISTORY_STEP_MS,
  parseSnapshot,
  type MonitorSnapshot,
} from './snapshot';

// A bucket start plus one second, so a few 15 s ticks stay in one bucket.
const BASE = Math.floor(1_796_720_000_000 / HISTORY_STEP_MS) * HISTORY_STEP_MS;
const START = BASE + 1_000;
const FILE = '/run/wacrm-monitor/snapshot.json';
const GW = '/app/data/sessions';
const SLICE = '/sys/fs/cgroup/system.slice';
const HEX_A = 'a'.repeat(64);
const HEX_B = 'b'.repeat(64);
const S1 = '3f2b9c1e-7d4a-4f8e-9b2c-5a6d7e8f9a01';
const S2 = '3f2b9c1e-7d4a-4f8e-9b2c-5a6d7e8f9a02';
const MB = 1024 * 1024;

const CONFIG: MonitorConfig = {
  file: FILE,
  intervalMs: 15_000,
  volumes: [
    { key: 'system', path: '/' },
    { key: 'nas', path: '/mnt/nas-share' },
  ],
  units: ['wacrm.service'],
  gatewayDir: GW,
};

type Entry = string | (() => string);

function errno(code: string): Error {
  return Object.assign(new Error(code), { code });
}

/** `/proc/stat` with `busy` and `idle` ticks on the all-cores line. */
function procStat(busy: number, idle: number): string {
  return [
    `cpu  ${busy} 0 0 ${idle} 0 0 0 0 0 0`,
    'cpu0 1 0 0 1 0 0 0 0 0 0',
    'cpu1 1 0 0 1 0 0 0 0 0 0',
    'intr 1 2 3',
    '',
  ].join('\n');
}

/** Successive values for a file read several times. */
function sequence(values: string[]): () => string {
  let i = 0;
  return () => values[Math.min(i++, values.length - 1)];
}

function cgroupDir(
  tree: Map<string, Entry>,
  dir: string,
  f: {
    current: number;
    inactive: number;
    max: string;
    pids: number;
    pidsMax: string;
    usage: number;
  }
) {
  tree.set(`${dir}/memory.current`, `${f.current}\n`);
  tree.set(
    `${dir}/memory.stat`,
    `anon 1\nfile 2\ninactive_file ${f.inactive}\nslab 3\n`
  );
  tree.set(`${dir}/memory.max`, `${f.max}\n`);
  tree.set(`${dir}/pids.current`, `${f.pids}\n`);
  tree.set(`${dir}/pids.max`, `${f.pidsMax}\n`);
  tree.set(
    `${dir}/cpu.stat`,
    `usage_usec ${f.usage}\nuser_usec 1\nsystem_usec 2\n`
  );
}

/** A process with every file the gateway pass reads. */
function proc(
  tree: Map<string, Entry>,
  pid: number,
  p: {
    cmdline: string;
    cgroup: string;
    pssKb?: number;
    threads?: number;
    ticks?: number;
  }
) {
  tree.set(`/proc/${pid}/cmdline`, p.cmdline);
  tree.set(`/proc/${pid}/cgroup`, `0::${p.cgroup}\n`);
  if (p.pssKb !== undefined) {
    tree.set(
      `/proc/${pid}/smaps_rollup`,
      `5500-7ffd ---p 0 0:0 0 [rollup]\nRss: ${p.pssKb + 10} kB\nPss: ${p.pssKb} kB\nPss_Anon: 1 kB\n`
    );
  }
  if (p.threads !== undefined) {
    tree.set(
      `/proc/${pid}/status`,
      `Name:\tchrome\nState:\tS\nThreads:\t${p.threads}\n`
    );
  }
  if (p.ticks !== undefined) setTicks(tree, pid, p.ticks);
}

function setPss(tree: Map<string, Entry>, pid: number, kb: number) {
  tree.set(
    `/proc/${pid}/smaps_rollup`,
    `5500-7ffd ---p 0 0:0 0 [rollup]\nRss: ${kb + 10} kB\nPss: ${kb} kB\n`
  );
}

/** Ticks on to the next gateway pass: every 4th tick at 15 s. */
async function nextPass(
  c: { tick: () => Promise<boolean> },
  advance: (ms: number) => void
) {
  for (let i = 0; i < 4; i++) {
    advance(15_000);
    expect(await c.tick()).toBe(true);
  }
}

function setTicks(tree: Map<string, Entry>, pid: number, ticks: number) {
  tree.set(
    `/proc/${pid}/stat`,
    `${pid} (Web Content) R) S 1 1 1 0 -1 4194560 100 0 0 0 ${ticks} 0 0 0 20 0 21 0`
  );
}

const SCOPE_A = `/system.slice/docker-${HEX_A}.scope`;

function hostTree(): Map<string, Entry> {
  const tree = new Map<string, Entry>();
  tree.set('/proc/stat', procStat(1000, 9000));
  tree.set(
    '/proc/meminfo',
    'MemTotal: 1000 kB\nMemFree: 100 kB\nMemAvailable: 750 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n'
  );
  tree.set('/proc/loadavg', '0.50 0.40 0.30 2/400 9999\n');
  tree.set('/proc/uptime', '9300.17 100000.00\n');
  // system.slice holds more than containers and the listed units.
  tree.set(`${SLICE}/init.scope/memory.current`, '1\n');
  return tree;
}

/** The host, two containers, the app's unit and a gateway with two numbers. */
function fullTree(): Map<string, Entry> {
  const tree = hostTree();
  cgroupDir(tree, `${SLICE}/docker-${HEX_A}.scope`, {
    current: 900 * MB,
    inactive: 100 * MB,
    max: 'max',
    pids: 120,
    pidsMax: 'max',
    usage: 5_000_000,
  });
  tree.set(
    `/var/lib/docker/containers/${HEX_A}/config.v2.json`,
    '{"ID":"x","Name":"/openwa-api","Config":{"Env":["SECRET=1"]}}'
  );
  cgroupDir(tree, `${SLICE}/docker-${HEX_B}.scope`, {
    current: 10 * MB,
    inactive: 20 * MB,
    max: '536870912',
    pids: 3,
    pidsMax: '100',
    usage: 1_000,
  });
  cgroupDir(tree, `${SLICE}/wacrm.service`, {
    current: 300 * MB,
    inactive: 50 * MB,
    max: '2147483648',
    pids: 40,
    pidsMax: '4915',
    usage: 2_000_000,
  });
  tree.set(`${SLICE}/user.slice-not-a-scope/memory.current`, '1\n');

  // Session 1: a space-joined Chrome command line and a NUL-separated one.
  proc(tree, 100, {
    cmdline: `/usr/lib/chromium/chromium --headless --token=s3cret --user-data-dir=${GW}/session-${S1} --remote-debugging-port=0`,
    cgroup: SCOPE_A,
    pssKb: 700_000,
    threads: 40,
    ticks: 1000,
  });
  proc(tree, 101, {
    cmdline: [
      '/usr/lib/chromium/chromium',
      '--type=renderer',
      `--user-data-dir=${GW}/session-${S1}/`,
      '',
    ].join('\0'),
    cgroup: SCOPE_A,
    pssKb: 300_000,
    threads: 20,
    ticks: 500,
  });
  // Session 2: one live process, and one that vanished mid-scan (its
  // command line was read, nothing after).
  proc(tree, 200, {
    cmdline: `chromium\0--user-data-dir=${GW}/session-${S2}\0`,
    cgroup: SCOPE_A,
    pssKb: 400_000,
    threads: 30,
    ticks: 200,
  });
  tree.set(
    '/proc/300/cmdline',
    `chromium\0--user-data-dir=${GW}/session-${S2}\0`
  );
  // The gateway's own Node process: same container, no session.
  proc(tree, 400, {
    cmdline: 'node\0/app/dist/main.js\0',
    cgroup: SCOPE_A,
    pssKb: 150_000,
  });
  // Elsewhere: a shell, and a browser profile outside the gateway folder.
  proc(tree, 500, {
    cmdline: 'bash\0',
    cgroup: '/user.slice/user-1000.slice',
    pssKb: 5_000,
  });
  proc(tree, 600, {
    cmdline: `chrome --user-data-dir=/home/someone/sessions/session-${S1}`,
    cgroup: '/user.slice/user-1000.slice',
    pssKb: 80_000,
    threads: 10,
    ticks: 9,
  });
  return tree;
}

function fakeIo(tree: Map<string, Entry>) {
  const state = {
    now: START,
    mono: 100_000,
    logs: [] as string[],
    writes: [] as string[],
    statfsCalls: [] as string[],
    statfs: new Map<string, () => Promise<StatfsResult>>(),
    failWrite: false,
    removed: [] as string[],
    reads: [] as string[],
    /** Reads of these paths hang until `release()`. */
    hang: new Set<string>(),
    released: [] as (() => void)[],
  };
  const release = () => {
    state.hang.clear();
    for (const r of state.released.splice(0)) r();
  };
  const io: MonitorIo = {
    readText: async (path, maxBytes) => {
      state.reads.push(path);
      if (state.hang.has(path)) {
        await new Promise<void>((r) => state.released.push(r));
      }
      const entry = tree.get(path);
      if (entry === undefined) throw errno('ENOENT');
      const text = typeof entry === 'function' ? entry() : entry;
      if (text.length > maxBytes) throw errno('EFBIG');
      return text;
    },
    listDir: async (path) => {
      const prefix = `${path.replace(/\/$/, '')}/`;
      const names = new Set<string>();
      for (const key of tree.keys()) {
        if (key.startsWith(prefix)) {
          names.add(key.slice(prefix.length).split('/')[0]);
        }
      }
      if (names.size === 0) throw errno('ENOENT');
      return [...names];
    },
    statfs: (path) => {
      state.statfsCalls.push(path);
      const impl = state.statfs.get(path);
      return impl
        ? impl()
        : Promise.resolve({ blocks: 1000, bsize: 4096, bavail: 250 });
    },
    writeAtomic: async (file, data) => {
      if (state.failWrite) throw errno('EACCES');
      state.writes.push(data);
      tree.set(file, data);
    },
    remove: async (path) => {
      if (!tree.delete(path)) throw errno('ENOENT');
      state.removed.push(path);
    },
    now: () => state.now,
    mono: () => state.mono,
    // Fires on the next macrotask, after every pending fake read, and
    // moves both clocks as if the time had passed.
    timer: (ms, fn) => {
      const t = setTimeout(() => {
        state.now += ms;
        state.mono += ms;
        fn();
      }, 0);
      return () => clearTimeout(t);
    },
    log: (line) => state.logs.push(line),
  };
  const advance = (ms: number) => {
    state.now += ms;
    state.mono += ms;
  };
  const last = (): MonitorSnapshot => {
    const data = state.writes[state.writes.length - 1];
    const parsed = parseSnapshot(JSON.parse(data));
    if (parsed === null) throw new Error('written snapshot does not parse');
    return parsed;
  };
  return { io, state, advance, last, release };
}

/** Lets every settled fake read run its callbacks. */
const flush = () => new Promise<void>((r) => setTimeout(r, 0));

describe('loadConfig', () => {
  it('has defaults for everything', () => {
    expect(loadConfig({})).toEqual({
      file: '/run/wacrm-monitor/snapshot.json',
      intervalMs: 15_000,
      volumes: [{ key: 'system', path: '/' }],
      units: ['wacrm.service'],
      gatewayDir: '/app/data/sessions',
    });
  });

  it('reads every setting', () => {
    expect(
      loadConfig({
        SERVER_MONITOR_FILE: '/tmp/x/snap.json',
        SERVER_MONITOR_INTERVAL_MS: '30000',
        SERVER_MONITOR_VOLUMES: 'system:/, nas:/mnt/nas-share',
        SERVER_MONITOR_UNITS: '',
        SERVER_MONITOR_GATEWAY_DIR: '/data/sessions/',
      })
    ).toEqual({
      file: '/tmp/x/snap.json',
      intervalMs: 30_000,
      volumes: [
        { key: 'system', path: '/' },
        { key: 'nas', path: '/mnt/nas-share' },
      ],
      units: [],
      gatewayDir: '/data/sessions',
    });
  });

  it.each([
    [{ SERVER_MONITOR_FILE: 'snap.json' }, 'SERVER_MONITOR_FILE'],
    [{ SERVER_MONITOR_FILE: '/run/a\0b' }, 'SERVER_MONITOR_FILE'],
    [{ SERVER_MONITOR_INTERVAL_MS: '4999' }, 'SERVER_MONITOR_INTERVAL_MS'],
    [{ SERVER_MONITOR_INTERVAL_MS: '300001' }, 'SERVER_MONITOR_INTERVAL_MS'],
    [{ SERVER_MONITOR_INTERVAL_MS: '15000.5' }, 'SERVER_MONITOR_INTERVAL_MS'],
    [{ SERVER_MONITOR_VOLUMES: 'system' }, 'SERVER_MONITOR_VOLUMES'],
    [{ SERVER_MONITOR_VOLUMES: 'system:relative' }, 'SERVER_MONITOR_VOLUMES'],
    [{ SERVER_MONITOR_VOLUMES: 'bad key:/' }, 'SERVER_MONITOR_VOLUMES'],
    [{ SERVER_MONITOR_VOLUMES: 'a:/,a:/mnt' }, 'SERVER_MONITOR_VOLUMES'],
    [
      {
        SERVER_MONITOR_VOLUMES: Array.from(
          { length: 17 },
          (_, i) => `v${i}:/`
        ).join(','),
      },
      'SERVER_MONITOR_VOLUMES',
    ],
    [{ SERVER_MONITOR_UNITS: 'wacrm.service,../etc' }, 'SERVER_MONITOR_UNITS'],
    [{ SERVER_MONITOR_GATEWAY_DIR: 'sessions' }, 'SERVER_MONITOR_GATEWAY_DIR'],
  ])('refuses %j', (env, name) => {
    const out = loadConfig(env);
    expect(out).toHaveProperty('error');
    expect('error' in out && out.error).toContain(name);
  });
});

describe('collector: host', () => {
  it('measures the first CPU figure over 1 s, then tick to tick', async () => {
    const tree = hostTree();
    // 1000 more ticks of which 750 idle, then 1000 more of which 400 idle.
    tree.set(
      '/proc/stat',
      sequence([
        procStat(1000, 9000),
        procStat(1250, 9750),
        procStat(1850, 10150),
      ])
    );
    const { io, state, advance, last } = fakeIo(tree);
    const c = createCollector({ ...CONFIG, volumes: [], units: [] }, io);
    expect(await c.tick()).toBe(true);
    // The first tick waited 1 s between its two reads.
    expect(state.mono).toBe(101_000);
    const first = last();
    expect(first.host).toEqual({
      uptimeS: 9300.17,
      cores: 2,
      load: [0.5, 0.4, 0.3],
      cpuPct: 25,
      memTotal: 1000 * 1024,
      memAvailable: 750 * 1024,
      swapTotal: 0,
      swapFree: 0,
    });
    expect(first.gateway).toBeNull();
    advance(15_000);
    expect(await c.tick()).toBe(true);
    expect(last().host.cpuPct).toBe(60);
  });

  it('writes nothing when /proc/stat cannot be read, and logs the code', async () => {
    const tree = hostTree();
    tree.delete('/proc/stat');
    const { io, state } = fakeIo(tree);
    const c = createCollector({ ...CONFIG, volumes: [], units: [] }, io);
    expect(await c.tick()).toBe(false);
    expect(state.writes).toEqual([]);
    expect(state.logs).toEqual(['[server-monitor] host sample failed: ENOENT']);
  });
});

describe('collector: services', () => {
  it('reads containers and units; cpuPct is null first, then a rate', async () => {
    const tree = fullTree();
    const { io, advance, last } = fakeIo(tree);
    const c = createCollector({ ...CONFIG, volumes: [] }, io);
    await c.tick();
    expect(last().services).toEqual([
      {
        key: 'openwa-api',
        kind: 'container',
        mem: 800 * MB,
        memLimit: null,
        cpuPct: null,
        tasks: 120,
        tasksLimit: null,
      },
      {
        key: 'wacrm.service',
        kind: 'unit',
        mem: 250 * MB,
        memLimit: 2147483648,
        cpuPct: null,
        tasks: 40,
        tasksLimit: 4915,
      },
      {
        // No config.v2.json: named by its id. Cache bigger than in use: 0.
        key: `container-${'b'.repeat(12)}`,
        kind: 'container',
        mem: 0,
        memLimit: 536870912,
        cpuPct: null,
        tasks: 3,
        tasksLimit: 100,
      },
    ]);

    advance(15_000);
    // 1.5 s of CPU in 15 s is 10% of one core; 30 s in 15 s is 200%.
    tree.set(`${SLICE}/wacrm.service/cpu.stat`, 'usage_usec 3500000\n');
    tree.set(
      `${SLICE}/docker-${HEX_A}.scope/cpu.stat`,
      'usage_usec 35000000\n'
    );
    await c.tick();
    const byKey = new Map(last().services.map((s) => [s.key, s.cpuPct]));
    expect(byKey.get('wacrm.service')).toBe(10);
    expect(byKey.get('openwa-api')).toBe(200);
    expect(byKey.get(`container-${'b'.repeat(12)}`)).toBe(0);
  });

  it('leaves out a service whose memory.current cannot be read', async () => {
    const tree = fullTree();
    tree.delete(`${SLICE}/wacrm.service/memory.current`);
    const { io, last } = fakeIo(tree);
    await createCollector({ ...CONFIG, volumes: [] }, io).tick();
    expect(last().services.map((s) => s.key)).not.toContain('wacrm.service');
    expect(last().services).toHaveLength(2);
  });

  it('picks up a renamed container within ten minutes', async () => {
    const tree = fullTree();
    const { io, advance, last } = fakeIo(tree);
    const c = createCollector({ ...CONFIG, volumes: [] }, io);
    await c.tick();
    tree.set(
      `/var/lib/docker/containers/${HEX_A}/config.v2.json`,
      '{"ID":"x","Name":"/openwa-renamed"}'
    );
    const keys = () => last().services.map((s) => s.key);
    advance(15_000);
    await c.tick();
    expect(keys()).toContain('openwa-api');
    advance(10 * 60_000);
    await c.tick();
    expect(keys()).toContain('openwa-renamed');
    expect(keys()).not.toContain('openwa-api');
  });
});

describe('collector: volumes', () => {
  it('reports total and free from statfs', async () => {
    const { io, last } = fakeIo(hostTree());
    await createCollector({ ...CONFIG, units: [] }, io).tick();
    expect(last().volumes).toEqual([
      { key: 'system', total: 4_096_000, free: 1_024_000 },
      { key: 'nas', total: 4_096_000, free: 1_024_000 },
    ]);
  });

  it('a statfs that never settles is unavailable and not called again while pending', async () => {
    const { io, state, advance, last } = fakeIo(hostTree());
    state.statfs.set('/mnt/nas-share', () => new Promise(() => {}));
    const c = createCollector(
      { ...CONFIG, units: [] },
      io,
      stuckCap({ UV_THREADPOOL_SIZE: '24' })
    );
    const monoBefore = state.mono;
    expect(await c.tick()).toBe(true);
    // 1 s first-CPU gap + the 3 s volume deadline, no more.
    expect(state.mono - monoBefore).toBe(4_000);
    expect(last().volumes).toEqual([
      { key: 'system', total: 4_096_000, free: 1_024_000 },
      { key: 'nas', error: 'unavailable' },
    ]);
    advance(15_000);
    expect(await c.tick()).toBe(true);
    expect(last().volumes[1]).toEqual({ key: 'nas', error: 'unavailable' });
    expect(state.statfsCalls.filter((p) => p === '/mnt/nas-share')).toEqual([
      '/mnt/nas-share',
    ]);
    expect(state.statfsCalls.filter((p) => p === '/')).toHaveLength(2);
  });

  it('hung volumes never take more threads than the volume budget; the gateway pass still runs', async () => {
    const tree = fullTree();
    const { io, state, advance, last } = fakeIo(tree);
    const hung = ['/mnt/a', '/mnt/b', '/mnt/c', '/mnt/d'];
    for (const p of hung) state.statfs.set(p, () => new Promise(() => {}));
    const cap = stuckCap({});
    expect(stuckBudgets(cap)).toEqual({ volumes: 1, pids: 1 });
    const c = createCollector(
      {
        ...CONFIG,
        units: [],
        volumes: [
          { key: 'system', path: '/' },
          ...hung.map((path, i) => ({ key: `nas${i}`, path })),
        ],
      },
      io,
      cap
    );
    expect(await c.tick()).toBe(true);
    const firstAt = last().gateway?.at ?? 0;
    expect(firstAt).toBeGreaterThan(0);
    setPss(tree, 200, 450_000);
    setTicks(tree, 200, 800);
    await nextPass(c, advance);
    expect(last().volumes.slice(1)).toEqual(
      hung.map((_, n) => ({ key: `nas${n}`, error: 'unavailable' }))
    );
    // The healthy volume, then one hung call fills the budget, and no
    // more: a volume beyond it is unavailable, the healthy one included.
    expect(state.statfsCalls).toEqual(['/', '/mnt/a']);
    expect(last().volumes[0]).toEqual({ key: 'system', error: 'unavailable' });
    // The process budget is untouched: the gateway pass ran again, with
    // fresh figures.
    const gw = last().gateway;
    expect(gw?.at).toBeGreaterThan(firstAt);
    expect(gw?.sessions.find((s) => s.id === S2)).toEqual({
      id: S2,
      mem: 450_000 * 1024,
      procs: 1,
      tasks: 30,
      cpuPct: 10,
    });
    expect(state.logs).toContain(
      '[server-monitor] volume reads held back: too many stuck calls'
    );
    expect(state.logs).not.toContain(
      '[server-monitor] process reads held back: too many stuck calls'
    );
  });

  it.each([
    [12, { volumes: 6, pids: 6 }],
    [2, { volumes: 1, pids: 1 }],
    [3, { volumes: 1, pids: 2 }],
    [7, { volumes: 3, pids: 4 }],
  ])('stuckBudgets(%i) is %j', (total, budgets) => {
    expect(stuckBudgets(total)).toEqual(budgets);
  });

  it('processes stuck past the process budget never blank a healthy volume', async () => {
    const tree = fullTree();
    const { io, state, advance, last } = fakeIo(tree);
    const cap = stuckCap({ UV_THREADPOOL_SIZE: '24' });
    expect(stuckBudgets(cap)).toEqual({ volumes: 6, pids: 6 });
    const c = createCollector({ ...CONFIG, units: [] }, io, cap);
    expect(await c.tick()).toBe(true);
    const first = last().gateway;
    expect(first).not.toBeNull();
    for (let i = 0; i < 3; i++) {
      advance(15_000);
      await c.tick();
    }
    // Tick 5's pass: every process's cmdline read hangs, seven of them
    // against a budget of six.
    for (const pid of [100, 101, 200, 300, 400, 500, 600]) {
      state.hang.add(`/proc/${pid}/cmdline`);
    }
    let before = 0;
    for (let i = 0; i < 5; i++) {
      advance(15_000);
      before = state.reads.length;
      expect(await c.tick()).toBe(true);
      expect(last().volumes).toEqual([
        { key: 'system', total: 4_096_000, free: 1_024_000 },
        { key: 'nas', total: 4_096_000, free: 1_024_000 },
      ]);
      // The gateway pass is held: the previous sample stands.
      expect(last().gateway).toEqual(first);
    }
    // Tick 9's pass started no process read at all.
    expect(
      state.reads.slice(before).filter((p) => /^\/proc\/\d+\//.test(p))
    ).toEqual([]);
    expect(state.logs).toContain(
      '[server-monitor] process reads held back: too many stuck calls'
    );
    expect(state.logs).not.toContain(
      '[server-monitor] volume reads held back: too many stuck calls'
    );
  });

  it('volumes and the gateway pass both resume once their stuck calls settle', async () => {
    const tree = fullTree();
    const { io, state, advance, last, release } = fakeIo(tree);
    const c = createCollector({ ...CONFIG, units: [] }, io, stuckCap({}));
    expect(await c.tick()).toBe(true);
    const firstAt = last().gateway?.at ?? 0;
    for (let i = 0; i < 3; i++) {
      advance(15_000);
      await c.tick();
    }
    // Tick 5: the share's statfs and a browser's read both hang, filling
    // both budgets of one.
    const settle: (() => void)[] = [];
    state.statfs.set(
      '/mnt/nas-share',
      () =>
        new Promise((r) =>
          settle.push(() => r({ blocks: 1000, bsize: 4096, bavail: 250 }))
        )
    );
    state.hang.add('/proc/101/smaps_rollup');
    for (let i = 0; i < 5; i++) {
      advance(15_000);
      expect(await c.tick()).toBe(true);
    }
    expect(last().volumes).toEqual([
      { key: 'system', error: 'unavailable' },
      { key: 'nas', error: 'unavailable' },
    ]);
    expect(last().gateway?.at).toBe(firstAt);

    state.statfs.delete('/mnt/nas-share');
    for (const s of settle.splice(0)) s();
    release();
    await flush();
    setPss(tree, 200, 450_000);
    await nextPass(c, advance);
    expect(last().volumes).toEqual([
      { key: 'system', total: 4_096_000, free: 1_024_000 },
      { key: 'nas', total: 4_096_000, free: 1_024_000 },
    ]);
    const gw = last().gateway;
    expect(gw?.at).toBeGreaterThan(firstAt);
    expect(gw?.sessions.map((s) => [s.id, s.mem, s.procs])).toEqual([
      [S1, 1_000_000 * 1024, 2],
      [S2, 450_000 * 1024, 1],
    ]);
  });

  it('a healthy volume before two hung ones keeps its figures', async () => {
    const { io, state, advance, last } = fakeIo(hostTree());
    state.statfs.set('/mnt/a', () => new Promise(() => {}));
    state.statfs.set('/mnt/b', () => new Promise(() => {}));
    const c = createCollector(
      {
        ...CONFIG,
        units: [],
        volumes: [
          { key: 'system', path: '/' },
          { key: 'a', path: '/mnt/a' },
          { key: 'b', path: '/mnt/b' },
        ],
      },
      io,
      stuckCap({ UV_THREADPOOL_SIZE: '24' })
    );
    for (let i = 0; i < 3; i++) {
      expect(await c.tick()).toBe(true);
      expect(last().volumes).toEqual([
        { key: 'system', total: 4_096_000, free: 1_024_000 },
        { key: 'a', error: 'unavailable' },
        { key: 'b', error: 'unavailable' },
      ]);
      advance(15_000);
    }
    expect(state.statfsCalls).toEqual(['/', '/mnt/a', '/mnt/b', '/', '/']);
  });

  it.each([
    [{}, 2],
    [{ UV_THREADPOOL_SIZE: '24' }, 12],
    [{ UV_THREADPOOL_SIZE: '7' }, 3],
    [{ UV_THREADPOOL_SIZE: '1' }, 2],
    [{ UV_THREADPOOL_SIZE: '0' }, 2],
    [{ UV_THREADPOOL_SIZE: '1025' }, 2],
    [{ UV_THREADPOOL_SIZE: '8.5' }, 2],
  ])('stuckCap(%j) is %i', (env, cap) => {
    expect(stuckCap(env)).toBe(cap);
  });

  it('a failing statfs is unavailable, logged by its code', async () => {
    const { io, state, last } = fakeIo(hostTree());
    state.statfs.set('/mnt/nas-share', () => Promise.reject(errno('EIO')));
    await createCollector({ ...CONFIG, units: [] }, io).tick();
    expect(last().volumes[1]).toEqual({ key: 'nas', error: 'unavailable' });
    expect(state.logs).toEqual([
      '[server-monitor] volume nas unavailable: EIO',
    ]);
  });
});

describe('collector: gateway', () => {
  it('groups browser processes into sessions and measures the rest of the gateway', async () => {
    const tree = fullTree();
    const { io, state, advance, last } = fakeIo(tree);
    const c = createCollector({ ...CONFIG, volumes: [] }, io);
    await c.tick();
    const first = last().gateway;
    expect(first).toEqual({
      at: START + 1_000,
      service: 'openwa-api',
      sessions: [
        {
          id: S1,
          mem: 1_000_000 * 1024,
          procs: 2,
          tasks: 60,
          cpuPct: null,
        },
        { id: S2, mem: 400_000 * 1024, procs: 1, tasks: 30, cpuPct: null },
      ],
      otherMem: 150_000 * 1024,
    });

    // Ticks 2 to 4 repeat the last gateway sample.
    for (let i = 0; i < 3; i++) {
      advance(15_000);
      await c.tick();
      expect(last().gateway).toEqual(first);
    }

    // Tick 5 scans again: 60 s later, pid 100 used 600 ticks (6 s, 10% of
    // a core); 101 and 200 nothing.
    advance(15_000);
    setTicks(tree, 100, 1600);
    await c.tick();
    const again = last().gateway;
    expect(again?.at).toBe(START + 1_000 + 60_000);
    expect(again?.sessions.map((s) => [s.id, s.cpuPct])).toEqual([
      [S1, 10],
      [S2, 0],
    ]);

    // Nothing of a command line, a path or a secret reaches the file.
    const written = state.writes.join('\n');
    for (const leak of ['chromium', '--', 's3cret', '/proc', GW, 'SECRET']) {
      expect(written).not.toContain(leak);
    }
    expect(state.logs).toEqual([]);
  });

  it('a session whose processes are all new has no CPU figure yet', async () => {
    const tree = fullTree();
    const { io, advance, last } = fakeIo(tree);
    const c = createCollector({ ...CONFIG, volumes: [] }, io);
    await c.tick();
    // Session 2's browser restarted under a new pid.
    for (const f of ['cmdline', 'cgroup', 'smaps_rollup', 'status', 'stat']) {
      tree.set(`/proc/201/${f}`, tree.get(`/proc/200/${f}`) as string);
      tree.delete(`/proc/200/${f}`);
    }
    for (let i = 0; i < 4; i++) {
      advance(15_000);
      await c.tick();
    }
    const s2 = last().gateway?.sessions.find((s) => s.id === S2);
    expect(s2).toEqual({
      id: S2,
      mem: 400_000 * 1024,
      procs: 1,
      tasks: 30,
      cpuPct: null,
    });
  });

  it('is null without a gateway browser, and names no service outside a container', async () => {
    const none = fakeIo(hostTree());
    await createCollector({ ...CONFIG, volumes: [] }, none.io).tick();
    expect(none.last().gateway).toBeNull();

    const tree = fullTree();
    for (const pid of [100, 101, 200, 400]) {
      tree.set(`/proc/${pid}/cgroup`, '0::/system.slice/openwa.service\n');
    }
    const { io, last } = fakeIo(tree);
    await createCollector({ ...CONFIG, volumes: [] }, io).tick();
    expect(last().gateway?.service).toBeNull();
    expect(last().gateway?.otherMem).toBe(150_000 * 1024);
  });

  it('runs the gateway pass about once a minute at any interval', () => {
    expect(gatewayEvery(5_000)).toBe(12);
    expect(gatewayEvery(15_000)).toBe(4);
    expect(gatewayEvery(45_000)).toBe(2);
    expect(gatewayEvery(60_000)).toBe(1);
    expect(gatewayEvery(300_000)).toBe(1);
  });

  it('a hung process read costs 500 ms; its session keeps the previous figures', async () => {
    const tree = fullTree();
    const { io, state, advance, last, release } = fakeIo(tree);
    const c = createCollector(
      { ...CONFIG, volumes: [] },
      io,
      stuckCap({ UV_THREADPOOL_SIZE: '24' })
    );
    await c.tick();
    const first = last().gateway;
    for (let i = 0; i < 3; i++) {
      advance(15_000);
      await c.tick();
    }

    // Tick 5's gateway pass: pid 101 (session 1) is stuck.
    state.hang.add('/proc/101/smaps_rollup');
    setTicks(tree, 200, 800);
    advance(15_000);
    let before = state.mono;
    expect(await c.tick()).toBe(true);
    expect(state.mono - before).toBe(500);
    const s1 = first?.sessions.find((s) => s.id === S1);
    expect(last().gateway?.sessions).toEqual([
      s1,
      { id: S2, mem: 400_000 * 1024, procs: 1, tasks: 30, cpuPct: 10 },
    ]);
    expect(last().gateway?.otherMem).toBe(150_000 * 1024);

    // Tick 9: pid 101 is pending, so it is not read at all.
    for (let i = 0; i < 4; i++) {
      advance(15_000);
      before = state.reads.length;
      await c.tick();
    }
    const read9 = state.reads.slice(before);
    expect(read9).toContain('/proc/100/smaps_rollup');
    expect(read9.filter((p) => p.startsWith('/proc/101/'))).toEqual([]);
    expect(last().gateway?.sessions[0]).toEqual(s1);

    // Once the read settles, the pid is read again and measured.
    release();
    await flush();
    for (let i = 0; i < 4; i++) {
      advance(15_000);
      await c.tick();
    }
    expect(state.reads).toContain('/proc/101/cmdline');
    expect(last().gateway?.sessions[0]).toMatchObject({
      id: S1,
      procs: 2,
      cpuPct: 0,
    });
  });

  it('a session with a hung process on the first pass is left out', async () => {
    const { io, state, last } = fakeIo(fullTree());
    state.hang.add('/proc/101/smaps_rollup');
    const before = state.mono;
    expect(
      await createCollector(
        { ...CONFIG, volumes: [] },
        io,
        stuckCap({ UV_THREADPOOL_SIZE: '24' })
      ).tick()
    ).toBe(true);
    // 1 s first-CPU gap + one 500 ms read deadline.
    expect(state.mono - before).toBe(1_500);
    expect(last().gateway?.sessions.map((s) => s.id)).toEqual([S2]);
  });

  it('carries a session with a stuck process two passes, then leaves it out until measured', async () => {
    const tree = fullTree();
    const { io, state, advance, last, release } = fakeIo(tree);
    const c = createCollector(
      { ...CONFIG, volumes: [] },
      io,
      stuckCap({ UV_THREADPOOL_SIZE: '24' })
    );
    expect(await c.tick()).toBe(true);
    const find = (id: string) =>
      last().gateway?.sessions.find((s) => s.id === id);
    const s1 = find(S1);
    expect(s1?.mem).toBe(1_000_000 * 1024);
    state.hang.add('/proc/101/smaps_rollup');
    // Passes 1 and 2 after the last good one: the previous figures.
    for (const kb of [410_000, 420_000]) {
      setPss(tree, 200, kb);
      await nextPass(c, advance);
      expect(find(S1)).toEqual(s1);
      expect(find(S2)?.mem).toBe(kb * 1024);
    }
    // Passes 3 and 4: left out; the other session is fresh.
    for (const kb of [430_000, 440_000]) {
      setPss(tree, 200, kb);
      await nextPass(c, advance);
      expect(last().gateway?.sessions.map((s) => s.id)).toEqual([S2]);
      expect(find(S2)?.mem).toBe(kb * 1024);
    }
    // The read settles: the session is back, measured afresh.
    setPss(tree, 100, 650_000);
    setPss(tree, 101, 250_000);
    release();
    await flush();
    await nextPass(c, advance);
    expect(find(S1)).toMatchObject({ mem: 900_000 * 1024, procs: 2 });
  });

  it('carries the gateway’s own memory two passes, then holds the sample until it answers', async () => {
    const tree = fullTree();
    const { io, state, advance, last, release } = fakeIo(tree);
    const c = createCollector(
      { ...CONFIG, volumes: [] },
      io,
      stuckCap({ UV_THREADPOOL_SIZE: '24' })
    );
    expect(await c.tick()).toBe(true);
    expect(last().gateway?.otherMem).toBe(150_000 * 1024);
    let at = last().gateway?.at ?? 0;
    // The gateway's own Node process is stuck.
    state.hang.add('/proc/400/smaps_rollup');
    for (let i = 0; i < 2; i++) {
      setPss(tree, 200, 410_000 + i * 10_000);
      await nextPass(c, advance);
      const gw = last().gateway;
      expect(gw?.at).toBeGreaterThan(at);
      expect(gw?.otherMem).toBe(150_000 * 1024);
      at = gw?.at ?? 0;
    }
    // From the third pass the previous sample stands: its `at` stops.
    const held = last().gateway;
    for (let i = 0; i < 2; i++) {
      await nextPass(c, advance);
      expect(last().gateway).toEqual(held);
    }
    // It answers: fresh figures again.
    setPss(tree, 400, 160_000);
    release();
    await flush();
    await nextPass(c, advance);
    expect(last().gateway?.at).toBeGreaterThan(at);
    expect(last().gateway?.otherMem).toBe(160_000 * 1024);
  });
});

describe('watchdogExpired', () => {
  it.each([
    [15_000, 120_000],
    [300_000, 1_500_000],
  ])('interval %i: expires after %i ms without a tick', (interval, limit) => {
    const done = 1_000_000;
    expect(watchdogExpired(done + interval, done, interval)).toBe(false);
    expect(watchdogExpired(done + limit, done, interval)).toBe(false);
    expect(watchdogExpired(done + limit + 1, done, interval)).toBe(true);
  });
});

describe('collector: history', () => {
  it('appends one point when a tick lands in a later bucket', async () => {
    const tree = hostTree();
    // CPU 25% then 60% then 10%; memory in use 25% throughout.
    tree.set(
      '/proc/stat',
      sequence([
        procStat(1000, 9000),
        procStat(1250, 9750),
        procStat(1850, 10150),
        procStat(1950, 11050),
      ])
    );
    const { io, advance, last } = fakeIo(tree);
    const c = createCollector({ ...CONFIG, volumes: [], units: [] }, io);
    await c.tick();
    advance(15_000);
    await c.tick();
    expect(last().history).toEqual([]);
    advance(HISTORY_STEP_MS);
    await c.tick();
    expect(last().history).toEqual([[BASE, 42.5, 60, 25]]);
  });

  it('keeps the previous file’s points older than this bucket and younger than a day', async () => {
    const tree = hostTree();
    const step = HISTORY_STEP_MS;
    const previous: MonitorSnapshot = {
      v: 1,
      at: START - 5_000,
      intervalMs: 15_000,
      host: {
        uptimeS: 1,
        cores: 2,
        load: [0, 0, 0],
        cpuPct: 1,
        memTotal: 1,
        memAvailable: 1,
        swapTotal: 0,
        swapFree: 0,
      },
      volumes: [],
      services: [],
      gateway: null,
      history: [
        [BASE - 300 * step, 1, 2, 3],
        [BASE - 2 * step, 4, 5, 6],
        [BASE - step, 7, 8, 9],
        [BASE, 10, 11, 12],
      ],
    };
    tree.set(FILE, JSON.stringify(previous));
    const { io, last } = fakeIo(tree);
    const c = createCollector({ ...CONFIG, volumes: [], units: [] }, io);
    await c.restore();
    await c.tick();
    expect(last().history).toEqual([
      [BASE - 2 * step, 4, 5, 6],
      [BASE - step, 7, 8, 9],
    ]);
  });

  it('keeps adding points after the clock went forward and back', async () => {
    const step = HISTORY_STEP_MS;
    const { io, state, advance, last } = fakeIo(hostTree());
    const c = createCollector({ ...CONFIG, volumes: [], units: [] }, io);
    await c.tick();
    // The clock jumps an hour ahead: the first bucket closes.
    advance(60 * 60_000);
    await c.tick();
    // A tick a bucket later closes the bucket an hour ahead.
    advance(step);
    await c.tick();
    expect(last().history.map((p) => p[0])).toEqual([BASE, BASE + 12 * step]);
    // NTP steps it back to two buckets after the start.
    state.now = BASE + 2 * step + 1_000;
    await c.tick();
    for (let i = 0; i < 3; i++) {
      advance(step);
      expect(await c.tick()).toBe(true);
    }
    const times = last().history.map((p) => p[0]);
    expect(times).toEqual([
      BASE,
      BASE + 2 * step,
      BASE + 3 * step,
      BASE + 4 * step,
    ]);
    // What the written file holds still passes the history rules.
    expect(parseSnapshot(last())).not.toBeNull();
  });

  it('skips a bucket the contract would refuse, such as one before 2020', async () => {
    const { io, state, advance, last } = fakeIo(hostTree());
    const c = createCollector({ ...CONFIG, volumes: [], units: [] }, io);
    // A clock still in 1970 at boot: nothing written, but a bucket opens.
    state.now = 60_000;
    expect(await c.tick()).toBe(false);
    // NTP sets the time: the 1970 bucket closes and is left out.
    state.now = START;
    expect(await c.tick()).toBe(true);
    expect(last().history).toEqual([]);
    advance(HISTORY_STEP_MS);
    expect(await c.tick()).toBe(true);
    expect(last().history.map((p) => p[0])).toEqual([BASE]);
  });

  it('ignores a previous file that is too large or invalid', async () => {
    for (const text of ['x'.repeat(256 * 1024 + 1), '{"v":2}', 'nope']) {
      const tree = hostTree();
      tree.set(FILE, text);
      const { io, state, last } = fakeIo(tree);
      const c = createCollector({ ...CONFIG, volumes: [], units: [] }, io);
      await c.restore();
      await c.tick();
      expect(last().history).toEqual([]);
      expect(state.logs).toHaveLength(1);
    }
  });
});

describe('collector: writing', () => {
  it('writes only what parseSnapshot accepts, unchanged by it', async () => {
    const { io, state } = fakeIo(fullTree());
    await createCollector(CONFIG, io).tick();
    expect(state.writes).toHaveLength(1);
    const raw: unknown = JSON.parse(state.writes[0]);
    expect(parseSnapshot(raw)).toEqual(raw);
  });

  it('does not write an invalid snapshot, and says so once a minute', async () => {
    const tree = hostTree();
    // Longer than the contract allows: the snapshot is refused.
    tree.set('/proc/uptime', '200000000000.00 1.00\n');
    const { io, state, advance } = fakeIo(tree);
    const c = createCollector({ ...CONFIG, volumes: [], units: [] }, io);
    expect(await c.tick()).toBe(false);
    advance(15_000);
    expect(await c.tick()).toBe(false);
    expect(state.writes).toEqual([]);
    expect(state.logs).toEqual([
      '[server-monitor] built an invalid snapshot; not written',
    ]);
    advance(60_000);
    await c.tick();
    expect(state.logs).toHaveLength(2);
  });

  it('logs a failed write by its code', async () => {
    const { io, state } = fakeIo(hostTree());
    state.failWrite = true;
    const c = createCollector({ ...CONFIG, volumes: [], units: [] }, io);
    expect(await c.tick()).toBe(false);
    expect(state.logs).toEqual([
      '[server-monitor] snapshot write failed: EACCES',
    ]);
  });

  it('never writes more memory or swap free than there is', async () => {
    const tree = hostTree();
    tree.set(
      '/proc/meminfo',
      'MemTotal: 1000 kB\nMemAvailable: 1200 kB\nSwapTotal: 5 kB\nSwapFree: 10 kB\n'
    );
    const { io, last } = fakeIo(tree);
    const c = createCollector({ ...CONFIG, volumes: [], units: [] }, io);
    expect(await c.tick()).toBe(true);
    expect(last().host).toMatchObject({
      memTotal: 1000 * 1024,
      memAvailable: 1000 * 1024,
      swapTotal: 5 * 1024,
      swapFree: 5 * 1024,
    });
  });

  it('writes through a temp file named with its pid', () => {
    expect(tempPath(FILE, 4242)).toBe(`${FILE}.4242.tmp`);
  });

  it('removes only other runs’ leftover temp files of the snapshot', async () => {
    const dir = '/run/wacrm-monitor';
    const tree = new Map<string, Entry>();
    for (const name of [
      'snapshot.json',
      'snapshot.json.123.tmp',
      'snapshot.json.77.tmp',
      'snapshot.json.4242.tmp',
      'snapshot.json.tmp',
      'snapshot.json.12a.tmp',
      'other.tmp',
      'other.json.123.tmp',
    ]) {
      tree.set(`${dir}/${name}`, '');
    }
    // A running process, none of the temp files' pids.
    tree.set('/proc/1/cmdline', 'init\0');
    const { io, state } = fakeIo(tree);
    await removeLeftoverTemps(FILE, 4242, io);
    expect(state.removed.sort()).toEqual([
      `${dir}/snapshot.json.123.tmp`,
      `${dir}/snapshot.json.77.tmp`,
    ]);
    expect([...tree.keys()].filter((k) => k.startsWith(dir)).sort()).toEqual(
      [
        'other.json.123.tmp',
        'other.tmp',
        'snapshot.json',
        'snapshot.json.12a.tmp',
        'snapshot.json.4242.tmp',
        'snapshot.json.tmp',
      ].map((n) => `${dir}/${n}`)
    );
    // A folder that cannot be listed is not an error.
    await expect(
      removeLeftoverTemps('/nowhere/snapshot.json', 4242, io)
    ).resolves.toBeUndefined();
  });

  it('a temp file of a live pid stays; one of a dead pid goes', async () => {
    const dir = '/run/wacrm-monitor';
    const tree = new Map<string, Entry>();
    tree.set(`${dir}/snapshot.json.77.tmp`, '');
    tree.set(`${dir}/snapshot.json.123.tmp`, '');
    // pid 77 is a `--once` run, between its write and its rename.
    tree.set('/proc/77/cmdline', 'node\0');
    const { io, state } = fakeIo(tree);
    await removeLeftoverTemps(FILE, 4242, io);
    expect(state.removed).toEqual([`${dir}/snapshot.json.123.tmp`]);
    expect(tree.has(`${dir}/snapshot.json.77.tmp`)).toBe(true);
  });

  it('removes nothing when /proc cannot be listed', async () => {
    const dir = '/run/wacrm-monitor';
    const tree = new Map<string, Entry>();
    tree.set(`${dir}/snapshot.json.123.tmp`, '');
    const { io, state } = fakeIo(tree);
    await expect(removeLeftoverTemps(FILE, 4242, io)).resolves.toBeUndefined();
    expect(state.removed).toEqual([]);
    expect(tree.has(`${dir}/snapshot.json.123.tmp`)).toBe(true);
  });
});
