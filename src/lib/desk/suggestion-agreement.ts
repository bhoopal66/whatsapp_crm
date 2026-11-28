/**
 * How often the desk's suggested case matched what the sorter finally
 * did (migration 341). The suggest route records a suggestion shown; the
 * tray file and dismiss routes then record the outcome, which SQL reads
 * from the tray item itself (same case | different case | new case |
 * rejected), never from the caller.
 *
 * Both records are BEST-EFFORT: they never throw, so a failed record
 * never blocks filing, dismissing or showing the suggestion. Nothing here
 * files, pre-selects or calls a model.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { DeskRefusedError, DeskStoreError, DESK_REFUSALS } from './store';
import type { DeskRefusal } from './store';

type Db = Pick<SupabaseClient, 'rpc'>;

export interface SuggestionAgreement {
  since: string;
  until: string;
  shown: number;
  sameCase: number;
  differentCase: number;
  newCase: number;
  rejected: number;
}

async function quietly(
  what: string,
  run: () => PromiseLike<{ error: unknown }>
): Promise<void> {
  try {
    const { error } = await run();
    if (error) console.warn(`[desk] ${what} not recorded`);
  } catch {
    console.warn(`[desk] ${what} not recorded`);
  }
}

/** Records a suggestion shown for an open tray item. Never throws. */
export function recordSuggestionShown(
  db: Db,
  actor: string,
  account: string,
  trayId: string,
  caseId: string
): Promise<void> {
  return quietly('suggestion', () =>
    db.rpc('desk_suggestion_shown', {
      p_actor: actor,
      p_account: account,
      p_tray: trayId,
      p_case: caseId,
    })
  );
}

/** Records what the sorter did with a tray item. Never throws. */
export function recordSuggestionOutcome(
  db: Db,
  actor: string,
  account: string,
  trayId: string
): Promise<void> {
  return quietly('suggestion outcome', () =>
    db.rpc('desk_suggestion_outcome', {
      p_actor: actor,
      p_account: account,
      p_tray: trayId,
    })
  );
}

/** Decided suggestions in the window. */
export function decidedCount(a: SuggestionAgreement): number {
  return a.sameCase + a.differentCase + a.newCase + a.rejected;
}

/**
 * The share of decided suggestions filed on the suggested case, 0..1;
 * null when none was decided (shown as no figure, never as 0%).
 */
export function agreementShare(a: SuggestionAgreement): number | null {
  const decided = decidedCount(a);
  return decided === 0 ? null : a.sameCase / decided;
}

const num = (v: unknown): number =>
  typeof v === 'number' ? v : Number(v ?? 0) || 0;

/** The last 7 days' figure; owners and admins only (SQL refuses others). */
export async function readSuggestionAgreement(
  db: Db,
  actor: string,
  account: string
): Promise<SuggestionAgreement> {
  const { data, error } = await db.rpc('desk_suggestion_agreement', {
    p_actor: actor,
    p_account: account,
  });
  if (error) {
    const e = error as { hint?: unknown; code?: string };
    if (
      typeof e.hint === 'string' &&
      (DESK_REFUSALS as readonly string[]).includes(e.hint)
    )
      throw new DeskRefusedError(e.hint as DeskRefusal);
    throw new DeskStoreError('desk_suggestion_agreement', e.code ?? null);
  }
  const r = (data ?? {}) as Record<string, unknown>;
  return {
    since: String(r.since ?? ''),
    until: String(r.until ?? ''),
    shown: num(r.shown),
    sameCase: num(r.same_case),
    differentCase: num(r.different_case),
    newCase: num(r.new_case),
    rejected: num(r.rejected),
  };
}
