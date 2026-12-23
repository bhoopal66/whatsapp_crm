// ============================================================
// PATCH /api/v1/deals/{id}: the body, read and checked without I/O.
// The route then checks what needs the database (the stage is in the
// pipeline, the owner is staff here) before one guarded UPDATE.
//
// Only the fields given are written, like the deal form's edit
// (lib/pipelines/deal-edit.ts): a field left out keeps its value.
// ============================================================

import { DEAL_STATUSES, type DealStatus } from './deals';
import {
  LOST_NOTE_MAX,
  LOST_REASONS,
  NEXT_STEP_MAX,
  isLostReason,
  type LostReason,
} from '@/lib/pipelines/next-step';
import {
  FORECAST_CATEGORIES,
  isForecastCategory,
  type ForecastCategory,
} from '@/lib/pipelines/forecast';

export const DEAL_TITLE_MAX = 200;
export const DEAL_NOTES_MAX = 5000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// deals.value is NUMERIC(12,2): anything larger is Postgres 22003.
const MAX_VALUE = 9_999_999_999.99;
const FIELDS = [
  'title',
  'status',
  'pipeline_id',
  'stage_id',
  'value',
  'currency',
  'expected_close_date',
  'notes',
  'owner',
  'next_step',
  'next_step_due',
  'lost_reason',
  'lost_note',
  'forecast_category',
  'if_updated_at',
] as const;

export interface DealPatch {
  title?: string;
  status?: DealStatus;
  /** Moving to another pipeline needs its stage too. */
  pipeline_id?: string;
  stage_id?: string;
  value?: number;
  currency?: string;
  expected_close_date?: string | null;
  notes?: string | null;
  /** An auth user id, or null to leave the deal unassigned. */
  owner?: string | null;
  /** What happens next (461); null clears it and its due date. */
  next_step?: string | null;
  /** When the next step is due; needs a next step on the deal. */
  next_step_due?: string | null;
  /** Why the deal was lost; only with status lost (461). */
  lost_reason?: LostReason | null;
  lost_note?: string | null;
  /** The rep's forecast call (473), or null for none. */
  forecast_category?: ForecastCategory | null;
  /** Refuse (409) if the deal changed since this `updated_at`. */
  if_updated_at?: string;
}

export type ParsedPatch =
  { ok: true; patch: DealPatch } | { ok: false; message: string };

const isDate = (s: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

export function parseDealPatch(body: unknown): ParsedPatch {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return { ok: false, message: 'The body must be a JSON object' };
  const b = body as Record<string, unknown>;
  const unknown = Object.keys(b).filter(
    (k) => !(FIELDS as readonly string[]).includes(k)
  );
  if (unknown.length)
    return { ok: false, message: `Unknown field '${unknown[0]}'` };
  const patch: DealPatch = {};

  if ('title' in b) {
    const t = typeof b.title === 'string' ? b.title.trim() : '';
    if (!t || t.length > DEAL_TITLE_MAX)
      return {
        ok: false,
        message: `'title' must be text of 1 to ${DEAL_TITLE_MAX} characters`,
      };
    patch.title = t;
  }
  if ('status' in b) {
    if (!(DEAL_STATUSES as readonly unknown[]).includes(b.status))
      return { ok: false, message: "'status' must be open, won or lost" };
    patch.status = b.status as DealStatus;
  }
  for (const key of ['pipeline_id', 'stage_id'] as const) {
    if (key in b) {
      if (typeof b[key] !== 'string' || !UUID.test(b[key] as string))
        return { ok: false, message: `'${key}' must be a uuid` };
      patch[key] = b[key] as string;
    }
  }
  if (patch.pipeline_id && !patch.stage_id)
    return {
      ok: false,
      message: "Moving a deal to another pipeline needs its 'stage_id' too",
    };
  if ('value' in b) {
    const v = b.value;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > MAX_VALUE)
      return {
        ok: false,
        message: "'value' must be a number from 0 to 9999999999.99",
      };
    patch.value = Math.round(v * 100) / 100;
  }
  if ('currency' in b) {
    if (typeof b.currency !== 'string' || !/^[A-Z]{3}$/.test(b.currency))
      return {
        ok: false,
        message: "'currency' must be a 3-letter code such as AED",
      };
    patch.currency = b.currency;
  }
  if ('expected_close_date' in b) {
    const d = b.expected_close_date;
    if (d !== null && (typeof d !== 'string' || !isDate(d)))
      return {
        ok: false,
        message: "'expected_close_date' must be a date (YYYY-MM-DD) or null",
      };
    patch.expected_close_date = d as string | null;
  }
  if ('notes' in b) {
    const n = b.notes;
    if (n !== null && (typeof n !== 'string' || n.length > DEAL_NOTES_MAX))
      return {
        ok: false,
        message: `'notes' must be text of at most ${DEAL_NOTES_MAX} characters, or null`,
      };
    patch.notes = n === null ? null : (n as string).trim() || null;
  }
  if ('owner' in b) {
    const o = b.owner;
    if (o !== null && (typeof o !== 'string' || !UUID.test(o)))
      return { ok: false, message: "'owner' must be a user id or null" };
    patch.owner = o as string | null;
  }
  if ('next_step' in b) {
    const s = b.next_step;
    const t = typeof s === 'string' ? s.trim() : '';
    if (s !== null && (!t || t.length > NEXT_STEP_MAX))
      return {
        ok: false,
        message: `'next_step' must be text of 1 to ${NEXT_STEP_MAX} characters, or null`,
      };
    patch.next_step = s === null ? null : t;
    // A blank step takes its date with it (461 refuses a date alone).
    if (s === null) patch.next_step_due = null;
  }
  if ('next_step_due' in b) {
    const d = b.next_step_due;
    if (d !== null && (typeof d !== 'string' || !isDate(d)))
      return {
        ok: false,
        message: "'next_step_due' must be a date (YYYY-MM-DD) or null",
      };
    if (d !== null && patch.next_step === null)
      return {
        ok: false,
        message: "'next_step_due' needs a 'next_step'",
      };
    patch.next_step_due = d as string | null;
  }
  if ('lost_reason' in b) {
    const r = b.lost_reason;
    if (r !== null && !isLostReason(r))
      return {
        ok: false,
        message: `'lost_reason' must be one of ${LOST_REASONS.join(', ')}, or null`,
      };
    patch.lost_reason = r as LostReason | null;
  }
  if ('lost_note' in b) {
    const n = b.lost_note;
    const t = typeof n === 'string' ? n.trim() : '';
    if (n !== null && (typeof n !== 'string' || t.length > LOST_NOTE_MAX))
      return {
        ok: false,
        message: `'lost_note' must be text of at most ${LOST_NOTE_MAX} characters, or null`,
      };
    patch.lost_note = n === null ? null : t || null;
  }
  if ('forecast_category' in b) {
    const f = b.forecast_category;
    if (f !== null && !isForecastCategory(f))
      return {
        ok: false,
        message: `'forecast_category' must be one of ${FORECAST_CATEGORIES.join(', ')}, or null`,
      };
    patch.forecast_category = f as ForecastCategory | null;
  }
  // A loss reason belongs to a lost deal: with a status in the same
  // body, it must be lost (the route checks the deal's own status).
  if (
    (patch.lost_reason || patch.lost_note) &&
    patch.status !== undefined &&
    patch.status !== 'lost'
  )
    return {
      ok: false,
      message: "'lost_reason' and 'lost_note' need status lost",
    };
  if ('if_updated_at' in b) {
    const t = b.if_updated_at;
    if (typeof t !== 'string' || Number.isNaN(Date.parse(t)))
      return { ok: false, message: "'if_updated_at' must be a timestamp" };
    patch.if_updated_at = t;
  }
  const changes = Object.keys(patch).filter((k) => k !== 'if_updated_at');
  if (changes.length === 0) return { ok: false, message: 'Nothing to change' };
  return { ok: true, patch };
}

