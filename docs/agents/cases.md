> Moved verbatim from `CLAUDE.md` (2026-11-22). Read this file before changing this area.

### Cases (`lib/cases/*`, migrations 122-130)

One case per submission group: bank, product, amount, stages, tasks,
documents, notes, bank contact log, SLA timers, the coordinator inbox at
`/cases`, and bank spaces at `/banks`. `docs/cases.md` is the contract.

- **Tenancy first.** `case_role` / `case_can_*` ignore which workspace is
  active, so a case route checks the case's account against the caller's
  **active** account before any service-role call (`lib/cases/http.ts`,
  the TENANCY comment); a case the caller may not read answers 404.
- **Roles** are worked out live, never stored: owner (super admin),
  admin, the team leader of the **agent's** team, the named coordinator,
  the named agent. Viewers and bank guests get nothing; there is no IT
  role. Who leads the agent has one definition, `private.case_agent_leaders`
  (446; for one case `private.leads_case_agent`, plpgsql so that a policy
  does not plan the join again for every row): the team's leader and, for
  an agent without a live staff login, the last team's. The agents that ask
  a leader (429, 433) and the change checker (427) read it too. Never join
  `team_members` for it. The mirrors in `lib/cases/access.ts` are pinned to 122-124 by
  `access.test.ts`: change one, change both.
- **Pinned lists.** `DEFAULT_STAGES` (`lib/cases/ui.ts`) equals
  `case_default_stages()` and `OUTCOME_REASON_CODES` equals 127's CHECK;
  tests read the migrations.
- **The inbox's case chips mirror `case_inbox`'s flags.**
  `lib/inbox/record-chips.ts` works out each open case's next action from
  the same reads, under the person's own access:
  - bank query: stage `Query raised`;
  - documents: the bank and product's `case_doc_requirements` with no
    `received` `case_documents` row, with the product trimmed and
    compared case-insensitively;
  - customer waiting: a running `customer_reply` SLA timer;
  - overdue: a running timer past `due_at`.

  These copy 185's `customer_waiting`, `documents_missing` and
  `bank_query_open`. Change one, change both. A case that needs nothing
  shows its status through `caseStatusView`, as every case screen does:
  Compass's own word first (a case still `To Submit` usually stands on
  the stage `Submitted`).
- **SLA events from SQL.** The stage-change and document-received events
  fire from the triggers `case_stage_history_sla` and `case_documents_sla`
  (124); don't call them from TS as well.
- **Timers, snooze, keyed rules (271).** `customer_message` and
  `stage_change` end a running snooze inside `case_sla_apply_event`
  (`case_snooze_log.actor_id` may be NULL there). A lead's
  `customer_message` comes from the 1:1 pipeline
  (`lead-customer-message.ts`), a group case's from the group's. Only a
  MATCHED `case_rule_runs` row uses a `fire_key` up. Don't re-apply 124,
  187 or 214 without 271. `verify-case-timers.sql`.
- **Sends.** A case reply, take-over and documents request go through the
  group's send path and honour the per-person group send limit
  (`assertUnderGroupSendLimit`). Notes, bank contacts and bank workspaces
  never reach a send path (`lib/cases/never-sent.test.ts`).
- **Ending the group.** A case's first move to a final stage ends its
  WhatsApp group exactly once, through a claim token; the automations
  cron sweeps failed ends.
