/**
 * The server monitor's snapshot: what the host collector
 * (`scripts/server-monitor.mjs`, its own root service) writes to one file
 * and the app reads back for Settings → Server monitor.
 *
 * The file is the whole interface between the two: the web app never reads
 * /proc, never runs a command and never talks to Docker. So this module is
 * the trust boundary. `parseSnapshot` copies the known fields into a fresh
 * object, one by one, after checking each: a number must be finite and in
 * range, a name must match `NAME_RE`, a list must fit its cap. Anything
 * else (a wrong type, an over-long list, an unknown version) refuses the
 * whole snapshot, and a field this module does not name never reaches the
 * API. Numbers and short names only: no command line, no path, no address.
 *
 * Loaded by plain Node with type stripping (the collector), so erasable
 * syntax only and no imports.
 */

export const SNAPSHOT_VERSION = 1;

/** The reader refuses a larger file without parsing it. */
export const SNAPSHOT_MAX_BYTES = 256 * 1024;

export const MAX_VOLUMES = 16;
export const MAX_SERVICES = 64;
export const MAX_SESSIONS = 256;
/** 24 hours of 5-minute points. */
export const MAX_HISTORY = 288;
export const HISTORY_STEP_MS = 5 * 60_000;

/**
 * A volume key, a service (container or unit) name, a gateway session id.
 * Docker names, systemd unit names and OpenWA session ids all fit.
 */
export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export interface HostSample {
  uptimeS: number;
  cores: number;
  /** Load average over 1, 5 and 15 minutes. */
  load: [number, number, number];
  /** Busy share of all cores over the last interval, 0 to 100. */
  cpuPct: number;
  /** Bytes. */
  memTotal: number;
  /** Bytes the kernel says programs can still take (MemAvailable). */
  memAvailable: number;
  swapTotal: number;
  swapFree: number;
}

/** `free` is what an ordinary program can still write, in bytes. */
export type VolumeSample =
  | { key: string; total: number; free: number }
  | { key: string; error: 'unavailable' };

export interface ServiceSample {
  /** The container's or unit's name. */
  key: string;
  kind: 'container' | 'unit';
  /** Bytes in use, without file cache the kernel can drop at once. */
  mem: number;
  /** Bytes; null when the service has no limit. */
  memLimit: number | null;
  /** Percent of ONE core over the last interval; null on a first sample. */
  cpuPct: number | null;
  /** Processes and threads together (the cgroup's task count). */
  tasks: number | null;
  tasksLimit: number | null;
}

export interface GatewaySessionSample {
  /** The gateway's session id: the browser profile folder `session-<id>`. */
  id: string;
  /** Bytes: each process's proportional share, summed over the browser. */
  mem: number;
  procs: number;
  tasks: number;
  /** Percent of one core since the previous measurement; null on the first. */
  cpuPct: number | null;
}

export interface GatewaySample {
  /** When the sessions were measured (ms since 1970): slower than `at`. */
  at: number;
  /** The listed service the browsers run in, when it is one. */
  service: string | null;
  sessions: GatewaySessionSample[];
  /** Bytes used by the gateway's own processes, outside every session. */
  otherMem: number;
}

/** `[at, average CPU %, highest CPU %, memory in use %]` over one step. */
export type HistoryPoint = [number, number, number, number];

export interface MonitorSnapshot {
  v: typeof SNAPSHOT_VERSION;
  /** When the file was written (ms since 1970). */
  at: number;
  /** The collector's sampling period. */
  intervalMs: number;
  host: HostSample;
  volumes: VolumeSample[];
  services: ServiceSample[];
  /** null when no gateway browser was found on this server. */
  gateway: GatewaySample | null;
  /** Oldest first. */
  history: HistoryPoint[];
}

const MAX_BYTES_VALUE = 2 ** 53;
/** 2020-01-01 and the year 5138: a number that can be a time at all. */
const MIN_AT = 1_577_836_800_000;
const MAX_AT = 100_000_000_000_000;

type Rec = Record<string, unknown>;

function isRec(v: unknown): v is Rec {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A finite number within `[min, max]`, else null. */
function num(v: unknown, min: number, max: number): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max
    ? v
    : null;
}

const bytes = (v: unknown) => num(v, 0, MAX_BYTES_VALUE);
const count = (v: unknown) => {
  const n = num(v, 0, 10_000_000);
  return n !== null && Number.isInteger(n) ? n : null;
};
const at = (v: unknown) => num(v, MIN_AT, MAX_AT);
/** Percent of one core: a service can keep many cores busy. */
const corePct = (v: unknown) => num(v, 0, 1_000_000);
const pct = (v: unknown) => num(v, 0, 100);
const name = (v: unknown) =>
  typeof v === 'string' && NAME_RE.test(v) ? v : null;

/** `null` stays null (no limit, first sample); anything else must pass. */
function orNull(
  v: unknown,
  check: (x: unknown) => number | null
): number | null | undefined {
  if (v === null) return null;
  const n = check(v);
  return n === null ? undefined : n;
}

function parseHost(v: unknown): HostSample | null {
  if (!isRec(v)) return null;
  const load = v.load;
  if (!Array.isArray(load) || load.length !== 3) return null;
  const l = load.map((x) => num(x, 0, 1_000_000));
  const out = {
    uptimeS: num(v.uptimeS, 0, 1e11),
    cores: count(v.cores),
    cpuPct: pct(v.cpuPct),
    memTotal: bytes(v.memTotal),
    memAvailable: bytes(v.memAvailable),
    swapTotal: bytes(v.swapTotal),
    swapFree: bytes(v.swapFree),
  };
  if (l.some((x) => x === null)) return null;
  if (Object.values(out).some((x) => x === null)) return null;
  const h = out as Record<keyof typeof out, number>;
  if (h.cores === 0) return null;
  // More free than there is: figures that cannot be.
  if (h.memAvailable > h.memTotal || h.swapFree > h.swapTotal) return null;
  return { ...h, load: l as [number, number, number] };
}