/** The column values to write, once the owner is a profile id. */
export function dealUpdateRow(
  patch: DealPatch,
  ownerProfileId: string | null | undefined
): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  for (const key of [
    'title',
    'status',
    'pipeline_id',
    'stage_id',
    'value',
    'currency',
    'expected_close_date',
    'notes',
    'next_step',
    'next_step_due',
    'lost_reason',
    'lost_note',
    'forecast_category',
  ] as const) {
    if (key in patch) row[key] = patch[key];
  }
  if ('owner' in patch) row.assigned_to = ownerProfileId ?? null;
  return row;
}

// ------------------------------------------------------------
// POST /api/v1/deals: the same field rules, plus the links and a title
// that must be there. The pipeline may be left out when the workspace
// has one; the stage defaults to the pipeline's first (the route).
// ------------------------------------------------------------

export interface DealCreate extends Omit<DealPatch, 'if_updated_at'> {
  title: string;
  contact_id?: string;
  conversation_id?: string;
}

export type ParsedCreate =
  { ok: true; create: DealCreate } | { ok: false; message: string };

export function parseDealCreate(body: unknown): ParsedCreate {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return { ok: false, message: 'The body must be a JSON object' };
  const {
    contact_id,
    conversation_id,
    idempotency_key: _key,
    if_updated_at,
    ...rest
  } = body as Record<string, unknown>;
  void _key; // read by the route from the header or this field
  if (if_updated_at !== undefined)
    return { ok: false, message: "Unknown field 'if_updated_at'" };
  if (typeof rest.title !== 'string' || !rest.title.trim())
    return { ok: false, message: "'title' is required" };
  // A new deal may name its pipeline alone: it starts at the first stage.
  const { pipeline_id, ...fields } = rest;
  if (
    pipeline_id !== undefined &&
    (typeof pipeline_id !== 'string' || !UUID.test(pipeline_id))
  )
    return { ok: false, message: "'pipeline_id' must be a uuid" };
  const parsed = parseDealPatch(fields);
  if (!parsed.ok) return parsed;
  const create: DealCreate = { ...parsed.patch, title: parsed.patch.title! };
  // A new deal starts open unless told otherwise, and with no step.
  if ((create.lost_reason || create.lost_note) && create.status !== 'lost')
    return {
      ok: false,
      message: "'lost_reason' and 'lost_note' need status lost",
    };
  if (create.next_step_due && !create.next_step)
    return { ok: false, message: "'next_step_due' needs a 'next_step'" };
  if (pipeline_id !== undefined) create.pipeline_id = pipeline_id as string;
  for (const [key, v] of [
    ['contact_id', contact_id],
    ['conversation_id', conversation_id],
  ] as const) {
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string' || !UUID.test(v))
      return { ok: false, message: `'${key}' must be a uuid` };
    create[key] = v;
  }
  return { ok: true, create };
}
