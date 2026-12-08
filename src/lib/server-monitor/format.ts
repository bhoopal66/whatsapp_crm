/**
 * Pure helpers for Settings → Server monitor: sizes, shares, warning
 * levels, the gateway's room for more numbers and the friendly names of
 * the services and volumes the collector reports. No React, no I/O: the
 * panel formats every number through next-intl and translates the keys
 * returned here.
 */
import type { HostSample, ServiceSample } from './snapshot';
import type { MonitorGatewayView, MonitorNumber } from './view-types';

const MB = 1024 ** 2;
const GB = 1024 ** 3;
const TB = 1024 ** 4;

export type ByteUnit = 'MB' | 'GB' | 'TB';

/** One decimal under 10, none from 10 up. */
function roundSize(v: number): number {
  return v < 10 ? Math.round(v * 10) / 10 : Math.round(v);
}

/**
 * Bytes as a value and a binary unit (1 GB = 1024³ bytes). A value that
 * rounds up to 1024 of a unit moves to the next one, so 1023.9 MB reads
 * as 1 GB, not 1024 MB.
 */
export function formatBytes(n: number): { value: number; unit: ByteUnit } {
  const bytes = Math.max(0, n);
  const units: [ByteUnit, number][] = [
    ['MB', MB],
    ['GB', GB],
    ['TB', TB],
  ];
  let i = bytes >= TB ? 2 : bytes >= GB ? 1 : 0;
  let value = roundSize(bytes / units[i][1]);
  if (value >= 1024 && i < 2) {
    i += 1;
    value = roundSize(bytes / units[i][1]);
  }
  return { value, unit: units[i][0] };
}

/** Share of `total` in use, 0 to 100; 0 for an empty or unknown total. */
export function usedPct(total: number, free: number): number {
  if (!(total > 0)) return 0;
  return Math.min(100, Math.max(0, ((total - free) / total) * 100));
}

/** Bytes of memory in use: what programs can no longer take. */
export function memUsed(host: HostSample): number {
  return Math.max(0, host.memTotal - host.memAvailable);
}

export type Level = 'ok' | 'warning' | 'critical';

/** Under 2 GB free, Chrome drops the saved logins of linked numbers. */
const VOLUME_WARN_FREE = 10 * GB;
const VOLUME_CRIT_FREE = 4 * GB;

/**
 * How worrying a figure is.
 * - `cpu`, `memory`: a share in use, 0 to 100.
 * - `volume`: total and free bytes.
 * - `limit`: a figure against its limit (gateway memory or tasks).
 */
export function level(kind: 'cpu' | 'memory', pct: number): Level;
export function level(kind: 'volume', total: number, free: number): Level;
export function level(kind: 'limit', used: number, limit: number): Level;
export function level(
  kind: 'cpu' | 'memory' | 'volume' | 'limit',
  a: number,
  b?: number
): Level {
  if (kind === 'cpu' || kind === 'memory') {
    return a >= 95 ? 'critical' : a >= 85 ? 'warning' : 'ok';
  }
  if (kind === 'volume') {
    const free = b ?? 0;
    const used = usedPct(a, free);
    if (free < VOLUME_CRIT_FREE || used >= 97) return 'critical';
    if (free < VOLUME_WARN_FREE || used >= 90) return 'warning';
    return 'ok';
  }
  const limit = b ?? 0;
  if (!(limit > 0)) return 'ok';
  const pct = (a / limit) * 100;
  return pct >= 92 ? 'critical' : pct >= 80 ? 'warning' : 'ok';
}

/**
 * About how many more numbers the gateway's limits leave room for, from
 * the average memory and tasks of the numbers running now. Only limits
 * the service has count. null when no number runs or the service has no
 * limit to measure against; never negative.
 */
export function gatewayHeadroom(
  gateway: MonitorGatewayView,
  service: ServiceSample | null | undefined
): number | null {
  if (!service) return null;
  const running = gateway.numbers.filter((n) => n.running);
  if (running.length === 0) return null;

  const fits: number[] = [];
  if (service.memLimit !== null) {
    const avgMem =
      running.reduce((sum, n) => sum + (n.mem ?? 0), 0) / running.length;
    if (avgMem > 0) fits.push((service.memLimit - service.mem) / avgMem);
  }
  if (service.tasksLimit !== null && service.tasks !== null) {
    const avgTasks =
      running.reduce((sum, n) => sum + (n.tasks ?? 0), 0) / running.length;
    if (avgTasks > 0) {
      fits.push((service.tasksLimit - service.tasks) / avgTasks);
    }
  }
  if (fits.length === 0) return null;
  return Math.max(0, Math.floor(Math.min(...fits)));
}

const SERVICE_LABELS = {
  'supabase-db': 'database',
  'openwa-api': 'gateway',
  'supabase-storage': 'storage',
  'realtime-dev.supabase-realtime': 'realtime',
  'supabase-auth': 'auth',
  'supabase-rest': 'rest',
  'supabase-envoy': 'apiGateway',
  'supabase-kong': 'apiGateway',
  'supabase-pooler': 'pooler',
  'supabase-studio': 'studio',
  'supabase-meta': 'meta',
  'supabase-imgproxy': 'imgproxy',
  'supabase-edge-functions': 'edgeFunctions',
  'wacrm.service': 'app',
  'wacrm-customer-docs.service': 'docCopier',
  'nginx.service': 'webServer',
} as const;

export type ServiceLabelKey =
  `serviceNames.${(typeof SERVICE_LABELS)[keyof typeof SERVICE_LABELS]}`;

