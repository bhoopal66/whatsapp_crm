/**
 * 387 (superseded brain items): the subject keys of the two slots an item
 * can state the current value of. A later item in the same slot replaces
 * the earlier one at read time (brain_items_replaced_state).
 *
 * - `stage:<case uuid>`: a stage move, stored as a `timeline` item of that
 *   case (sink.ts stageChangedEvent);
 * - `pin:<bank code>:<pin kind>`: a bank pin version, stored as a `pinned`
 *   item of that bank (the bank pins route).
 *
 * A helper returns null for a key the SQL would refuse, so the item is
 * still stored, only in no slot: a refused key would fail the whole upsert.
 */
import type { BrainSubject } from './ports';

// Mirrors 387's CHECK on brain_items.subject_key: change both. `\s` (with
// U+0085) covers at least Postgres's [[:space:]], and the `u` flag counts
// characters as Postgres does, so this refuses everything the SQL refuses.
export const SUBJECT_KEY_RE =
  /^(stage:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|pin:[^:\s\u0085]{1,64}:[a-z_]{1,40})$/u;

const subject = (key: string, at: Date): BrainSubject | null =>
  SUBJECT_KEY_RE.test(key) && !Number.isNaN(at.getTime()) ? { key, at } : null;

/** The case's stage slot; the uuid is lowercased (the SQL pattern is). */
export const stageSubject = (caseId: string, at: Date): BrainSubject | null =>
  subject(`stage:${caseId.toLowerCase()}`, at);

/** The bank's slot for one pin kind (PIN_KINDS). */
export const pinSubject = (
  bankCode: string,
  kind: string,
  at: Date
): BrainSubject | null => subject(`pin:${bankCode}:${kind}`, at);
