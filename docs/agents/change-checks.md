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
  of the case agent's team (446: the last one of an agent who has left) if
  not the maker, else NULL; either must be a
  live staff member of the case's workspace.
- **Bell link, two places.** `push_bell_url` (SQL, changed by a line as
  391) and `hrefFor` (`src/lib/notifications/target.ts`) both open
  `/cases/<meta.case_id>`. Re-running 308 or 391 puts an older
  `push_bell_url` back: re-run 427 after either.
- All three tables are NOT_PERSONAL in `data-map.ts` (`config`,
  `system`, `system`).
  `verify-change-checks.sql`.
- **The rules are pure** (`rules.ts`): each check has `check(rows)` →
  finding or null, and `stillFails(...)` for the re-check. A stage rule
  judges the case **as it was at the move**. Documents: the move's own
  record in `change_check_stage_docs` (one row per history id, written
  only by the AFTER INSERT trigger `change_check_stage_docs_take` on
  `case_stage_history` for `DOCS_REQUIRED_STAGES`, doc keys only; RLS on,
  service-role SELECT only); a move with no record (before 427) falls
  back to `case_documents.updated_at` <= `changed_at`. Tasks: each task's
  last `case_task_status_log` row at or before the move (tie: higher
  id); every status, the first `open` included, is logged (123, 214).
  The trigger's stage and status lists ↔ `DOCS_REQUIRED_STAGES` /
  `MISSING_DOC_STATUSES` are pinned by `keys.test.ts`. The re-check
  reads the current rows for the doc keys / task ids named in
  `evidence` (lists capped at 40, the counts are whole). A
  superseded file counts for neither file rule. Final stages come from
  `FINAL_STAGES` (`lib/cases/types.ts`), never restated; Approved is open.
  `keys.ts` ↔ 427 is pinned by `keys.test.ts`.
- **The runner** (`runner.ts`, automations cron every 5 min, one run at a
  time per process): reads the last 48 h of `case_stage_history` (to
  Approved or a final stage) and `case_document_files` (registered or
  passed), newest first, 100 a page, 20 pages each. The whole window is
  re-read every run on purpose: rows never leave it, so `fairDueRows`
  does not fit, and newest-first means a burst delays only old changes.
  Per workspace: `change_check_enabled` per key (off → skipped, its open
  findings left alone), every related read filtered by that
  `account_id` and filtered again in TS (tenancy); the task log is read
  20 cases at a time, all pages, and a read that reaches the page cap
  fails the workspace rather than judge a cut log; findings already
  recorded skipped before any insert.
- **Ring only on a won insert.** `change_check_checker` first, then the
  insert; `23505` means another run rang. Bells: maker and checker, once
  each, only live staff of the finding's workspace (`deactivated_at`
  NULL, not `bank_guest`), one insert, `meta` = `{case_id, finding_id,
  check_key}`, English text from `bell.ts` (ids, doc keys, stage names,
  dates and the case's `ref_number` only). A bell or people read refused
  with an error code deletes the finding (the next run finds it again);
  one with no code (lost answer) keeps it: a missed bell over a second.
- **Never throws**: a failed workspace, finding or resolve batch is
  counted in `failed` and logged by id only. The resolve pass re-reads up
  to 2,000 open findings (newest first) and sets `resolved` with a
  compare-and-set on `status = 'open'`.
- **The case page strip** (`ChangeChecksStrip` on the Overview tab,
  `view.ts`): `GET /api/cases/[id]/change-checks` and `POST
  /api/cases/[id]/change-checks/[findingId]/dismiss`, both after
  `loadCaseForCaller` (ACTIVE workspace), both on the caller's RLS client,
  never the service role: the select policy decides who sees what and the
  RPC who dismisses (42501 → 403, 55000 RESOLVED → 409, 22023 → 400).
  Open findings plus 30 days of closed ones, capped; `canDismiss` is a UI
  hint. Renders nothing with no findings; shows no text but evidence.
- The bell type is in `PUSH_KINDS` (group "Team & system"; labels in
  `messages/*.json` → `PushSettings.kinds`). Operator doc:
  `docs/change-checks.md`.
