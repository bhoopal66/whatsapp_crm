/**
 * The server monitor's host collector: samples the server every interval
 * and writes one snapshot file that the app reads (see `snapshot.ts`).
 * Run by `scripts/server-monitor.mjs` as its own root systemd service.
 *
 * This is the only part of the monitor with host access, so it stays inert:
 * it reads /proc, cgroup v2 files, Docker's container configs and statfs
 * of the configured volumes, and writes nothing but the snapshot file and
 * its `.<pid>.tmp`, and deletes nothing but other runs' leftover temp files
 * of that exact pattern when the service starts. It never spawns a process
 * and never opens a socket. Only
 * numbers and validated short names reach the file; a command line is
 * reduced to a session id by `parseSessionId`, and the log carries error
 * codes, never a command line, a session id or a /proc path.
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
 * its own folder, nothing else. Never throws: a leftover only costs space.
 */
export async function removeLeftoverTemps(
  file: string,
  ownPid: number,
  io: MonitorIo
): Promise<void> {
  const dir = dirname(file);
  const base = basename(file);
  let names: string[];
  try {
    names = await io.listDir(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!isLeftoverTemp(name, base, ownPid)) continue;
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
  io: MonitorIo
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

  function log(key: string, line: string) {
    const t = io.mono();
    const last = lastLogged.get(key);
    if (last !== undefined && t - last < LOG_EVERY_MS) return;
    lastLogged.set(key, t);
    io.log(`[server-monitor] ${line}`);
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

  async function sampleVolumes(): Promise<VolumeSample[]> {
    if (config.volumes.length === 0) return [];
    let cancel = () => {};
    // One deadline for the whole tick: a hung mount never holds it longer.
    const deadline = new Promise<null>((resolve) => {
      cancel = io.timer(STATFS_TIMEOUT_MS, () => resolve(null));
    });
    try {
      return await Promise.all(
        config.volumes.map(async ({ key, path }): Promise<VolumeSample> => {
          // A network mount can hang for ever: never stack a second call.
          if (pendingStatfs.has(key)) return { key, error: 'unavailable' };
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
          const s = await Promise.race([call, deadline]);
          if (s === null) return { key, error: 'unavailable' };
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
        })
      );
    } finally {
      cancel();
    }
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

  async function pssOf(pid: number): Promise<number | null> {
    const text = await tryRead(`${PROC}/${pid}/smaps_rollup`);
    return text === null ? null : parsePssBytes(text);
  }

  async function cgroupOf(pid: number): Promise<string | null> {
    const text = await tryRead(`${PROC}/${pid}/cgroup`);
    return text === null ? null : parseCgroupPath(text);
  }

  async function sampleGateway(
    serviceByContainer: Map<string, string>
  ): Promise<GatewaySample | null> {
    const at = io.now();
    const scanAt = io.mono();
    let entries: string[];
    try {
      entries = await io.listDir(PROC);
    } catch (e) {
      log('proc', `process list failed: ${codeOf(e)}`);
      return null;
    }

    // Pass 1: which processes are a gateway browser's, and whose.
    const browsers: { pid: number; sid: string }[] = [];
    const others: number[] = [];
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number(name);
      // Every per-pid read is guarded: a process can exit mid-scan.
      const cmdline = await tryRead(`${PROC}/${pid}/cmdline`);
      if (cmdline === null) continue;
      const sid = parseSessionId(cmdline, config.gatewayDir);
      if (sid === null) others.push(pid);
      else browsers.push({ pid, sid });
    }

    // Pass 2: each browser process's memory, threads and CPU time.
    const sessions = new Map<string, SessionAcc>();
    const nextProcs = new Map<number, { sid: string; ticks: number }>();
    for (const { pid, sid } of browsers) {
      const [pss, status, stat] = await Promise.all([
        pssOf(pid),
        tryRead(`${PROC}/${pid}/status`),
        tryRead(`${PROC}/${pid}/stat`),
      ]);
      const threads = status === null ? null : parseThreads(status);
      const ticks = stat === null ? null : parseStatTicks(stat);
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
    if (sessions.size === 0) return null;

    // The gateway's own processes: those in the first browser's cgroup
    // that belong to no session.
    let cgroup: string | null = null;
    for (const { pid } of browsers) {
      if (!nextProcs.has(pid)) continue;
      cgroup = await cgroupOf(pid);
      if (cgroup !== null) break;
    }
    let otherMem = 0;
    if (cgroup !== null) {
      for (const pid of others) {
        if ((await cgroupOf(pid)) !== cgroup) continue;
        otherMem += (await pssOf(pid)) ?? 0;
      }
    }
    const containerId = cgroup === null ? null : containerIdFromCgroup(cgroup);
    const service =
      containerId === null
        ? null
        : (serviceByContainer.get(containerId) ?? null);

    const list: GatewaySessionSample[] = [];
    for (const [id, acc] of sessions) {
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
        gateway = await sampleGateway(byContainer);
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

/** One snapshot; true when it was written. */
export async function runOnce(
  config: MonitorConfig,
  io: MonitorIo
): Promise<boolean> {
  io.log(describeConfig(config));
  const collector = createCollector(config, io);
  await collector.restore();
  return collector.tick();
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
  const collector = createCollector(config, io);
  let stopped = false;
  let cancel: (() => void) | null = null;
  const loop = async (): Promise<void> => {
    const started = io.mono();
    await collector.tick();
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
    },
  };
}
