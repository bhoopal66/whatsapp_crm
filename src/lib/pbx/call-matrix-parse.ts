// pbx_call_matrix's answer (migration 340), read defensively: a figure
// that is no figure counts nothing, a row that is no row is left out.

import type {
  CallMatrix,
  CallMatrixCell,
  CallMatrixFigures,
  CallMatrixPerson,
  CallMatrixRange,
  CallMatrixTeam,
} from './call-matrix';

const object = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** A count: a whole number, 0 for anything missing, negative or bad. */
const count = (v: unknown): number => {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n > 0
    ? Math.floor(n)
    : 0;
};

const text = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() ? v.trim() : null;

/** Postgres' timestamp text as ISO, or null. */
function instant(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const at = new Date(v);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

function figures(value: unknown): CallMatrixFigures {
  const r = object(value) ?? {};
  return {
    made: count(r.made),
    connected: count(r.connected),
    inbound: count(r.inbound),
    answered: count(r.answered),
    missed: count(r.missed),
    talkSeconds: count(r.talk_seconds),
    talkCalls: count(r.talk_calls),
    longestSeconds: count(r.longest_seconds),
    uniqueNumbers: count(r.unique_numbers),
    firstAt: instant(r.first_at),
    lastAt: instant(r.last_at),
  };
}

function team(value: unknown): CallMatrixTeam | null {
  const r = object(value);
  const id = text(r?.id);
  if (!r || !id) return null;
  return {
    id,
    name: text(r.name) ?? '',
    leaderUserId: text(r.leader_user_id),
    leaderName: text(r.leader_name),
  };
}

function person(value: unknown): CallMatrixPerson | null {
  const r = object(value);
  const userId = text(r?.user_id);
  if (!r || !userId) return null;
  return {
    userId,
    name: text(r.name),
    extension: text(r.extension),
    teamId: text(r.team_id),
    left: r.left === true,
    figures: figures(r.figures),
    previous: figures(r.previous),
  };
}

/**
 * A leader is in none of the teams, as a rule: their own calls belong
 * with the team they lead. With several there is no telling which.
 */
function withLeaders(
  people: CallMatrixPerson[],
  teams: CallMatrixTeam[]
): CallMatrixPerson[] {
  const led = new Map<string, string | null>();
  for (const t of teams)
    if (t.leaderUserId)
      led.set(t.leaderUserId, led.has(t.leaderUserId) ? null : t.id);
  return people.map((p) =>
    p.teamId || p.left ? p : { ...p, teamId: led.get(p.userId) ?? null }
  );
}

/** A whole number from `min` up to, not including, `end`. */
const isIndex = (v: unknown, min: number, end: number): v is number =>
  Number.isInteger(v) && (v as number) >= min && (v as number) < end;

/** Null when the answer is not an object at all. */
export function parseCallMatrix(
  data: unknown,
  range: CallMatrixRange
): CallMatrix | null {
  const root = object(data);
  if (!root) return null;
  const scope =
    root.scope === 'workspace' || root.scope === 'team' ? root.scope : 'self';

  const rows = list(root.people);
  const people: CallMatrixPerson[] = [];
  // Where each row of the answer went in `people`: the cells name rows.
  const places = rows.map((row) => {
    const p = person(row);
    return p ? people.push(p) - 1 : null;
  });

  const cells: CallMatrixCell[] = [];
  for (const cell of list(root.cells)) {
    if (!Array.isArray(cell)) continue;
    const [row, d, hour, made, connected, inbound, answered, missed, talk] =
      cell as unknown[];
    if (!isIndex(row, -1, rows.length)) continue;
    const p = row === -1 ? -1 : places[row];
    if (p === null) continue;
    if (!isIndex(d, 0, range.days.length)) continue;
    let h: number | null = null;
    if (range.bucket === 'hour') {
      if (!isIndex(hour, 0, 24)) continue;
      h = hour;
    }
    cells.push({
      p,
      d,
      h,
      made: count(made),
      connected: count(connected),
      inbound: count(inbound),
      answered: count(answered),
      missed: count(missed),
      talkSeconds: count(talk),
    });
  }

  const unassigned = object(root.unassigned);
  const teams = list(root.teams)
    .map(team)
    .filter((t) => t !== null);
  return {
    scope,
    range,
    teams,
    people: withLeaders(people, teams),
    unassigned:
      scope === 'workspace' && unassigned
        ? {
            figures: figures(unassigned.figures),
            previous: figures(unassigned.previous),
          }
        : null,
    cells,
  };
}
