/**
 * Bank commission rates (migration 411): Taamul's commission as a
 * percentage of the financing amount, one rate per bank, set by owners
 * and admins in Settings -> Cases. Commercially sensitive: 411's RLS
 * lets only admins of the active account read or write
 * `case_bank_commission`, and the route checks the role first.
 *
 * Pure: the route and the settings screen both import it.
 */

/** 411's `rate_percent numeric(6,3)` with its 0..100 CHECK. */
export const RATE_MAX = 100;
const RATE_RE = /^\d{1,3}(\.\d{1,3})?$/;

export type RateResult =
  { ok: true; rate: number | null } | { ok: false; error: string };

export const RATE_ERROR =
  'ratePercent must be a number from 0 to 100 with at most 3 decimals, or null';

/**
 * A rate from a request body: null clears it; otherwise a finite number
 * in 0..100 with at most three decimals. A string is refused, so a
 * client never relies on our parsing of '1,5'.
 */
export function parseCommissionRate(value: unknown): RateResult {
  if (value === null) return { ok: true, rate: null };
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > RATE_MAX ||
    // String() of a float with more than 3 decimals (or an exponent) fails.
    !RATE_RE.test(String(value))
  )
    return { ok: false, error: RATE_ERROR };
  return { ok: true, rate: value };
}

/**
 * A stored rate as text ('1.5', '0'): PostgREST may hand numeric back as
 * a JSON number or a string. Anything else is null (no rate).
 */
export function rateText(value: unknown): string | null {
  if (typeof value === 'number')
    return Number.isFinite(value) && value >= 0 ? String(value) : null;
  if (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value)) return value;
  return null;
}

/**
 * The rate a person typed in the settings field: '' clears it (null);
 * anything parseCommissionRate refuses is undefined.
 */
export function rateFromInput(raw: string): number | null | undefined {
  const s = raw.trim();
  if (s === '') return null;
  if (!RATE_RE.test(s)) return undefined;
  const r = parseCommissionRate(Number(s));
  return r.ok ? r.rate : undefined;
}

/** A read or write that failed because 411 is not applied. */
export function isMissingTable(error: { code?: string } | null): boolean {
  return error?.code === '42P01' || error?.code === 'PGRST205';
}

export const NOT_MIGRATED =
  'Commission rates need migration 411 (411_bank_commission_rates.sql)';
