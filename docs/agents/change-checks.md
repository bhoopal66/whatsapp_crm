> Read this file before changing this area.

### Change checker (`lib/change-checks/*`, 427)

Rule checks that verify a change a person made in the CRM and, on a
problem, tell both the person who made it (the **maker**) and the person
who checks their work (the **checker**) at once. v1 checks case stage
changes and documents filed to a case. Rule checks only: no AI, and no
customer text goes anywhere (the owner's decision, 2026-12-13).

- **Four checks, one list.** `case_stage_docs_missing`,
  `case_final_open_tasks`, `case_file_wrong_contact`,
  `case_file_expired_passed`. The list is `change_check_keys()` and is
  repeated in the CHECKs of `change_check_settings` and
  `change_check_findings` (a CHECK cannot follow a function a later file
  replaces); `verify-change-checks.sql` compares them. A new check is a
  new migration that changes all three, plus the TS list.
- **Every check starts on.** A missing `change_check_settings` row is on
  (`change_check_enabled(account, key)`); an unknown key is off, so a
  misspelt key never runs anything. The only writer is
  `change_check_set(key, enabled)`: owner or admin of the caller's
  **active** workspace (`current_account_id()`). Members read their
  workspace's rows; no client writes the table.
- **Findings hold no text.** `evidence` is a JSON object of ids, codes,
  stage names and dates (a 4,000-byte cap backs this up), never message
  or document text; the bell (`change_check_failed`) carries the same and
  `meta.case_id`. One finding per (workspace, check, `source_table`,
  `source_id`): the UNIQUE is the once-only claim, so the runner inserts
  the finding first and rings only when its insert won.
- **Who sees a finding** (`change_check_findings_select`, active
  workspace only): owners/admins, the maker, the checker, and anyone
  who can read the case (`case_rls_can_read`, the `case_notes` /
  `case_tasks` rule). Only the service role inserts or updates; people
  set an open finding aside only through `change_check_dismiss(id)`
  (maker, checker, owner/admin; active workspace). A second dismiss
  answers as it stands; a resolved finding is refused (`55000`,
  `RESOLVED`); anything else is `42501` whether or not it exists.
  `resolved_at` is when it stopped being open, resolved or dismissed.
- **Who checks.** `change_check_checker(case, maker)` (service role
  only): the case's coordinator if set and not the maker, else the leader
  of the case agent's team if not the maker, else NULL; either must be a
  live staff member of the case's workspace.
- **Bell link, two places.** `push_bell_url` (SQL, changed by a line as
  391) and `hrefFor` (`src/lib/notifications/target.ts`) both open
  `/cases/<meta.case_id>`. Re-running 308 or 391 puts an older
  `push_bell_url` back: re-run 427 after either.
- Both tables are NOT_PERSONAL in `data-map.ts` (`config`, `system`).
  `verify-change-checks.sql`.
