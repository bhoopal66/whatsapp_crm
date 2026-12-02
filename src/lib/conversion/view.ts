/**
 * What the conversion-chance API answers and the chat card shows
 * (migration 387). Client-safe: types, the row parser and the band rule.
 */
import {
  BAND_HIGH_FROM,
  BAND_MEDIUM_FROM,
  CONVERSION_BANDS,
  FACTOR_CODES,
  type ConversionBand,
  type FactorCode,
} from './constants';

export type FactorKind = 'points' | 'floor' | 'cap';

/** One Taamul adjustment that applied, and what it changed. */
export interface ConversionFactor {
  code: FactorCode;
  kind: FactorKind;
  /** Points for `points`; the percent for a floor or cap. */
  value: number;
  /** What it moved the chance by, in points (0 when a floor/cap held). */
  applied: number;
  /** Days, for `quiet` and `unanswered`. */
  days?: number;
  /** Documents, for `documents`. */
  count?: number;
}

export interface ConversionTurn {
  /** 1-based position of the turn in the transcript sent. */
  turn: number;
  speaker: 'customer' | 'sales_rep';
  /** The model's probability after this turn, 0–1. */
  probability: number;
}

export interface ConversionScore {
  id: string;
  createdAt: string;
  requestedBy: { id: string; name: string | null } | null;
  /** The model's own estimate, 0–100. */
  modelPercent: number;
  /** After the Taamul adjustments, 0–100. */
  taamulPercent: number;
  band: ConversionBand;
  turns: ConversionTurn[];
  factors: ConversionFactor[];
  model: string;
}

export interface ConversionStatus {
  /** The workspace switch (conversion_settings). */
  enabled: boolean;
  /** CONVERSION_SERVER_URL and _TOKEN are set on this server. */
  configured: boolean;
  /** An OpenAI key the model can use is saved (and the AI switch is on). */
  openAiKey: boolean;
  /** A personal chat: never scored. */
  personal: boolean;
  /** HR or another department's chat: not scored. */
  notSales: boolean;
}

export interface ConversionView {
  status: ConversionStatus;
  latest: ConversionScore | null;
  /** Newest first, at most 10, `latest` included. */
  history: ConversionScore[];
}

export function bandOf(percent: number): ConversionBand {
  if (percent >= BAND_HIGH_FROM) return 'high';
  if (percent >= BAND_MEDIUM_FROM) return 'medium';
  return 'low';
}

const SPEAKERS = new Set(['customer', 'sales_rep']);
const KINDS = new Set<FactorKind>(['points', 'floor', 'cap']);

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function parseTurns(raw: unknown): ConversionTurn[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((t) => {
    if (!t || typeof t !== 'object') return [];
    const r = t as Record<string, unknown>;
    const turn = num(r.turn);
    const p = num(r.probability);
    if (turn === null || p === null || !SPEAKERS.has(String(r.speaker)))
      return [];
    return [
      {
        turn,
        speaker: r.speaker as ConversionTurn['speaker'],
        probability: Math.min(1, Math.max(0, p)),
      },
    ];
  });
}

function parseFactors(raw: unknown): ConversionFactor[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((f) => {
    if (!f || typeof f !== 'object') return [];
    const r = f as Record<string, unknown>;
    const value = num(r.value);
    const applied = num(r.applied);
    if (
      !(FACTOR_CODES as readonly string[]).includes(String(r.code)) ||
      !KINDS.has(r.kind as FactorKind) ||
      value === null ||
      applied === null
    )
      return [];
    const out: ConversionFactor = {
      code: r.code as FactorCode,
      kind: r.kind as FactorKind,
      value,
      applied,
    };
    const days = num(r.days);
    const count = num(r.count);
    if (days !== null) out.days = days;
    if (count !== null) out.count = count;
    return [out];
  });
}

/** A `conversation_conversion_scores` row as the card shows it; null when malformed. */
export function scoreFromRow(
  row: unknown,
  names: ReadonlyMap<string, string> = new Map()
): ConversionScore | null {
  if (!row || typeof row !== 'object') return null;
  const r = row as Record<string, unknown>;
  const modelP = num(r.model_p);
  const taamul = num(r.taamul_p);
  if (
    typeof r.id !== 'string' ||
    typeof r.created_at !== 'string' ||
    modelP === null ||
    taamul === null ||
    !(CONVERSION_BANDS as readonly string[]).includes(String(r.band))
  )
    return null;
  const by = typeof r.requested_by === 'string' ? r.requested_by : null;
  return {
    id: r.id,
    createdAt: r.created_at,
    requestedBy: by ? { id: by, name: names.get(by) ?? null } : null,
    modelPercent: Math.round(Math.min(1, Math.max(0, modelP)) * 100),
    taamulPercent: Math.round(taamul),
    band: r.band as ConversionBand,
    turns: parseTurns(r.turns),
    factors: parseFactors(r.factors),
    model: typeof r.model_version === 'string' ? r.model_version : '',
  };
}

/** The API's answer, checked (the card trusts nothing else). */
export function parseConversionView(raw: unknown): ConversionView | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const s = r.status as Record<string, unknown> | undefined;
  if (!s || typeof s !== 'object') return null;
  const flags = [
    'enabled',
    'configured',
    'openAiKey',
    'personal',
    'notSales',
  ] as const;
  if (!flags.every((k) => typeof s[k] === 'boolean')) return null;
  const parse = (x: unknown): ConversionScore | null => {
    if (!x || typeof x !== 'object') return null;
    const o = x as ConversionScore;
    return typeof o.id === 'string' &&
      typeof o.createdAt === 'string' &&
      num(o.modelPercent) !== null &&
      num(o.taamulPercent) !== null &&
      (CONVERSION_BANDS as readonly string[]).includes(o.band)
      ? {
          ...o,
          turns: parseTurns(o.turns),
          factors: parseFactors(o.factors),
        }
      : null;
  };
  const history = Array.isArray(r.history)
    ? r.history.flatMap((h) => {
        const p = parse(h);
        return p ? [p] : [];
      })
    : [];
  return {
    status: s as unknown as ConversionStatus,
    latest: parse(r.latest),
    history,
  };
}

/** Why the button is not offered, or null when it is. */
export type ConversionBlock =
  | 'personal'
  | 'not_sales'
  | 'disabled'
  | 'not_configured'
  | 'no_openai_key'
  | 'no_permission';

export function conversionBlock(
  status: ConversionStatus,
  canCheck: boolean
): ConversionBlock | null {
  if (status.personal) return 'personal';
  if (status.notSales) return 'not_sales';
  if (!status.enabled) return 'disabled';
  if (!status.configured) return 'not_configured';
  if (!status.openAiKey) return 'no_openai_key';
  if (!canCheck) return 'no_permission';
  return null;
}
