/**
 * Is this database missing a migration? Asks `schema_markers_present`
 * (462) whether each file's marker (`markers.ts`, committed in
 * `expected-markers.json`) exists, and names the files whose marker does
 * not. Service role: the function reads the catalogue only, and no client
 * may call it.
 *
 * Until 462 itself is applied the question cannot be asked; that reads as
 * `no_check`, which every caller treats as behind.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import expected from './expected-markers.json';
import type { SchemaMarker } from './markers';

export type SchemaState = 'ok' | 'behind' | 'no_check' | 'error';

export interface SchemaStatus {
  state: SchemaState;
  /** Files whose marker the database does not have, oldest first. */
  missing: string[];
  /** How many files were checked, and how many have nothing to check. */
  checked: number;
  unchecked: number;
  /** The newest migration file this build knows. */
  latest: string;
  checkedAt: string;
}

const MARKERS = expected.markers as SchemaMarker[];
const UNCHECKED = expected.unchecked;
const CHECK_FILE = '462_schema_markers.sql';
const TIMEOUT_MS = 5_000;

export const LATEST_MIGRATION = [
  ...MARKERS.map((m) => m.file),
  ...UNCHECKED,
].sort()[MARKERS.length + UNCHECKED.length - 1];

/** The answers, in marker order, turned into a status. Pure. */
export function summarise(
  markers: ReadonlyArray<SchemaMarker>,
  answers: ReadonlyArray<boolean> | null,
  now: Date = new Date()
): SchemaStatus {
  const base = {
    checked: markers.length,
    unchecked: UNCHECKED.length,
    latest: LATEST_MIGRATION,
    checkedAt: now.toISOString(),
  };
  if (!answers || answers.length !== markers.length) {
    return { ...base, state: 'error', missing: [] };
  }
  const missing = markers
    .filter((_, i) => answers[i] !== true)
    .map((m) => m.file);
  return { ...base, state: missing.length ? 'behind' : 'ok', missing };
}

/** PostgREST / Postgres codes for "no such function". */
function isMissingFunction(error: { code?: string } | null): boolean {
  return error?.code === 'PGRST202' || error?.code === '42883';
}

export async function checkSchema(
  admin: SupabaseClient,
  markers: ReadonlyArray<SchemaMarker> = MARKERS
): Promise<SchemaStatus> {
  try {
    const { data, error } = await admin
      .rpc('schema_markers_present', {
        markers: markers.map(({ kind, schema, name, column }) =>
          column ? { kind, schema, name, column } : { kind, schema, name }
        ),
      })
      .abortSignal(AbortSignal.timeout(TIMEOUT_MS));
    if (isMissingFunction(error)) {
      return {
        ...summarise(markers, null),
        state: 'no_check',
        missing: [CHECK_FILE],
      };
    }
    if (error) {
      console.error(`[schema-check] failed: ${error.code ?? 'error'}`);
      return summarise(markers, null);
    }
    return summarise(markers, Array.isArray(data) ? (data as boolean[]) : null);
  } catch {
    console.error('[schema-check] threw');
    return summarise(markers, null);
  }
}

const CACHE_MS = 5 * 60_000;
/** An error or a missing 462 is kept only briefly: it may be a blip. */
const SHORT_CACHE_MS = 15_000;
let cached: { at: number; status: SchemaStatus } | null = null;
let inFlight: Promise<SchemaStatus> | null = null;

/**
 * The last answer for up to five minutes (15 seconds for `error` and
 * `no_check`), so an unauthenticated probe (/api/schemaz) cannot make this
 * instance read the catalogue on every request. Callers that arrive while
 * a check runs share it, `fresh` ones too. `fresh` asks again
 * (Settings -> Database's refresh).
 */
export async function cachedSchemaStatus(
  admin: SupabaseClient,
  { fresh = false, now = Date.now() } = {}
): Promise<SchemaStatus> {
  if (!fresh && cached) {
    const ttl =
      cached.status.state === 'ok' || cached.status.state === 'behind'
        ? CACHE_MS
        : SHORT_CACHE_MS;
    if (now - cached.at < ttl) return cached.status;
  }
  if (inFlight) return inFlight;
  const run = checkSchema(admin)
    .then((status) => {
      cached = { at: now, status };
      return status;
    })
    .finally(() => {
      if (inFlight === run) inFlight = null;
    });
  inFlight = run;
  return run;
}

export function resetSchemaCacheForTests(): void {
  cached = null;
  inFlight = null;
}
