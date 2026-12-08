/**
 * What GET /api/server-monitor answers: the snapshot's numbers, with the
 * gateway's sessions turned into the caller's own WhatsApp numbers. Types
 * only, shared by the route (`view.ts`) and the Settings panel.
 */
import type {
  HistoryPoint,
  HostSample,
  ServiceSample,
  VolumeSample,
} from './snapshot';

/**
 * `{ error }` bodies of the route, besides the usual 401 / 403:
 * - `not_available` (404): this server keeps the monitor to other
 *   workspaces, or to none (SERVER_MONITOR_ACCOUNT_IDS).
 * - `no_snapshot` (503): allowed, but the collector has written nothing
 *   the app accepts (not installed, not running, or an unreadable file).
 */
export type ServerMonitorError = 'not_available' | 'no_snapshot';

/** One of the workspace's OpenWA numbers, running on the gateway or not. */
export interface MonitorNumber {
  /** Our own row id (`whatsapp_config.id`), never the gateway's. */
  configId: string;
  label: string;
  /** A person's own number (migration 190). */
  personal: boolean;
  /** That person, for a personal number; null for a shared one. */
  ownerUserId: string | null;
  /** The row's saved status (`connected`, `disconnected`, ...). */
  status: string;
  /** A browser for it is running on the gateway right now. */
  running: boolean;
  /** Bytes; null when not running. */
  mem: number | null;
  procs: number | null;
  tasks: number | null;
  /** Percent of one core; null when not running or not yet measured. */
  cpuPct: number | null;
}

export interface MonitorGatewayView {
  /** When the browsers were measured (ms since 1970). */
  measuredAt: number;
  /** Key of the row in `services` the browsers run in, when listed. */
  service: string | null;
  /** Every OpenWA number of this workspace the caller may list. */
  numbers: MonitorNumber[];
  /** Browsers that belong to no number listed above: a count and bytes. */
  others: { count: number; mem: number };
  /** Bytes used by the gateway itself, outside every browser. */
  otherMem: number;
}

export interface ServerMonitorView {
  /** When the collector wrote the snapshot (ms since 1970). */
  at: number;
  /** The server's clock minus `at`, never negative. */
  ageMs: number;
  /** The collector has missed several rounds: the figures are old. */
  stale: boolean;
  intervalMs: number;
  host: HostSample;
  volumes: VolumeSample[];
  services: ServiceSample[];
  /** null: no gateway browser here and no OpenWA number in the workspace. */
  gateway: MonitorGatewayView | null;
  /** Oldest first: `[at, average CPU %, highest CPU %, memory in use %]`. */
  history: HistoryPoint[];
}
