/**
 * Conversion chance (migration 387, docs/conversion-chance.md): every
 * number the Taamul layer uses, in one place. `taamul.test.ts` pins the
 * table, and docs/conversion-chance.md repeats it for operators: change
 * one, change both.
 *
 * Client-safe: no imports, so the chat card can read the same values.
 */

/** The model version the sidecar reports (and the column's CHECK allows). */
export const CONVERSION_MODEL_VERSION = 'deepmost-0.5.2';

/** Turns sent to the model: the chat's last N, oldest first. */
export const CONVERSION_MAX_TURNS = 60;
/** The sidecar refuses a longer message; ours are clipped to it. */
export const CONVERSION_MAX_MESSAGE_CHARS = 4000;
/**
 * Arabic turns translated afresh per check (a cached translation costs
 * nothing and does not count). Beyond this, a turn goes in Arabic: the
 * embedding model reads Arabic, only less well than the PPO's training
 * English.
 */
export const CONVERSION_MAX_FRESH_TRANSLATIONS = 30;
/** Fresh translations at once. */
export const CONVERSION_TRANSLATE_CONCURRENCY = 4;

/** Days without a customer message that count as gone quiet. */
export const QUIET_DAYS = 14;
/** Days our last message has waited for an answer. */
export const UNANSWERED_DAYS = 3;

/**
 * The Taamul adjustments, in percentage points of the final chance.
 * Order: the model's percent, plus every `points` factor, then the
 * floors (the highest that applies), then the caps (the lowest that
 * applies), clamped to 0–100. A cap wins over a floor: an opted-out
 * customer is not someone to chase, whatever the case says.
 */
export const ADJUSTMENTS = {
  /** At least one customer document received. */
  documents: 10,
  /** The chat carries a sub-tag: the customer chose a bank. */
  bankChosen: 5,
  /** No customer message for QUIET_DAYS or more. */
  quiet: -15,
  /** Our last message unanswered for UNANSWERED_DAYS or more (not quiet). */
  unanswered: -5,
  /** A case submitted to a bank and still open. */
  submittedFloor: 50,
  /** A case the bank approved. */
  approvedFloor: 90,
  /** A case the bank declined. */
  declinedCap: 10,
  /** A case withdrawn (a cold lead is Withdrawn + NO_RESPONSE). */
  withdrawnCap: 10,
  /** The customer opted out of messages. */
  optedOutCap: 5,
  /** The customer is marked do-not-contact. */
  doNotContactCap: 5,
} as const;

/** Bands of the final chance: Low < 30, Medium 30–59, High ≥ 60. */
export const BAND_MEDIUM_FROM = 30;
export const BAND_HIGH_FROM = 60;

export const CONVERSION_BANDS = ['low', 'medium', 'high'] as const;
export type ConversionBand = (typeof CONVERSION_BANDS)[number];

/** The factor codes a score can carry (the card's i18n keys). */
export const FACTOR_CODES = [
  'documents',
  'bank_chosen',
  'quiet',
  'unanswered',
  'case_submitted',
  'case_approved',
  'case_declined',
  'case_withdrawn',
  'opted_out',
  'do_not_contact',
] as const;
export type FactorCode = (typeof FACTOR_CODES)[number];
