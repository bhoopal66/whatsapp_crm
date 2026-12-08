/**
 * The server monitor's host collector: samples the server every interval
 * and writes one snapshot file that the app reads (see `snapshot.ts`).
 * Run by `scripts/server-monitor.mjs` as its own root systemd service.
 *
 * This is the only part of the monitor with host access, so it stays inert:
 * it reads /proc, cgroup v2 files, Docker's container configs and statfs
 * of the configured volumes, and writes nothing but the snapshot file and
 * its `.<pid>.tmp`, and deletes nothing but other runs' leftover temp files
 * of that exact pattern, whose pid is not running, when the service starts. It never spawns a process
 * and never opens a socket. Only
 * numbers and validated short names reach the file; a command line is
 * reduced to a session id by `parseSessionId`, and the log carries error
 * codes, never a command line, a session id or a /proc path.
 *
 * A dead hard mount, or a process stuck on one, blocks a thread-pool
 * thread for ever: statfs and per-process reads are raced against
 * deadlines, the calls stuck past theirs are capped (`stuckCap`) in two
 * budgets, one for volumes and one for processes (`stuckBudgets`), so
 * neither kind can hold the other back, and a watchdog kills the process
 * when ticks stop (systemd restarts it).
 *
 * All I/O goes through `MonitorIo` so the tests can drive ticks against an
 * in-memory tree. Loaded by plain Node with type stripping, so erasable
 * syntax only.
 */

import {
  open,
  readdir,
  rename,
  statfs,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname } from 'node:path';

import {
  containerIdFromCgroup,
  containerIdFromScope,
  parseCgroupLimit,
  parseCgroupNumber,
  parseCgroupPath,
  parseContainerName,
  parseCpuUsageUsec,
  parseInactiveFile,
  parseLoadavg,
  parseMeminfo,
  parseProcStat,
  parsePssBytes,
  parseSessionId,
  parseStatTicks,
  parseThreads,
  parseUptime,
} from './proc';
import type { CpuTimes } from './proc';
import {
  HISTORY_STEP_MS,
  MAX_HISTORY,
  MAX_SERVICES,
  MAX_SESSIONS,
  MAX_VOLUMES,
  NAME_RE,
  SNAPSHOT_MAX_BYTES,
  SNAPSHOT_VERSION,
  parseHistoryPoint,
  parseSnapshot,
} from './snapshot';
import type {
  GatewaySample,
  GatewaySessionSample,
  HistoryPoint,
  HostSample,
  MonitorSnapshot,
  ServiceSample,
  VolumeSample,
} from './snapshot';

// ---------------------------------------------------------------- config

export const DEFAULT_FILE = '/run/wacrm-monitor/snapshot.json';
export const DEFAULT_INTERVAL_MS = 15_000;
export const DEFAULT_VOLUMES = 'system:/';
export const DEFAULT_UNITS = 'wacrm.service';
export const DEFAULT_GATEWAY_DIR = '/app/data/sessions';
const MIN_INTERVAL_MS = 5_000;
const MAX_INTERVAL_MS = 300_000;

export interface VolumeConfig {
  key: string;
  path: string;
}

export interface MonitorConfig {
  file: string;
  intervalMs: number;
  volumes: VolumeConfig[];
  units: string[];
  /** As the gateway's browsers name it in their `--user-data-dir=` flag. */
  gatewayDir: string;
}

type Env = Record<string, string | undefined>;

function isAbsPath(v: string): boolean {
  return v.startsWith('/') && !v.includes('\0');
}