- **Approved is open; Funded / Unfunded are the end (423-425, 2026-12-12).**
  The final stages are Funded, Unfunded, Declined, Withdrawn, Closed.
  Approved is an ordinary open stage: a case there has `closed_at` NULL,
  its group stays active, and "open" means `closed_at IS NULL`, never
  "stage is not final" or "outcome is NULL" (a case closed at Approved
  before 2026-12-12 is a closed win at stage Approved). The outcome
  `Approved` is the win and is set by closing at Funded; `Unfunded` is its
  own outcome with no reason list. One list in SQL, one in TS, change
  both: `case_stage_is_final` / `case_outcome_for_stage` /
  `case_final_result_for_status` (423) ↔ `FINAL_STAGES` / `STAGE_OUTCOMES`
  in `src/lib/cases/types.ts` and `FINAL_STATUS_STAGES` in
  `src/lib/submission-groups/rules.ts`; every bank list must hold
  Approved, Funded, Unfunded, Declined, Withdrawn, Closed
  (`case_default_stages()` ↔ `DEFAULT_STAGES`). Nothing automatic moves a
  case into Approved or a final stage: the status map (151), rule
  automation (214) and "File ready" refuse it (424). The "approved" survey
  fires once, at Approved, not again at Funded. Reports count outcome
  `Approved` as Funded and show Unfunded apart (425). 423-425 restate
  older bodies (122, 130, 134, 151, 162, 181, 186, 214, 246, 281, 303,
  411, 419): apply in order, once, and re-run 423-425 after re-applying
  any of them; 166 refuses once 423 is in (re-run 423 instead). 423 and
  424 refuse before any change (130's pattern), also when a function they
  replace belongs to a role the applier is not a member of
  (FUNCTION_OWNER: production once had one owned by supabase_admin).
  `verify-sg-approved-at.sql` (422), `verify-case-funded-unfunded.sql` and
  `verify-case-funded-refusals.sql` (423), `verify-case-funded-followups.sql`
  (424), `verify-funded-fix.sql` (426).
- **SQL habits.** A blank check uses `~ '^[[:space:]]*$'`, never
  `btrim(x) = ''`: `btrim()` strips spaces only, so a tab or newline
  passes (this bit twice; older checks still use `btrim`). Appending a
  literal to a `text[]` needs `::text` (`v || 'x'::text`). When a
  set-returning function gains columns, verify files must not name its
  columns in `WITH ORDINALITY AS x(…)`; use `WITH ORDINALITY x` +
  `x.ordinality`.
- **Case files, views, macros, rules (179-187, `docs/cases.md`).** Apply
  179, 180, 181, 182, 185, 186, 187 in order as a superuser/BYPASSRLS role.
  - Every automatic behaviour (checklist sync, ready-move, intake prompts,
    rules) is off or empty by default and never acts under the Compass lock
    (`case_managed_externally`, `MANAGED_EXTERNALLY`).
  - The system actor is `author_id`/actor NULL plus a label
    (`system:files`, `system:rules`), written only by no-grant definer
    helpers (`case_note_add_system`, rule actions); no API role, the service
    role included, may execute them.
  - Lock order everywhere: the case `FOR NO KEY UPDATE`, then the file /
    build row.
  - Build paths are content-addressed (`bundle-<sha256>.pdf`) and a version
    is reserved (10 min) before any bytes are stored; a record is refused
    unless it matches the current passed files.
  - A download writes its audit row before the signed URL is minted.
  - Rules never send (no gateway path) and their own writes neither fire
    rules nor count as activity; each action is isolated in a
    sub-transaction.
  - Macro actions run through the normal case functions as the caller, so a
    macro never widens access; the run stops at the first refusal and
    earlier actions stay.
- **Leads (130).** A case with `group_id` NULL at Interested. Nobody
  opens one any more: cases come only from the submission tracker, and
  `POST /api/cases/leads` was removed (`case_open_lead` has no caller). A later
  submission of the same contact and bank attaches to it. Every stage list
  starts with the three pre-submission stages (`PRESUB_STAGES`, mirrored by
  `validateStages`). A lead has no group: no send, no group end
  (`requireCaseGroup` -> 422 `NO_GROUP`). Cold lead = Withdrawn + `NO_RESPONSE`.
  `verify-case-leads.sql`.
- All seven migrations must be applied as a superuser or BYPASSRLS role.
  `verify-cases.sql`, `verify-case-tools.sql`, `verify-case-sla.sql`,
  `verify-case-inbox.sql`, `verify-bank-workspaces.sql`,
  `verify-bank-dashboard.sql`.
- **Compass sync (134).** Compass (the submission app) is the master of a
  submitted case; a lead stays the CRM's. The API writers are
  `case_sync_from_submission` and `case_apply_submission_status` (a
  status names its stage since 137; an explicit `stage` in the same PATCH
  wins), both actor NULL, role `api`. The sync is stale by
  `cases.external_changed_at`, stage rules as 122/130, per-item refusals
  in `rejected`. The lock is `case_account_settings.managed_externally`
  (`case_settings_set`, owner/admin) refusing people with
  `MANAGED_EXTERNALLY`, mirrored in TS by `isManagedExternally`; the API
  path is never locked. `docs/compass.md` is the contract;
  `verify-compass-sync.sql`.
- **Stage automation (214, release 029e).** Rule triggers
  `stage_entered` (needs condition `stage`; fire key = the stage) and
  `last_required_doc_received` (from `case_doc_set_status` only, never
  181's files); actions `create_task` / `start_sla` (stage_entered only)
  and `advance_stage` (the only action there: one stage forward, never
  into an outcome, never a closed case or a lead past pre-submission, once
  per transaction via `app.case_rules_advanced`; it fires the new stage's
  rules itself because hooks skip while rules fire).
  `case_tasks.created_by` and `case_task_status_log.actor_id` are NULL
  for a rule's task. Restates 187/189/134 bodies: apply in order, once.
  `verify-case-rules-stage-automation.sql`.

- **Case file reviewer (225, `lib/case-review/*`, package 031).** Off
  by default (`case_account_settings.review_enabled` /
  `review_send_to_model`). A file turning `passed` queues its case 60 s
  out (`case_review_on_file_passed`, debounced); the automations cron
  runs `runCaseReviewTick` each minute. Drafts only: never a document,
  file, stage or task write, no send path. The checklist is always
  there; a model narrative only with the switch, an AI key, clean
  `redact()` output (fail closed) and `assertAiTransfer` (224) via
  `generateReply({ purpose: 'case_review' })`. PDF text via
  `extractPdfPages` (no OCR; under 40 characters a page = scanned).
  `case_review_draft_create` is idempotent on input_hash and supersedes
  the pending draft. `verify-case-review.sql`.
- **Case file reuse (270).** A superseded file goes back only to
  `pending_checks`, by a person, as a new version and a new `classify_seq`
  (the guard). SQL does not know whether it will pass: `classifyAndCheck`
  runs the checks before it classifies (`REUSE_WOULD_FAIL`), since a failed
  newest version un-readies the case. A file that counts as another document
  needs `moveFrom` to name it (`ALREADY_FILED_AS`). Classify takes the
  `classify_seq` and status the caller read (`CHECK_MISMATCH`); a retry
  re-reads and re-decides, never re-sends; SQL reuses a superseded file only
  for a caller that names that status. The body says what the click meant
  (`reuse`, `moveFrom`): already passed under that document is answered as it
  stands, since the same classify would be a re-check that un-readies the
  case; a `reuse` of anything else not superseded is `FILE_STATE`. A reuse
  under its own document keeps its expiry date. 270 restates 181's guard and
  classify: never re-apply 181 without 270 after it.
- **Case file versions (320).** Restates 270's classify: re-run 320 after 270.
  The document attached last is the newest: classified again as what it
  already was, a file keeps its version only while it is the type's highest
  (any status), else it takes the highest + 1. Its name carries the Dubai day
  (`day.ts`). `filedToastKey` tells a failed or replaced answer from a filed
  one; attach and upload answer 201 for all three.
- **Case numbers (356).** `cases.ref_number` is `NEW-YY-NNNNN` until
  `submitted_at` is set (first time `group_id` is set; never cleared), then
  `SUB-YY-NNNNN`, same running number. Only the `cases_ref_number` trigger
  writes `ref_seq`/`ref_year`/`ref_number`/`submitted_at`; the format CHECK
  ↔ `lib/cases/ref-number.ts` (`ref-number.test.ts` reads the migration).
  Separate from the desk's `case_number` (220). `cases_team_counts` is
  SECURITY INVOKER: RLS (`case_role`) decides what the dashboard counts.
