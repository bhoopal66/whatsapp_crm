> Read this file before changing this area.

### Case withdrawals and follow-up (`lib/withdrawals/*`, migration 429)

Bhoopal's rule (2026-12-12): a **customer** withdrawal is recorded in
Compass only after the CRM's agents have questioned the coordinator, the
RO and the RO's team leader, and the team leader approved. Every open case
idle for 7 days is chased daily at 9:00 Dubai. Operator doc:
`docs/case-withdrawals.md`.

- **States** (`case_withdrawal_requests.state`): interview → feedback →
  awaiting_leader → approved / rejected; approved → submitted → applied;
  cancelled before submit. One live request per case (partial unique
  index). `WITHDRAWAL_STATES`, `QUESTION_PURPOSES`, `ASKED_ROLES` and
  `REFUSAL_CODES` in `questions.ts` restate 429's CHECKs and hints
  (`questions.test.ts` reads the migration): change both.
- **Who:** ask / submit = case role coordinator, admin, super_admin;
  decide = team_lead (of the case's agent), admin, super_admin, never the
  asker (`SAME_PERSON`) and never the case's own `agent_id` or
  `coordinator_id`, whatever their role (`OWN_CASE`, 403); answer = only
  the person asked, while they can still read the case (else
  `QUESTION_NOT_FOUND`); abroad date = agent,
  team_lead, admins; call verification = team_lead, admins. Roles come from
  `case_role`, live.
- **Reading from elsewhere.** Nobody reads these tables directly, the
  service role included (`permission denied`). Whether a case has a live
  request is `case_live_withdrawals` (434: ids and state, service role).
- **Writers.** Tables are FORCE RLS with no client grant. People's writes
  are `case_withdrawal_open/decide/submit/cancel`, `case_question_answer`,
  `case_followup_report_abroad/verify_call`, granted to service_role and
  called by routes with the caller as `p_actor`. **TENANCY:** case routes
  use `loadCaseForCaller`; request/question/check routes call
  `assertInAccount` (`case_withdrawal_account`) first, because `case_role`
  ignores the active workspace.
- **Agents never act on the case.** `run.ts` only writes questions
  (`case_withdrawal_agent_ask`, `case_followup_record`), sends staff
  WhatsApps and the digest. No customer is contacted, no stage changes.
  The interview chat is `case_withdrawal_chat` (customer + coordinator
  text, 60 messages), **redacted** with `redact()`. It never includes a
  personal chat (`personal_owner_id`, or an `is_personal` number on the
  chat or the message), an HR chat (`hr_conversations` row, HR line) or a
  chat in any department inbox other than sales: the sales bot's rule
  (`lib/ai/not-sales-chat.ts`); change both. Any refusal falls back
  to `fallbackCoordinatorQuestions()` (fail closed). The model call uses
  purpose `case_withdrawal_interview` through `generateReply`, only with
  the AI master switch on (`requireActive: true`; off = fixed questions),
  and logs one `ai_usage_log` row, mode `case_withdrawal` (429 appends it
  to the CHECK it finds, as 290; `LogAiUsageArgs` and `byMode` with it),
  a billed failure included.
- **Moves:** answering the last feedback question moves feedback →
  awaiting_leader in SQL; interview → feedback happens only when the agent
  writes the feedback questions (one transaction).
- **Re-ask:** an OPEN question is one neither answered nor superseded
  (`superseded_at`), everywhere (completion, `case_my_questions`, the
  claim, the pile-up rule). `case_withdrawal_agent_work` (plpgsql,
  VOLATILE, every minute) first supersedes a feedback question whose person
  can no longer read the case or is deactivated and puts the same question
  to the case's current RO (agent) or team leader (`cwa_leader_of`), if
  there is one, someone else, live and able to read the case; then moves
  a feedback request whose questions are all answered or superseded to
  awaiting_leader. Locks question then request (as `case_question_answer`),
  `SKIP LOCKED`, conditions re-read under the lock. Interview questions are
  not re-asked.
- **Deactivated staff:** `cwa_leader_of` returns only a live leader, also
  for an agent who has left (446: their last team's);
  `case_followup_record` asks only a live member who can read the case;
  `case_questions_claim_notify` claims no question to a deactivated member
  or someone who cannot read the case (414 numbers stay on deactivation):
  no WhatsApp, the question stays on screen.
- **Daily run:** the run's day (`private.cwa_run_day`, Dubai wall clock)
  is today once `run_at` has passed, else yesterday (a late `run_at` runs
  past midnight); due until that day's `run_at` + 3 h, unless
  `last_run_on` already holds it. `case_followup_claim_runs` takes a
  30-minute lease (`claimed_at`, `FOR UPDATE SKIP LOCKED`): a workspace
  under lease is skipped, a lapsed one (a crashed run) is claimed again.
  After the loop `run.ts` calls `case_followup_finish_run`, which sets
  `last_run_on`, clears the lease and answers true only for the call that
  marked the day; the digest is sent only on true (its staff-alert key
  dedupes on OpenWA alone), so at most once per workspace and day. One
  that could not go out then (the number for automatic messages is
  logged out and no other may stand in) is not sent later.
  `case_followup_due` = open cases
  without a live request, idle ≥ `idle_days` since opening or the last
  stage change, not paused by a future `expected_return_on`, plus those
  whose return day is today. `case_followup_record` is idempotent per case
  and day. Contact = latest answered non-internal call with the case's
  contact, else a message from us (`sender_type = 'agent'`), else none.
- **Notifications:** `case_questions_claim_notify` marks before sending
  (at most once per question) and takes only questions of the last 24 h
  with `notify_attempts < 5`. `runQuestionNotifications` sends ONE
  WhatsApp per person per run (case labels via `questionLabel`, at most
  `QUESTION_LIST_MAX`, never question or customer text); a send that
  certainly did not go out gives the claim back through
  `case_questions_notify_failed` (clears `notified_at`, counts the
  attempt); one that may have gone out (`uncertain`, or OpenWA's 503,
  `gateway_unavailable`) keeps it and is never resent: the next list has
  other questions, so another idempotency key. While the number for
  automatic messages is logged out and no other may stand in, nothing is
  claimed: a claim is one of the 5 tries. A person without a number is
  skipped, not given back. Sent through `sendFromAnyNumber` (free text,
  no template; `docs/agents/staff-alerts.md`): the workspace's number for
  automatic messages (443), else its `channel_id`, which
  `case_followup_settings_set` accepts only as a company, non-Meta
  number of the account (`CHANNEL_NOT_USABLE`), and another one while that
  cannot send. With neither, nothing is claimed. The digest person must be
  a live member (`DIGEST_NOT_MEMBER`).
- **No pile-up:** `case_followup_record` (per-case advisory lock) skips a
  `daily_followup` / `no_contact` question to a person who still has one
  unanswered on the case; `abroad_return` is always asked.
- **Compass:** taamul-connect pulls `GET /api/v1/case-withdrawals` and acks
  with `POST /api/v1/case-withdrawals/{id}`. Compass applies the status
  as the submitter (mapped by e-mail) and refuses a direct Customer
  Withdrawn by a person (Compass migration `20261212100000`).
- **Coordinator reminders (454, 2026-12-15).** Bhoopal's rule: the case's
  coordinator is asked every day why the case is not submitted yet, and
  every `bank_every_days` (3) in bank fulfilment whether they discussed it
  with the bank and its feedback. Read from
  `submission_groups.submission_status` (the case's stage cannot tell:
  a case starts at its first submission stage), keyed by 151's
  `case_status_key`, against `case_followup_settings.submit_statuses` /
  `bank_statuses`; `private.ccr_kind` is the one rule (submit list wins).
  Purposes `not_submitted` / `bank_feedback` (454 restates 429's purpose
  CHECK; `QUESTION_PURPOSES` matches 454's list, the defaults equal 454's
  column defaults, `questions.test.ts`). They ride on the daily run:
  `case_coordinator_reminders_due`, then the questions go through 429's
  `case_followup_record`, **merged into the idle case's one check** when a
  case is due for both (a second record call for the same case and day
  inserts nothing), then `case_coordinator_reminder_sweep` supersedes an
  open reminder older than one of the same kind to the same person, every
  open one whose person is no longer the case's `coordinator_id`, and
  every open one whose case left that state (the sweep runs only inside
  the daily run, so only while the follow-up is on). The due row names
  the coordinator only when 429's rule would ask them (live member of the
  workspace, `case_can_read`), else NULL: the digest's "no coordinator
  named". Bank cadence counts from the
  later of the status's day (`submission_status_at`, else the group's
  `created_at`) and the last question of that kind. Settings:
  `case_coordinator_reminder_settings_set` (owner/admin, lists stored as
  keys) behind `/api/withdrawals/reminders`; `coordinator_reminders` is on
  by default and acts only while the follow-up is on.
  `verify-case-coordinator-reminders.sql`.