/** The translation key of a known service's friendly name, else null. */
export function serviceLabelKey(key: string): ServiceLabelKey | null {
  return Object.hasOwn(SERVICE_LABELS, key)
    ? `serviceNames.${SERVICE_LABELS[key as keyof typeof SERVICE_LABELS]}`
    : null;
}

const VOLUME_LABELS = ['system', 'files', 'nas', 'backup'] as const;

export type VolumeLabelKey = `volumeNames.${(typeof VOLUME_LABELS)[number]}`;

/** The translation key of a known volume's name, else null. */
export function volumeLabelKey(key: string): VolumeLabelKey | null {
  return (VOLUME_LABELS as readonly string[]).includes(key)
    ? (`volumeNames.${key}` as VolumeLabelKey)
    : null;
}

/** Running numbers first, heaviest first; then the rest by label. */
export function sortNumbers(
  numbers: readonly MonitorNumber[]
): MonitorNumber[] {
  return [...numbers].sort((a, b) => {
    if (a.running !== b.running) return a.running ? -1 : 1;
    if (a.running) {
      const byMem = (b.mem ?? 0) - (a.mem ?? 0);
      if (byMem !== 0) return byMem;
    }
    return a.label.localeCompare(b.label);
  });
}

/**
 * Whether a number's browser runs, and whether its not running is worth
 * noticing: a number saved as linked (`connected`) should be running.
 */
export function numberRunState(
  n: Pick<MonitorNumber, 'status' | 'running'>
): 'running' | 'linkedNotRunning' | 'notRunning' {
  if (n.running) return 'running';
  return n.status === 'connected' ? 'linkedNotRunning' : 'notRunning';
}

export function formatUptime(seconds: number): {
  days: number;
  hours: number;
  minutes: number;
} {
  const s = Math.max(0, Math.floor(seconds));
  return {
    days: Math.floor(s / 86_400),
    hours: Math.floor((s % 86_400) / 3_600),
    minutes: Math.floor((s % 3_600) / 60),
  };
}

/**
 * A service's or number's CPU as a share of the whole server, from the
 * collector's percent of ONE core, ready to format as a percent:
 * - `{ value: 0, digits: 0 }` for zero ("0%");
 * - `'tiny'` for a non-zero share that rounds to 0.0 ("<0.1%");
 * - one decimal under 10 ("1.8%"), whole numbers from 10 up ("42%").
 * null when the server reports no cores.
 */
export function serverCpuShare(
  cpuPctOfCore: number,
  cores: number
): { value: number; digits: 0 | 1 } | 'tiny' | null {
  if (!(cores > 0)) return null;
  const share = Math.max(0, cpuPctOfCore) / cores;
  if (share === 0) return { value: 0, digits: 0 };
  const tenths = Math.round(share * 10) / 10;
  if (tenths === 0) return 'tiny';
  if (tenths < 10) return { value: tenths, digits: 1 };
  return { value: Math.round(share), digits: 0 };
}

/**
 * The uptime tile's short headline as a message key and its values, so
 * it fits a half-width tile on a phone: "2 d 4 h" from one day up,
 * "3 h 36 min" from one hour, "12 min" under an hour.
 */
export function uptimeShort(
  seconds: number
):
  | { key: 'uptimeDays'; values: { days: number; hours: number } }
  | { key: 'uptimeHours'; values: { hours: number; minutes: number } }
  | { key: 'uptimeMinutes'; values: { minutes: number } } {
  const { days, hours, minutes } = formatUptime(seconds);
  if (days > 0) return { key: 'uptimeDays', values: { days, hours } };
  if (hours > 0) return { key: 'uptimeHours', values: { hours, minutes } };
  return { key: 'uptimeMinutes', values: { minutes } };
}

/**
 * A time axis's ticks between `from` and `to` (ms): the round hours of
 * the local clock that are a multiple of `everyHours` (6 → 00:00, 06:00,
 * 12:00, 18:00). Steps an hour at a time in ms, so a daylight-saving
 * change cannot loop or drift.
 */
export function roundHourTicks(
  from: number,
  to: number,
  everyHours = 6
): number[] {
  const HOUR = 3_600_000;
  if (!(to >= from) || !(everyHours >= 1)) return [];
  const start = new Date(from);
  start.setMinutes(0, 0, 0);
  const ticks: number[] = [];
  for (let at = start.getTime(); at <= to; at += HOUR) {
    const d = new Date(at);
    if (at >= from && d.getMinutes() === 0 && d.getHours() % everyHours === 0) {
      ticks.push(at);
    }
  }
  return ticks;
}

/** Average and highest of a series, for a chart's spoken summary. */
export function seriesSummary(
  values: readonly number[]
): { avg: number; max: number } | null {
  if (values.length === 0) return null;
  return {
    avg: values.reduce((sum, v) => sum + v, 0) / values.length,
    max: Math.max(...values),
  };
}

/**
 * How far the per-number figures lag behind the snapshot, when that is
 * more than three rounds (at least a minute each): the collector holds
 * that pass back and the card must say its figures are old. Null when
 * they are current enough, absent, or the difference makes no sense.
 */
export function numbersBehindMs(view: {
  at: number;
  intervalMs: number;
  gateway: { measuredAt: number } | null;
}): number | null {
  if (!view.gateway) return null;
  const behind = view.at - view.gateway.measuredAt;
  if (!Number.isFinite(behind) || behind < 0) return null;
  return behind > 3 * Math.max(60_000, view.intervalMs) ? behind : null;
}