/** A comma-separated list; unset means the default, empty means none. */
function list(v: string | undefined, fallback: string): string[] {
  return (v ?? fallback)
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

export function loadConfig(env: Env): MonitorConfig | { error: string } {
  const file = env.SERVER_MONITOR_FILE?.trim() || DEFAULT_FILE;
  if (!isAbsPath(file) || file.endsWith('/')) {
    return { error: 'SERVER_MONITOR_FILE must be an absolute file path' };
  }

  const intervalRaw =
    env.SERVER_MONITOR_INTERVAL_MS?.trim() || String(DEFAULT_INTERVAL_MS);
  const intervalMs = /^\d{1,7}$/.test(intervalRaw) ? Number(intervalRaw) : NaN;
  if (!(intervalMs >= MIN_INTERVAL_MS && intervalMs <= MAX_INTERVAL_MS)) {
    return {
      error: `SERVER_MONITOR_INTERVAL_MS must be an integer from ${MIN_INTERVAL_MS} to ${MAX_INTERVAL_MS}`,
    };
  }

  const volumes: VolumeConfig[] = [];
  for (const entry of list(env.SERVER_MONITOR_VOLUMES, DEFAULT_VOLUMES)) {
    const colon = entry.indexOf(':');
    const key = colon < 0 ? '' : entry.slice(0, colon);
    const path = colon < 0 ? '' : entry.slice(colon + 1);
    if (!NAME_RE.test(key) || !isAbsPath(path)) {
      return {
        error:
          'SERVER_MONITOR_VOLUMES must be comma-separated key:/absolute/path entries',
      };
    }
    if (volumes.some((v) => v.key === key)) {
      return { error: 'SERVER_MONITOR_VOLUMES repeats a key' };
    }
    volumes.push({ key, path });
  }
  if (volumes.length > MAX_VOLUMES) {
    return { error: `SERVER_MONITOR_VOLUMES lists more than ${MAX_VOLUMES}` };
  }

  const units: string[] = [];
  for (const unit of list(env.SERVER_MONITOR_UNITS, DEFAULT_UNITS)) {
    if (!NAME_RE.test(unit)) {
      return { error: 'SERVER_MONITOR_UNITS must be systemd unit names' };
    }
    if (!units.includes(unit)) units.push(unit);
  }
  if (units.length > MAX_SERVICES) {
    return { error: `SERVER_MONITOR_UNITS lists more than ${MAX_SERVICES}` };
  }

  const dirRaw = env.SERVER_MONITOR_GATEWAY_DIR?.trim() || DEFAULT_GATEWAY_DIR;
  if (!isAbsPath(dirRaw)) {
    return { error: 'SERVER_MONITOR_GATEWAY_DIR must be an absolute path' };
  }
  const gatewayDir = dirRaw.replace(/\/+$/, '') || '/';

  return { file, intervalMs, volumes, units, gatewayDir };
}

// -------------------------------------------------------------------- io

export interface StatfsResult {
  blocks: number;
  bsize: number;
  bavail: number;
}

/** Every outside effect the collector has; tests swap the whole set. */
export interface MonitorIo {
  /** A file's text; rejects when the file is larger than `maxBytes`. */
  readText: (path: string, maxBytes: number) => Promise<string>;
  /** The names in a directory. */
  listDir: (path: string) => Promise<string[]>;
  statfs: (path: string) => Promise<StatfsResult>;
  /** Writes `<file>.<pid>.tmp` with mode 0o640, then renames it over `file`. */
  writeAtomic: (file: string, data: string) => Promise<void>;
  /** Deletes one file; only ever a leftover temp file (`isLeftoverTemp`). */
  remove: (path: string) => Promise<void>;
  /** Wall clock, ms since 1970: what the snapshot is stamped with. */
  now: () => number;
  /** Monotonic clock, ms: what rates are measured with. */
  mono: () => number;
  /** Runs `fn` once after `ms`; returns a function that cancels it. */
  timer: (ms: number, fn: () => void) => () => void;
  log: (line: string) => void;
}

const READ_CHUNK = 16 * 1024;

function tooLarge(): Error {
  return Object.assign(new Error('file too large'), { code: 'EFBIG' });
}

/** Reads to EOF (/proc files report size 0), refusing more than `max`. */
async function readCapped(path: string, maxBytes: number): Promise<string> {
  const fh = await open(path, 'r');
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const buf = Buffer.allocUnsafe(READ_CHUNK);
      const { bytesRead } = await fh.read(buf, 0, READ_CHUNK, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) throw tooLarge();
      chunks.push(buf.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } finally {
    await fh.close();
  }
}

/**
 * The temp file a write goes through. It carries the writer's pid so a
 * `--once` run beside the service never truncates the other's half-written
 * file.
 */
export function tempPath(file: string, pid: number): string {
  return `${file}.${pid}.tmp`;
}

/** `<base>.<digits>.tmp` of another process: a stopped write's leftover. */
export function isLeftoverTemp(
  name: string,
  base: string,
  ownPid: number
): boolean {
  const prefix = `${base}.`;
  if (!name.startsWith(prefix) || !name.endsWith('.tmp')) return false;
  const pid = name.slice(prefix.length, -'.tmp'.length);
  return /^\d{1,10}$/.test(pid) && pid !== String(ownPid);
}

/**
 * Removes the leftover temp files of the snapshot (`isLeftoverTemp`) from
 * its own folder, nothing else, and never one whose pid is a live process:
 * a `--once` run beside the starting service would otherwise lose its temp
 * file between write and rename. When /proc cannot be listed, no pid is
 * known to be dead, so nothing is removed. Never throws: a leftover only
 * costs space.
 */
export async function removeLeftoverTemps(
  file: string,
  ownPid: number,
  io: MonitorIo
): Promise<void> {
  const dir = dirname(file);
  const base = basename(file);
  let names: string[];
  let live: Set<string>;
  try {
    names = await io.listDir(dir);
    live = new Set(await io.listDir(PROC));
  } catch {
    return;
  }
  for (const name of names) {
    if (!isLeftoverTemp(name, base, ownPid)) continue;
    if (live.has(name.slice(base.length + 1, -'.tmp'.length))) continue;
    try {
      await io.remove(`${dir === '/' ? '' : dir}/${name}`);
    } catch {
      // Gone already, or not ours to remove.
    }
  }
}

export const nodeIo: MonitorIo = {
  readText: readCapped,
  listDir: (path) => readdir(path),
  statfs: (path) => statfs(path),
  writeAtomic: async (file, data) => {
    const tmp = tempPath(file, process.pid);
    await writeFile(tmp, data, { mode: 0o640 });
    await rename(tmp, file);
  },
  remove: (path) => unlink(path),
  now: () => Date.now(),
  mono: () => performance.now(),
  timer: (ms, fn) => {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
  log: (line) => console.log(line),
};

// ------------------------------------------------------------- collector

const PROC = '/proc';
const SLICE = '/sys/fs/cgroup/system.slice';
const DOCKER_CONTAINERS = '/var/lib/docker/containers';
/** Every file the collector reads except the snapshot is far smaller. */
const FILE_MAX = 1024 * 1024;
const STATFS_TIMEOUT_MS = 3_000;
/** A /proc/<pid> read answers in microseconds unless the process is stuck. */
const PID_READ_TIMEOUT_MS = 500;
/** libuv's default thread pool, when UV_THREADPOOL_SIZE is unset or bad. */
const DEFAULT_THREAD_POOL = 4;
/** The watchdog's floor; it checks this often. */
const WATCHDOG_MIN_MS = 120_000;
const WATCHDOG_CHECK_MS = 10_000;
const FIRST_CPU_GAP_MS = 1_000;
/** How often the gateway pass (every browser's smaps_rollup) may run. */
const GATEWAY_PERIOD_MS = 60_000;

/**
 * The gateway pass runs every this many ticks: about once a minute at any
 * interval (every 12th at 5 s, every 4th at 15 s, every tick from 60 s).
 */
export function gatewayEvery(intervalMs: number): number {
  return Math.max(1, Math.ceil(GATEWAY_PERIOD_MS / intervalMs));
}
/** CLK_TCK: /proc/<pid>/stat counts CPU time in hundredths of a second. */
const TICKS_PER_SECOND = 100;
const LOG_EVERY_MS = 60_000;
const DAY_MS = 86_400_000;
/** A container's cached name is re-read after this long. */
const NAME_TTL_MS = 10 * 60_000;
/** The contract's ceilings for a byte figure and a task count. */
const MAX_BYTES_VALUE = 2 ** 53;
const MAX_COUNT = 10_000_000;

const r1 = (x: number) => Math.round(x * 10) / 10;
const clampPct = (x: number) => Math.min(100, Math.max(0, x));

/** An error's code (`ENOENT`, `EACCES`), never its message or path. */
export function codeOf(e: unknown): string {
  const code =
    typeof e === 'object' && e !== null && 'code' in e ? e.code : undefined;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code)
    ? code
    : 'error';
}

function need<T>(v: T | null): T {
  if (v === null) {
    throw Object.assign(new Error('unexpected file content'), {
      code: 'EPARSE',
    });
  }
  return v;
}

/** A number within the contract's ceiling, else null. */
function fit(n: number | null | undefined, max: number): number | null {
  return typeof n === 'number' && n <= max ? n : null;
}

/**
 * How many calls may be stuck past their deadline before the collector
 * starts no more. statfs, open and read all run on libuv's thread pool,
 * and a deadline only stops the waiting: the thread stays blocked until
 * the kernel answers, which on a dead `hard` NFS/CIFS mount is never.
 * Half the pool, at least 2, keeps threads free for /proc and cgroups;
 * `stuckBudgets` splits it between volumes and processes.
 */
export function stuckCap(env: Env): number {
  const raw = env.UV_THREADPOOL_SIZE?.trim() ?? '';
  const n = /^\d{1,4}$/.test(raw) ? Number(raw) : NaN;
  const pool = n >= 1 && n <= 1024 ? n : DEFAULT_THREAD_POOL;
  return Math.max(2, Math.floor(pool / 2));
}

/**
 * The cap split in two, each kind counted against its own share: a dozen
 * processes stuck on a dead share never stop the system disk's statfs,
 * and a hung mount never stops the gateway pass.
 */
export function stuckBudgets(total: number): {
  volumes: number;
  pids: number;
} {
  const half = Math.floor(total / 2);
  return { volumes: Math.max(1, half), pids: Math.max(1, total - half) };
}

/** Which budget a raced call counts against. */
type StuckKind = 'volume' | 'pid';

/**
 * How many gateway passes in a row a session's figures, or the gateway's
 * own memory, may be carried while a process of theirs is not read.
 */
const CARRY_MAX_PASSES = 2;

/** A raced call whose deadline passed first. */
const TIMED_OUT = Symbol('timed out');
/** A /proc/<pid> file not read this pass: its earlier read is stuck. */
const SKIPPED = Symbol('skipped');
/** The gateway pass did not finish: the previous sample stands. */
const HELD = Symbol('held');
/** Thrown inside the gateway pass when the stuck process reads reach their budget. */
const AT_CAP = new Error('stuck calls at the cap');

interface ServiceRead {
  sample: ServiceSample;
  /** Set for a container: the gateway pass names its service by it. */
  containerId: string | null;
}

interface SessionAcc {
  mem: number;
  procs: number;
  tasks: number;
  dTicks: number;
  /** At least one of its processes was also in the previous scan. */
  measured: boolean;
}

interface Bucket {
  index: number;
  n: number;
  cpuSum: number;
  cpuMax: number;
  memSum: number;
}

export interface Collector {
  /** Loads the chart history from an existing snapshot file. */
  restore: () => Promise<void>;
  /** Samples once and writes the snapshot; true when it was written. */
  tick: () => Promise<boolean>;
}

export function createCollector(
  config: MonitorConfig,
  io: MonitorIo,
  cap: number = stuckCap(process.env)
): Collector {
  let prevCpu: CpuTimes | null = null;
  const pendingStatfs = new Set<string>();
  const containerNames = new Map<string, { name: string; at: number }>();
  let prevServiceCpu = new Map<string, { usage: number; at: number }>();
  let tickCount = 0;
  const gatewayTicks = gatewayEvery(config.intervalMs);
  let gateway: GatewaySample | null = null;
  let prevProcs: Map<number, { sid: string; ticks: number }> | null = null;
  let prevScanAt = 0;
  let history: HistoryPoint[] = [];
  let bucket: Bucket | null = null;
  const lastLogged = new Map<string, number>();
  const budget = stuckBudgets(cap);
  const budgetOf: Record<StuckKind, number> = {
    volume: budget.volumes,
    pid: budget.pids,
  };
  /** Calls past their deadline whose promise has not settled yet, by kind. */
  const stuck: Record<StuckKind, number> = { volume: 0, pid: 0 };
  /**
   * Pids with a read past its deadline: that read's token, holding the
   * pid's session when known, or that it is one of the gateway's own
   * processes, so later passes still count that sum as short.
   */
  const pendingPids = new Map<number, { sid: string | null; own: boolean }>();
  /** The gateway's own processes the previous pass found. */
  let prevOwn = new Set<number>();
  /** Per session id: how many passes in a row its figures were carried. */
  let carried = new Map<string, number>();
  /** How many passes in a row the gateway's own memory was carried. */
  let otherCarried = 0;

  function log(key: string, line: string) {
    const t = io.mono();
    const last = lastLogged.get(key);
    if (last !== undefined && t - last < LOG_EVERY_MS) return;
    lastLogged.set(key, t);
    io.log(`[server-monitor] ${line}`);
  }

  function atCap(kind: StuckKind): boolean {
    if (stuck[kind] < budgetOf[kind]) return false;
    log(
      `cap:${kind}`,
      kind === 'volume'
        ? 'volume reads held back: too many stuck calls'
        : 'process reads held back: too many stuck calls'
    );
    return true;
  }

  /**
   * `call` raced against `ms`. One that loses counts against its kind's
   * budget until it settles: its thread-pool thread is still blocked.
   */
  function raced<T>(
    call: Promise<T>,
    ms: number,
    kind: StuckKind
  ): Promise<T | typeof TIMED_OUT> {
    return new Promise((resolve, reject) => {
      let late = false;
      const cancel = io.timer(ms, () => {
        late = true;
        stuck[kind] += 1;
        log('stuck', 'a read passed its deadline: ETIMEDOUT');
        resolve(TIMED_OUT);
      });
      call.then(
        (v) => {
          cancel();
          if (late) stuck[kind] -= 1;
          else resolve(v);
        },
        (e: unknown) => {
          cancel();
          if (late) stuck[kind] -= 1;
          else reject(e);
        }
      );
    });
  }

  const read = (path: string) => io.readText(path, FILE_MAX);

  async function tryRead(path: string): Promise<string | null> {
    try {
      return await read(path);
    } catch {
      return null;
    }
  }

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      io.timer(ms, resolve);
    });
  }

  // ---- host

  async function sampleHost(): Promise<HostSample> {
    let stat = need(parseProcStat(await read(`${PROC}/stat`)));
    if (prevCpu === null) {
      // The first snapshot gets a real figure, not one since boot.
      prevCpu = stat.cpu;
      await sleep(FIRST_CPU_GAP_MS);
      stat = need(parseProcStat(await read(`${PROC}/stat`)));
    }
    const dTotal = stat.cpu.total - prevCpu.total;
    const dIdle = stat.cpu.idle - prevCpu.idle;
    prevCpu = stat.cpu;
    const cpuPct = dTotal > 0 ? clampPct((1 - dIdle / dTotal) * 100) : 0;
    const [meminfo, loadavg, uptime] = await Promise.all([
      read(`${PROC}/meminfo`),
      read(`${PROC}/loadavg`),
      read(`${PROC}/uptime`),
    ]);
    const mem = need(parseMeminfo(meminfo));
    return {
      uptimeS: need(parseUptime(uptime)),
      cores: stat.cores,
      load: need(parseLoadavg(loadavg)),
      cpuPct: r1(cpuPct),
      // The contract refuses more free than there is; never send it.
      memTotal: mem.memTotal,
      memAvailable: Math.min(mem.memAvailable, mem.memTotal),
      swapTotal: mem.swapTotal,
      swapFree: Math.min(mem.swapFree, mem.swapTotal),
    };
  }

  // ---- volumes

  async function sampleVolume(
    key: string,
    path: string
  ): Promise<VolumeSample> {
    // A network mount can hang for ever: never stack a second call, and
    // start none while the stuck statfs calls fill the volume budget.
    // Stuck process reads have their own budget and never count here.
    if (pendingStatfs.has(key) || atCap('volume')) {
      return { key, error: 'unavailable' };
    }
    pendingStatfs.add(key);
    const call = Promise.resolve()
      .then(() => io.statfs(path))
      .then(
        (s): StatfsResult | null => s,
        (e: unknown) => {
          log(`volume:${key}`, `volume ${key} unavailable: ${codeOf(e)}`);
          return null;
        }
      )
      .finally(() => pendingStatfs.delete(key));
    const s = await raced(call, STATFS_TIMEOUT_MS, 'volume');
    if (s === null || s === TIMED_OUT) return { key, error: 'unavailable' };
    const total = s.blocks * s.bsize;
    const free = s.bavail * s.bsize;
    if (
      !Number.isSafeInteger(total) ||
      !Number.isSafeInteger(free) ||
      free < 0 ||
      free > total
    ) {
      return { key, error: 'unavailable' };
    }
    return { key, total, free };
  }

  async function sampleVolumes(): Promise<VolumeSample[]> {
    // One after another: a healthy statfs answers in microseconds, and a
    // hung one then blocks at most one more thread-pool thread per tick.
    const out: VolumeSample[] = [];
    for (const { key, path } of config.volumes) {
      out.push(await sampleVolume(key, path));
    }
    return out;
  }

  // ---- services

  async function containerName(id: string): Promise<string> {
    const cached = containerNames.get(id);
    // Re-read now and then: `docker rename` keeps the container's id.
    if (cached !== undefined && io.mono() - cached.at < NAME_TTL_MS) {
      return cached.name;
    }
    const json = await tryRead(`${DOCKER_CONTAINERS}/${id}/config.v2.json`);
    const name = json === null ? null : parseContainerName(json);
    if (name === null) return cached?.name ?? `container-${id.slice(0, 12)}`;
    containerNames.set(id, { name, at: io.mono() });
    return name;
  }

  async function readService(
    dir: string,
    key: string,
    kind: ServiceSample['kind'],
    containerId: string | null,
    nextCpu: Map<string, { usage: number; at: number }>
  ): Promise<ServiceRead | null> {
    const current = await tryRead(`${dir}/memory.current`);
    const memCurrent = current === null ? null : parseCgroupNumber(current);
    if (memCurrent === null) return null;
    const [stat, memMax, pids, pidsMax, cpu] = await Promise.all([
      tryRead(`${dir}/memory.stat`),
      tryRead(`${dir}/memory.max`),
      tryRead(`${dir}/pids.current`),
      tryRead(`${dir}/pids.max`),
      tryRead(`${dir}/cpu.stat`),
    ]);
    const at = io.mono();
    const inactive = stat === null ? null : parseInactiveFile(stat);
    const usage = cpu === null ? null : parseCpuUsageUsec(cpu);
    let cpuPct: number | null = null;
    if (usage !== null) {
      nextCpu.set(dir, { usage, at });
      const prev = prevServiceCpu.get(dir);
      if (prev !== undefined && at > prev.at && usage >= prev.usage) {
        cpuPct = r1(((usage - prev.usage) / ((at - prev.at) * 1000)) * 100);
      }
    }
    return {
      containerId,
      sample: {
        key,
        kind,
        mem: Math.min(
          MAX_BYTES_VALUE,
          Math.max(0, memCurrent - (inactive ?? 0))
        ),
        memLimit: fit(
          memMax === null ? null : parseCgroupLimit(memMax),
          MAX_BYTES_VALUE
        ),
        cpuPct,
        tasks: fit(pids === null ? null : parseCgroupNumber(pids), MAX_COUNT),
        tasksLimit: fit(
          pidsMax === null ? null : parseCgroupLimit(pidsMax),
          MAX_COUNT
        ),
      },
    };
  }

  async function sampleServices(): Promise<ServiceRead[]> {
    let names: string[] = [];
    try {
      names = await io.listDir(SLICE);
    } catch (e) {
      log('slice', `service list failed: ${codeOf(e)}`);
    }
    const ids: string[] = [];
    for (const n of names) {
      const id = containerIdFromScope(n);
      if (id !== null) ids.push(id);
    }
    for (const id of containerNames.keys()) {
      if (!ids.includes(id)) containerNames.delete(id);
    }
    const nextCpu = new Map<string, { usage: number; at: number }>();
    const reads = await Promise.all([
      ...ids.map(async (id) =>
        readService(
          `${SLICE}/docker-${id}.scope`,
          await containerName(id),
          'container',
          id,
          nextCpu
        )
      ),
      ...config.units.map((unit) =>
        readService(`${SLICE}/${unit}`, unit, 'unit', null, nextCpu)
      ),
    ]);
    prevServiceCpu = nextCpu;
    const seen = new Set<string>();
    const out: ServiceRead[] = [];
    for (const r of reads) {
      if (r === null) continue;
      const k = `${r.sample.kind}:${r.sample.key}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(r);
    }
    out.sort((a, b) => b.sample.mem - a.sample.mem);
    return out.slice(0, MAX_SERVICES);
  }

  // ---- gateway

  /**
   * One /proc/<pid> file, or null when it cannot be read (the process can
   * exit mid-scan). Reading cmdline or smaps_rollup takes the process's
   * memory lock, so a process stuck in a page fault on a dead hard mount
   * hangs the read (the way `ps` hangs): each read is raced against
   * PID_READ_TIMEOUT_MS and a pid whose read is still pending is SKIPPED.
   * Reads one file at a time, so a pid holds at most one thread. Throws
   * AT_CAP when the stuck process reads fill their budget; stuck statfs
   * calls never count against it.
   */
  async function readPid(
    pid: number,
    file: string,
    sid: string | null = null,
    own = false
  ): Promise<string | null | typeof SKIPPED> {
    if (pendingPids.has(pid)) return SKIPPED;
    if (atCap('pid')) throw AT_CAP;
    const call = Promise.resolve()
      .then(() => read(`${PROC}/${pid}/${file}`))
      .then(
        (text): string | null => text,
        () => null
      );
    const text = await raced(call, PID_READ_TIMEOUT_MS, 'pid');
    if (text !== TIMED_OUT) return text;
    const token = {
      sid: sid ?? prevProcs?.get(pid)?.sid ?? null,
      own: own || prevOwn.has(pid),
    };
    pendingPids.set(pid, token);
    void call.then(() => {
      if (pendingPids.get(pid) === token) pendingPids.delete(pid);
    });
    return SKIPPED;
  }

  async function sampleGateway(
    serviceByContainer: Map<string, string>
  ): Promise<GatewaySample | null | typeof HELD> {
    if (atCap('pid')) return HELD;
    try {
      return await scanGateway(serviceByContainer);
    } catch (e) {
      if (e === AT_CAP) return HELD;
      throw e;
    }
  }

  async function scanGateway(
    serviceByContainer: Map<string, string>
  ): Promise<GatewaySample | null | typeof HELD> {
    const at = io.now();
    const scanAt = io.mono();
    let entries: string[];
    try {
      entries = await io.listDir(PROC);
    } catch (e) {
      log('proc', `process list failed: ${codeOf(e)}`);
      return null;
    }
    const pids = entries.filter((n) => /^\d+$/.test(n)).map(Number);
    // A pending pid that is gone is forgotten (its read may still be stuck).
    const live = new Set(pids);
    for (const pid of pendingPids.keys()) {
      if (!live.has(pid)) pendingPids.delete(pid);
    }
    // Sessions with a process skipped this pass: their sum would be short.
    const skippedSids = new Set<string>();
    // A gateway process of its own skipped: its memory sum would be short.
    let otherSkipped = false;

    // Pass 1: which processes are a gateway browser's, and whose.
    const browsers: { pid: number; sid: string }[] = [];
    const others: number[] = [];
    for (const pid of pids) {
      const cmdline = await readPid(pid, 'cmdline');
      if (cmdline === SKIPPED) {
        // A browser's when it was one before, the gateway's own likewise;
        // an unknown pid is no one's. The limit: a pid whose cmdline was
        // never read (the first pass after a start, or a process stuck
        // since before its first read) cannot be told from any other
        // stuck process, so if it is a browser's, that number's sum is
        // short by it until it answers.
        const token = pendingPids.get(pid);
        const known = token?.sid ?? prevProcs?.get(pid)?.sid;
        if (known !== undefined && known !== null) skippedSids.add(known);
        else if (token?.own === true || prevOwn.has(pid)) otherSkipped = true;
        continue;
      }
      if (cmdline === null) continue;
      const sid = parseSessionId(cmdline, config.gatewayDir);
      if (sid === null) others.push(pid);
      else browsers.push({ pid, sid });
    }

    // Pass 2: each browser process's memory, threads and CPU time.
    const sessions = new Map<string, SessionAcc>();
    const nextProcs = new Map<number, { sid: string; ticks: number }>();
    for (const { pid, sid } of browsers) {
      const texts: string[] = [];
      let skipped = false;
      for (const file of ['smaps_rollup', 'status', 'stat']) {
        const text = await readPid(pid, file, sid);
        if (text === SKIPPED) skipped = true;
        if (typeof text !== 'string') break;
        texts.push(text);
      }
      if (skipped) {
        skippedSids.add(sid);
        continue;
      }
      if (texts.length < 3) continue;
      const pss = parsePssBytes(texts[0]);
      const threads = parseThreads(texts[1]);
      const ticks = parseStatTicks(texts[2]);
      if (pss === null || threads === null || ticks === null) continue;
      nextProcs.set(pid, { sid, ticks });
      let acc = sessions.get(sid);
      if (acc === undefined) {
        acc = { mem: 0, procs: 0, tasks: 0, dTicks: 0, measured: false };
        sessions.set(sid, acc);
      }
      acc.mem += pss;
      acc.procs += 1;
      acc.tasks += threads;
      // The same pid in the previous scan, for the same session: not a
      // reused pid.
      const prev = prevProcs?.get(pid);
      if (prev !== undefined && prev.sid === sid && ticks >= prev.ticks) {
        acc.dTicks += ticks - prev.ticks;
        acc.measured = true;
      }
    }
    const hadPrev = prevProcs !== null;
    const wallS = (scanAt - prevScanAt) / 1000;
    prevProcs = nextProcs;
    prevScanAt = scanAt;
    if (sessions.size === 0) {
      if (skippedSids.size > 0) return HELD;
      // No session at all: nothing is carried any more.
      carried = new Map();
      otherCarried = 0;
      return null;
    }

    // The gateway's own processes: those in the first browser's cgroup
    // that belong to no session.
    let cgroup: string | null = null;
    for (const { pid } of browsers) {
      if (!nextProcs.has(pid)) continue;
      const text = await readPid(pid, 'cgroup');
      cgroup = typeof text === 'string' ? parseCgroupPath(text) : null;
      if (cgroup !== null) break;
    }
    let otherMem = 0;
    const nextOwn = new Set<number>();
    if (cgroup !== null) {
      for (const pid of others) {
        const text = await readPid(pid, 'cgroup');
        if (text === SKIPPED) {
          if (prevOwn.has(pid)) otherSkipped = true;
          continue;
        }
        if (text === null || parseCgroupPath(text) !== cgroup) continue;
        nextOwn.add(pid);
        const smaps = await readPid(pid, 'smaps_rollup', null, true);
        if (smaps === SKIPPED) otherSkipped = true;
        else otherMem += (smaps === null ? null : parsePssBytes(smaps)) ?? 0;
      }
    }
    prevOwn = nextOwn;
    // A sum short by a skipped process of the gateway's own is never
    // published as if complete: the previous figure is carried for at most
    // CARRY_MAX_PASSES passes in a row, then (or with none to carry) the
    // previous sample stands, its `at` unchanged, until they answer.
    if (otherSkipped) {
      if (gateway === null || otherCarried >= CARRY_MAX_PASSES) return HELD;
      otherMem = gateway.otherMem;
    }
    const containerId = cgroup === null ? null : containerIdFromCgroup(cgroup);
    const service =
      containerId === null
        ? null
        : (serviceByContainer.get(containerId) ?? null);

    const list: GatewaySessionSample[] = [];
    for (const [id, acc] of sessions) {
      if (skippedSids.has(id)) continue;
      list.push({
        id,
        mem: Math.min(MAX_BYTES_VALUE, acc.mem),
        procs: acc.procs,
        tasks: Math.min(MAX_COUNT, acc.tasks),
        cpuPct:
          hadPrev && acc.measured && wallS > 0
            ? r1((acc.dTicks / wallS / TICKS_PER_SECOND) * 100)
            : null,
      });
    }
    // A session with a process skipped this pass keeps the previous
    // pass's figures while this is its CARRY_MAX_PASSES-th skipped pass in
    // a row or fewer; after that, or with none to keep, it is left out
    // until a pass measures it completely: never a smaller sum shown as
    // complete, nor old figures as fresh for ever. A session measured
    // completely, or neither measured nor skipped, starts again from 0.
    const nextCarried = new Map<string, number>();
    for (const id of skippedSids) {
      const n = (carried.get(id) ?? 0) + 1;
      nextCarried.set(id, n);
      const prev = gateway?.sessions.find((s) => s.id === id);
      if (prev !== undefined && n <= CARRY_MAX_PASSES) list.push(prev);
    }
    carried = nextCarried;
    otherCarried = otherSkipped ? otherCarried + 1 : 0;
    list.sort((a, b) => b.mem - a.mem);
    return {
      at,
      service,
      sessions: list.slice(0, MAX_SESSIONS),
      otherMem: Math.min(MAX_BYTES_VALUE, otherMem),
    };
  }

  // ---- history

  function closeBucket(b: Bucket) {
    const start = b.index * HISTORY_STEP_MS;
    // One point the contract refuses would void every snapshot for a day.
    const point = parseHistoryPoint([
      start,
      r1(b.cpuSum / b.n),
      r1(b.cpuMax),
      r1(b.memSum / b.n),
    ]);
    if (point === null) return;
    // Strictly oldest first: the contract refuses anything else. A clock
    // that went back leaves points "from the future"; they go, or nothing
    // would be added until the clock caught up with them.
    while (history.length > 0 && history[history.length - 1][0] >= start) {
      history.pop();
    }
    history.push(point);
    if (history.length > MAX_HISTORY) history = history.slice(-MAX_HISTORY);
  }

  function addToHistory(at: number, cpuPct: number, memPct: number) {
    const index = Math.floor(at / HISTORY_STEP_MS);
    if (bucket !== null && index !== bucket.index) {
      // A clock that went back drops the open bucket rather than reorder.
      if (index > bucket.index) closeBucket(bucket);
      bucket = null;
    }
    if (bucket === null) {
      bucket = { index, n: 0, cpuSum: 0, cpuMax: 0, memSum: 0 };
    }
    bucket.n += 1;
    bucket.cpuSum += cpuPct;
    bucket.cpuMax = Math.max(bucket.cpuMax, cpuPct);
    bucket.memSum += memPct;
  }

  async function restore(): Promise<void> {
    const now = io.now();
    const currentStart = Math.floor(now / HISTORY_STEP_MS) * HISTORY_STEP_MS;
    let text: string;
    try {
      text = await io.readText(config.file, SNAPSHOT_MAX_BYTES);
    } catch (e) {
      if (codeOf(e) !== 'ENOENT') {
        log('restore', `previous snapshot not read: ${codeOf(e)}`);
      }
      return;
    }
    let raw: unknown = null;
    try {
      raw = JSON.parse(text);
    } catch {
      // Refused below like any other invalid file.
    }
    const previous = parseSnapshot(raw);
    if (previous === null) {
      log('restore', 'previous snapshot invalid; history starts empty');
      return;
    }
    history = previous.history
      .filter((p) => p[0] < currentStart && p[0] > now - DAY_MS)
      .slice(-MAX_HISTORY);
  }

  // ---- tick

  async function tick(): Promise<boolean> {
    try {
      const runGateway = tickCount % gatewayTicks === 0;
      tickCount += 1;
      let host: HostSample;
      try {
        host = await sampleHost();
      } catch (e) {
        log('host', `host sample failed: ${codeOf(e)}`);
        return false;
      }
      const [volumes, services] = await Promise.all([
        sampleVolumes(),
        sampleServices(),
      ]);
      if (runGateway) {
        const byContainer = new Map<string, string>();
        for (const s of services) {
          if (s.containerId !== null) {
            byContainer.set(s.containerId, s.sample.key);
          }
        }
        const next = await sampleGateway(byContainer);
        if (next !== HELD) gateway = next;
      }

      const at = io.now();
      const memPct =
        host.memTotal > 0
          ? clampPct(
              ((host.memTotal - host.memAvailable) / host.memTotal) * 100
            )
          : 0;
      addToHistory(at, host.cpuPct, memPct);

      const built: MonitorSnapshot = {
        v: SNAPSHOT_VERSION,
        at,
        intervalMs: config.intervalMs,
        host,
        volumes,
        services: services.map((s) => s.sample),
        gateway,
        history: history.slice(),
      };
      const snapshot = parseSnapshot(built);
      if (snapshot === null) {
        log('invalid', 'built an invalid snapshot; not written');
        return false;
      }
      try {
        await io.writeAtomic(config.file, JSON.stringify(snapshot));
      } catch (e) {
        log('write', `snapshot write failed: ${codeOf(e)}`);
        return false;
      }
      return true;
    } catch (e) {
      log('tick', `tick failed: ${codeOf(e)}`);
      return false;
    }
  }

  return { restore, tick };
}

// --------------------------------------------------------------- running

export function describeConfig(config: MonitorConfig): string {
  const volumes = config.volumes.map((v) => v.key).join(', ') || 'none';
  const units = config.units.join(', ') || 'none';
  return `[server-monitor] writing ${config.file} every ${config.intervalMs} ms; volumes: ${volumes}; units: ${units}`;
}

/** True when no tick has finished for 5 intervals, and at least 2 minutes. */
export function watchdogExpired(
  nowMs: number,
  lastTickDoneMs: number,
  intervalMs: number
): boolean {
  return nowMs - lastTickDoneMs > Math.max(5 * intervalMs, WATCHDOG_MIN_MS);
}

/**
 * The last resort when a stuck call blocks a thread the collector needs:
 * past the limit it logs one line and SIGKILLs itself, and systemd starts
 * it again. Not `process.exit`: that joins the thread pool and would hang
 * on the very thread that is stuck.
 */
function armWatchdog(
  config: MonitorConfig,
  io: MonitorIo
): { tickDone: () => void; disarm: () => void } {
  let last = io.mono();
  const t = setInterval(() => {
    if (!watchdogExpired(io.mono(), last, config.intervalMs)) return;
    io.log('[server-monitor] no tick finished in time, restarting: ETIMEDOUT');
    process.kill(process.pid, 'SIGKILL');
  }, WATCHDOG_CHECK_MS);
  t.unref();
  return {
    tickDone: () => {
      last = io.mono();
    },
    disarm: () => clearInterval(t),
  };
}

/** One snapshot; true when it was written. */
export async function runOnce(
  config: MonitorConfig,
  io: MonitorIo
): Promise<boolean> {
  io.log(describeConfig(config));
  const watchdog = armWatchdog(config, io);
  const collector = createCollector(config, io);
  try {
    await collector.restore();
    return await collector.tick();
  } finally {
    watchdog.disarm();
  }
}

/**
 * Samples until stopped. Each tick schedules the next when it ends, so
 * ticks never overlap and a slow one only delays the next.
 */
export function startMonitor(
  config: MonitorConfig,
  io: MonitorIo
): { stop: () => void } {
  io.log(describeConfig(config));
  const watchdog = armWatchdog(config, io);
  const collector = createCollector(config, io);
  let stopped = false;
  let cancel: (() => void) | null = null;
  const loop = async (): Promise<void> => {
    const started = io.mono();
    await collector.tick();
    watchdog.tickDone();
    if (stopped) return;
    const wait = Math.max(0, config.intervalMs - (io.mono() - started));
    cancel = io.timer(wait, () => void loop());
  };
  // Only the service clears leftovers: a `--once` run beside it could
  // otherwise delete the service's temp file between write and rename.
  void removeLeftoverTemps(config.file, process.pid, io)
    .then(() => collector.restore())
    .then(loop);
  return {
    stop: () => {
      stopped = true;
      cancel?.();
      watchdog.disarm();
    },
  };
}
