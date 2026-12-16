/**
 * The banner about a person's own cases in Returned to RO (migration
 * 444): what the database answers, and an admin's own words. Pure.
 */
import type { BannerCase } from './to-submit';

/** `returned_cases_banner()`: the caller's own cases. */
export interface ReturnedBannerData {
  /** An admin's words; null: the built-in ones. */
  text: string | null;
  cases: BannerCase[];
}

/** `staff_alert_returned_get()`. */
export interface ReturnedPage {
  enabled: boolean;
  banner_text: string | null;
  /** Who has such cases now. */
  people: Array<{ user_id: string; full_name: string | null; cases: number }>;
  /** Such cases whose agent has no active login: nobody sees a banner. */
  unseen: number;
}

/** 444's CHECK. */
export const RETURNED_TEXT_MAX = 300;

/** Why a text cannot be saved, or null. A blank one means the built-in. */
export function returnedTextProblem(
  text: string
):
  { problem: 'too_long' } | { problem: 'unknown'; placeholder: string } | null {
  const own = text.trim();
  if (own.length > RETURNED_TEXT_MAX) return { problem: 'too_long' };
  for (const [, key] of own.matchAll(/\{([a-z_]+)\}/gi))
    if (key !== 'count') return { problem: 'unknown', placeholder: key };
  return null;
}
