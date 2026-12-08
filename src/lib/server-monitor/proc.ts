/**
 * Parsers for the kernel files the server monitor's collector reads
 * (/proc, cgroup v2) and for Docker's container config. Pure: each takes a
 * file's text and returns plain numbers or a short name, null when the
 * text is not what it should be. No I/O here, so every awkward shape the
 * kernel can hand us is pinned in `proc.test.ts`.
 *
 * Loaded by plain Node with type stripping (the collector), so erasable
 * syntax only.
 */

import { NAME_RE } from './snapshot';

export interface CpuTimes {
  /** Clock ticks spent idle or waiting for I/O, all cores together. */
  idle: number;
  /** Clock ticks of every kind, all cores together. */
  total: number;
}

export interface MemInfo {
  /** Bytes. */
  memTotal: number;
  memAvailable: number;
  swapTotal: number;
  swapFree: number;
}

const UINT_RE = /^\d+$/;

/** A non-negative safe integer from a decimal string, else null. */
function uint(s: string | undefined): number | null {
  if (s === undefined || !UINT_RE.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : null;
}

/** A finite non-negative decimal number (`0.42`, `9300.17`), else null. */
function decimal(s: string | undefined): number | null {
  if (s === undefined || !/^\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** The value of a `key value` line (cgroup `*.stat` files). */
function statLine(text: string, key: string): number | null {
  for (const line of text.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length === 2 && parts[0] === key) return uint(parts[1]);
  }
  return null;
}

/** The number on a `Key:   123 kB` / `Key:   123` line. */
function colonLine(text: string, key: string, unit: '' | ' kB'): number | null {
  const prefix = `${key}:`;
  for (const line of text.split('\n')) {
    if (!line.startsWith(prefix)) continue;
    const rest = line.slice(prefix.length).trim();
    if (unit === '') return uint(rest);
    return rest.endsWith(unit)
      ? uint(rest.slice(0, -unit.length).trim())
      : null;
  }
  return null;
}

/**
 * `/proc/stat`: the all-cores `cpu ` line and the number of `cpuN` lines.
 * idle = idle + iowait; total = every field summed.
 */
export function parseProcStat(
  text: string
): { cpu: CpuTimes; cores: number } | null {
  let cpu: CpuTimes | null = null;
  let cores = 0;
  for (const line of text.split('\n')) {
    if (line.startsWith('cpu ')) {
      const fields = line.slice(4).trim().split(/\s+/).map(uint);
      if (fields.length < 5 || fields.some((f) => f === null)) return null;
      const n = fields as number[];
      cpu = { idle: n[3] + n[4], total: n.reduce((a, b) => a + b, 0) };
    } else if (/^cpu\d+ /.test(line)) {
      cores += 1;
    }
  }
  return cpu === null || cores === 0 ? null : { cpu, cores };
}

/** `/proc/meminfo`, in bytes (the file counts in kB). */
export function parseMeminfo(text: string): MemInfo | null {
  const kb = (key: string) => colonLine(text, key, ' kB');
  const memTotal = kb('MemTotal');
  const memAvailable = kb('MemAvailable');
  const swapTotal = kb('SwapTotal');
  const swapFree = kb('SwapFree');
  if (
    memTotal === null ||
    memAvailable === null ||
    swapTotal === null ||
    swapFree === null
  ) {
    return null;
  }
  return {
    memTotal: memTotal * 1024,
    memAvailable: memAvailable * 1024,
    swapTotal: swapTotal * 1024,
    swapFree: swapFree * 1024,
  };
}

/** `/proc/loadavg`: the 1, 5 and 15 minute load averages. */
export function parseLoadavg(text: string): [number, number, number] | null {
  const parts = text.trim().split(/\s+/);
  const l = [decimal(parts[0]), decimal(parts[1]), decimal(parts[2])];
  if (l.some((x) => x === null)) return null;
  return l as [number, number, number];
}

/** `/proc/uptime`: seconds since boot. */
export function parseUptime(text: string): number | null {
  return decimal(text.trim().split(/\s+/)[0]);
}

/** A cgroup file holding one number (`memory.current`, `pids.current`). */
export function parseCgroupNumber(text: string): number | null {
  return uint(text.trim());
}

/**
 * A cgroup limit (`memory.max`, `pids.max`): a number, null for `max` (no
 * limit), undefined when the text is neither.
 */
export function parseCgroupLimit(text: string): number | null | undefined {
  const t = text.trim();
  if (t === 'max') return null;
  const n = uint(t);
  return n === null ? undefined : n;
}

/** `memory.stat`: bytes of file cache the kernel can drop (`inactive_file`). */
export function parseInactiveFile(text: string): number | null {
  return statLine(text, 'inactive_file');
}

/** `cpu.stat`: microseconds of CPU the cgroup has used (`usage_usec`). */
export function parseCpuUsageUsec(text: string): number | null {
  return statLine(text, 'usage_usec');
}

const USER_DATA_DIR = '--user-data-dir=';
/**
 * The gateway names its profile folders `session-<uuid>`. Anything else
 * (a folder named after a phone number or a person, or any program's
 * `--user-data-dir=` pointing there) never becomes a session id.
 */
const SESSION_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `/proc/<pid>/cmdline` -> the gateway session id, when the process is one
 * of a gateway browser's: an argument `--user-data-dir=<dir>/session-<id>`
 * (a trailing `/` allowed) with `<id>` a uuid. Chrome rewrites its
 * command line as one space-joined string, other programs separate
 * arguments with NUL, so both separate. Returns the id and nothing else of
 * the command line.
 */
export function parseSessionId(
  cmdline: string,
  gatewayDir: string
): string | null {
  const dir = gatewayDir.replace(/\/+$/, '');
  const prefix = `${USER_DATA_DIR}${dir}/session-`;
  for (const arg of cmdline.split(/[\0 ]+/)) {
    if (!arg.startsWith(prefix)) continue;
    let id = arg.slice(prefix.length);
    if (id.endsWith('/')) id = id.slice(0, -1);
    if (SESSION_ID_RE.test(id)) return id;
  }
  return null;
}

/** `/proc/<pid>/smaps_rollup`: the process's proportional share, bytes. */
export function parsePssBytes(text: string): number | null {
  const kb = colonLine(text, 'Pss', ' kB');
  return kb === null ? null : kb * 1024;
}

/** `/proc/<pid>/status`: the process's thread count. */
export function parseThreads(text: string): number | null {
  return colonLine(text, 'Threads', '');
}

/**
 * `/proc/<pid>/stat`: utime + stime, in clock ticks. Field 2 is `(comm)`,
 * which can itself hold spaces and parentheses, so the fields are counted
 * from after the LAST `)`: there the state is field 3, utime 14, stime 15.
 */
export function parseStatTicks(text: string): number | null {
  const close = text.lastIndexOf(')');
  if (close < 0) return null;
  const fields = text
    .slice(close + 1)
    .trim()
    .split(/\s+/);
  const utime = uint(fields[14 - 3]);
  const stime = uint(fields[15 - 3]);
  return utime === null || stime === null ? null : utime + stime;
}

/** `/proc/<pid>/cgroup`: the cgroup v2 path (the `0::` line). */
export function parseCgroupPath(text: string): string | null {
  for (const line of text.split('\n')) {
    if (line.startsWith('0::')) {
      const path = line.slice(3).trim();
      return path.startsWith('/') ? path : null;
    }
  }
  return null;
}

const DOCKER_SCOPE_RE = /^docker-([0-9a-f]{64})\.scope$/;

/** A `docker-<64 hex>.scope` directory name -> the container id. */
export function containerIdFromScope(name: string): string | null {
  const m = DOCKER_SCOPE_RE.exec(name);
  return m ? m[1] : null;
}

/** A cgroup path ending in `docker-<64 hex>.scope` -> the container id. */
export function containerIdFromCgroup(path: string): string | null {
  return containerIdFromScope(path.slice(path.lastIndexOf('/') + 1));
}

/**
 * Docker's `config.v2.json` -> the container's name (`Name` without its
 * leading `/`), only when it is a valid name.
 */
export function parseContainerName(json: string): string | null {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const value = (raw as Record<string, unknown>).Name;
  if (typeof value !== 'string') return null;
  const n = value.startsWith('/') ? value.slice(1) : value;
  return NAME_RE.test(n) ? n : null;
}
