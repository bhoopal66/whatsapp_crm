/**
 * Turns a snapshot into the answer of GET /api/server-monitor. Pure.
 *
 * The snapshot knows the gateway's browsers by the gateway's session id.
 * The caller is shown their workspace's own numbers instead: each OpenWA
 * number row they may list, running or not, with its browser's figures.
 * A browser that matches none of those rows (another workspace's number,
 * or one the caller cannot list) is only counted, with its memory, under
 * `others`. No gateway session id leaves this function.
 */
import type { MonitorSnapshot } from './snapshot';
import type {
  MonitorGatewayView,
  MonitorNumber,
  ServerMonitorView,
} from './view-types';

/** The columns the route selects from `whatsapp_config`: never a token. */
export const NUMBER_COLUMNS =
  'id, label, phone_number_id, is_personal, user_id, status';

/** One OpenWA number row, as selected with `NUMBER_COLUMNS`. */
export interface NumberRow {
  id: string;
  label: string | null;
  /** The gateway session id, for an OpenWA number (migration 144). */
  phone_number_id: string | null;
  is_personal: boolean | null;
  user_id: string | null;
  status: string | null;
}

/** A snapshot is old once the collector has missed this many rounds... */
const STALE_ROUNDS = 3;
/** ...and never before this long, whatever its pace. */
export const STALE_FLOOR_MS = 90_000;

const LABEL_MAX = 120;
const STATUS_MAX = 32;

function gatewayView(
  snapshot: MonitorSnapshot,
  rows: readonly NumberRow[]
): MonitorGatewayView | null {
  const gateway = snapshot.gateway;
  if (gateway === null && rows.length === 0) return null;

  const sessions = new Map(
    (gateway?.sessions ?? []).map((s) => [s.id.toLowerCase(), s])
  );
  const matched = new Set<string>();
  const numbers: MonitorNumber[] = rows.map((row) => {
    const sessionId = row.phone_number_id?.toLowerCase() ?? '';
    const session = sessions.get(sessionId);
    if (session) matched.add(sessionId);
    const personal = row.is_personal === true;
    return {
      configId: row.id,
      label: (row.label ?? '').trim().slice(0, LABEL_MAX),
      personal,
      ownerUserId: personal ? row.user_id : null,
      status: (row.status ?? 'disconnected').slice(0, STATUS_MAX),
      running: !!session,
      mem: session ? session.mem : null,
      procs: session ? session.procs : null,
      tasks: session ? session.tasks : null,
      cpuPct: session ? session.cpuPct : null,
    };
  });

  const others = { count: 0, mem: 0 };
  for (const [id, session] of sessions) {
    if (matched.has(id)) continue;
    others.count += 1;
    others.mem += session.mem;
  }

  return {
    measuredAt: gateway?.at ?? snapshot.at,
    service: gateway?.service ?? null,
    numbers,
    others,
    otherMem: gateway?.otherMem ?? 0,
  };
}

/** The route's answer for `snapshot`, seen at `now` by someone who may list `rows`. */
export function buildView(
  snapshot: MonitorSnapshot,
  rows: readonly NumberRow[],
  now: number
): ServerMonitorView {
  const ageMs = Math.max(0, now - snapshot.at);
  return {
    at: snapshot.at,
    ageMs,
    stale: ageMs > Math.max(STALE_ROUNDS * snapshot.intervalMs, STALE_FLOOR_MS),
    intervalMs: snapshot.intervalMs,
    host: snapshot.host,
    volumes: snapshot.volumes,
    services: snapshot.services,
    gateway: gatewayView(snapshot, rows),
    history: snapshot.history,
  };
}
