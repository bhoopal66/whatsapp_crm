/**
 * The change checker's switches as the settings card shows them (427). A
 * workspace with no row for a check has it on, as `change_check_enabled`
 * reads it; a row for a key this build does not know is ignored.
 */
import { CHANGE_CHECK_KEYS, type ChangeCheckKey } from './keys';

export type ChangeCheckSwitches = Record<ChangeCheckKey, boolean>;

export function switchesFromRows(
  rows: ReadonlyArray<{ check_key: unknown; enabled: unknown }> | null
): ChangeCheckSwitches {
  const out = Object.fromEntries(
    CHANGE_CHECK_KEYS.map((k) => [k, true])
  ) as ChangeCheckSwitches;
  for (const row of rows ?? []) {
    const key = row.check_key;
    if (
      typeof key === 'string' &&
      (CHANGE_CHECK_KEYS as readonly string[]).includes(key) &&
      typeof row.enabled === 'boolean'
    ) {
      out[key as ChangeCheckKey] = row.enabled;
    }
  }
  return out;
}