function parseVolume(v: unknown): VolumeSample | null {
  if (!isRec(v)) return null;
  const key = name(v.key);
  if (key === null) return null;
  if (v.error !== undefined) {
    return v.error === 'unavailable' ? { key, error: 'unavailable' } : null;
  }
  const total = bytes(v.total);
  const free = bytes(v.free);
  if (total === null || free === null || free > total) return null;
  return { key, total, free };
}

function parseService(v: unknown): ServiceSample | null {
  if (!isRec(v)) return null;
  const key = name(v.key);
  const kind = v.kind === 'container' || v.kind === 'unit' ? v.kind : null;
  const mem = bytes(v.mem);
  const memLimit = orNull(v.memLimit, bytes);
  const cpuPct = orNull(v.cpuPct, corePct);
  const tasks = orNull(v.tasks, count);
  const tasksLimit = orNull(v.tasksLimit, count);
  if (
    key === null ||
    kind === null ||
    mem === null ||
    memLimit === undefined ||
    cpuPct === undefined ||
    tasks === undefined ||
    tasksLimit === undefined
  ) {
    return null;
  }
  return { key, kind, mem, memLimit, cpuPct, tasks, tasksLimit };
}

function parseSession(v: unknown): GatewaySessionSample | null {
  if (!isRec(v)) return null;
  const id = name(v.id);
  const mem = bytes(v.mem);
  const procs = count(v.procs);
  const tasks = count(v.tasks);
  const cpuPct = orNull(v.cpuPct, corePct);
  if (
    id === null ||
    mem === null ||
    procs === null ||
    tasks === null ||
    cpuPct === undefined
  ) {
    return null;
  }
  return { id, mem, procs, tasks, cpuPct };
}

/** Every item must parse, the list must fit, and no key may repeat. */
function parseList<T>(
  v: unknown,
  max: number,
  parse: (x: unknown) => T | null,
  keyOf: (x: T) => string
): T[] | null {
  if (!Array.isArray(v) || v.length > max) return null;
  const out: T[] = [];
  const seen = new Set<string>();
  for (const item of v) {
    const parsed = parse(item);
    if (parsed === null) return null;
    const key = keyOf(parsed);
    if (seen.has(key)) return null;
    seen.add(key);
    out.push(parsed);
  }
  return out;
}

function parseGateway(v: unknown): GatewaySample | null | undefined {
  if (v === null) return null;
  if (!isRec(v)) return undefined;
  const when = at(v.at);
  const service = v.service === null ? null : name(v.service);
  const sessions = parseList(
    v.sessions,
    MAX_SESSIONS,
    parseSession,
    (s) => s.id
  );
  const otherMem = bytes(v.otherMem);
  if (
    when === null ||
    (service === null && v.service !== null) ||
    sessions === null ||
    otherMem === null
  ) {
    return undefined;
  }
  return { at: when, service, sessions, otherMem };
}

/**
 * One history point as the contract accepts it, else null. The collector
 * checks each point with this before keeping it: one refused point would
 * make every snapshot refused until it ages out of the history.
 */
export function parseHistoryPoint(p: unknown): HistoryPoint | null {
  if (!Array.isArray(p) || p.length !== 4) return null;
  const when = at(p[0]);
  const avg = pct(p[1]);
  const max = pct(p[2]);
  const mem = pct(p[3]);
  if (when === null || avg === null || max === null || mem === null) {
    return null;
  }
  return [when, avg, max, mem];
}

function parseHistory(v: unknown): HistoryPoint[] | null {
  if (!Array.isArray(v) || v.length > MAX_HISTORY) return null;
  const out: HistoryPoint[] = [];
  let last = 0;
  for (const p of v) {
    const point = parseHistoryPoint(p);
    if (point === null) return null;
    // Oldest first, strictly: a chart never draws backwards.
    if (point[0] <= last) return null;
    last = point[0];
    out.push(point);
  }
  return out;
}

/**
 * The snapshot a parsed JSON value holds, rebuilt from its known fields,
 * or null when anything about it is off. Never throws.
 */
export function parseSnapshot(raw: unknown): MonitorSnapshot | null {
  if (!isRec(raw) || raw.v !== SNAPSHOT_VERSION) return null;
  const when = at(raw.at);
  const intervalRaw = num(raw.intervalMs, 1000, 3_600_000);
  const intervalMs =
    intervalRaw !== null && Number.isInteger(intervalRaw) ? intervalRaw : null;
  const host = parseHost(raw.host);
  const volumes = parseList(
    raw.volumes,
    MAX_VOLUMES,
    parseVolume,
    (x) => x.key
  );
  const services = parseList(
    raw.services,
    MAX_SERVICES,
    parseService,
    (x) => `${x.kind}:${x.key}`
  );
  const gateway = parseGateway(raw.gateway);
  const history = parseHistory(raw.history);
  if (
    when === null ||
    intervalMs === null ||
    host === null ||
    volumes === null ||
    services === null ||
    gateway === undefined ||
    history === null
  ) {
    return null;
  }
  return {
    v: SNAPSHOT_VERSION,
    at: when,
    intervalMs,
    host,
    volumes,
    services,
    gateway,
    history,
  };
}
