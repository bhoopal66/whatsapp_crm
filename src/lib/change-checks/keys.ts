/**
 * The change checker's checks (427). The list is `change_check_keys()` and
 * the CHECKs of `change_check_settings` / `change_check_findings`;
 * `keys.test.ts` reads the migration. A new check is a new migration that
 * changes all three, plus this list. docs/agents/change-checks.md.
 */
export const CHANGE_CHECK_KEYS = [
  'case_stage_docs_missing',
  'case_final_open_tasks',
  'case_file_wrong_contact',
  'case_file_expired_passed',
] as const;

export type ChangeCheckKey = (typeof CHANGE_CHECK_KEYS)[number];

/** The bell type every finding rings (427's notifications_type_check). */
export const CHANGE_CHECK_BELL_TYPE = 'change_check_failed';
