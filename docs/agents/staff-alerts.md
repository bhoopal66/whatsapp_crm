> Read this file before changing this area.

### Staff alerts (`lib/staff-alerts/*`, migration 415)

Automatic WhatsApp messages to a staff member's personal number
(`member_whatsapp_numbers`, 414) when a rule's condition holds at its
check time. The rules are owners'/admins' (Settings → Staff alerts); the
operator doc is `docs/staff-alerts.md`.

- **One contract, three mirrors.** The lists, limits, defaults, error
  codes and API shapes live in `lib/staff-alerts/types.ts`.
  - 415's CHECK constraints, `validate.ts` and the Settings editor all
    restate them.
  - A list changes in all of them together: kinds, roles, placeholders,
    days, departments, limits.
  - `STAFF_ALERT_DEFAULTS` equals 415's column defaults.
- **Counting lives in SQL.** `private.staff_alert_people` decides who a
  rule covers and each person's count; preview and the queue both use
  it.
  - Calls restate 397's who-took-part rule (`pbx_call_work_times`). A
    change to one is a change to both, with two exceptions since 447: the
    report leaves out internal calls, which a rule counts when it is ticked
    to, and takes `meta.answered_user_ids` only from a call somebody
    outside picked up.
  - It is set-based: one pass over the account's calls or messages in
    the window, each count step `AS MATERIALIZED`. Read once inside the
    per-person SELECT, a plain CTE is inlined there and re-run for every
    person: 870 ms against 20 ms for 66 people on the production copy
    (2026-12-11). The verify file pins it.
  - CRM use and `only_if_seen_today` read `member_presence.last_online_at`,
    which 415's trigger stamps on an `'online'` heartbeat only (a tab on
    screen and used in the last `IDLE_AFTER_MS`). `last_seen_at` is no
    use here: an open background tab (`'away'`) keeps it fresh.
- **Writers.**
  - Rules are written by admins through RLS (rank ≥ 4, active account).
    A BEFORE trigger stamps `updated_by`/`updated_at` and refuses a
    personal or foreign number, a foreign template, and a 51st rule.
    417 adds 332's `aa_session_row_sane` (64 kB cap; roles and
    departments may repeat a value): `verify-session-rows.sql` refuses a
    session-writable table without it.
    Fired by a cascade (a number, template or login deleted,
    `pg_trigger_depth() > 1`) it keeps the stamps; a by-column may only
    stay or become NULL.
  - Runs and sends are written only by 415's service-role functions:
    - `staff_alert_claim_due` (the queue);
    - `staff_alert_claim_sends` (the hand-out);
    - `staff_alert_finish`;
    - `staff_alert_record_test` (tests).
  - No client role writes runs or sends.
- **Once per rule per day.** The claim is the `staff_alert_runs` primary
  key (rule, local date); only the call that inserted it queues. A check
  runs only inside `graceMinutes` after its moment, and only when the
  moment is at or after the rule's `updated_at`: a rule saved after
  today's check starts the next day.
- **At most once per message.**
  - `sendStaffAlert`'s idempotency key travels only as the gateway's
    `Idempotency-Key`, which OpenWA honours and Whapi and Meta ignore. A
    job that can repeat a send (a cron run claimed twice, a retry) needs
    its own once-only claim in SQL; the key alone is not one (429's
    digest: `case_followup_finish_run` answers true once).
  - A claimed send with no outcome after `sendingStaleMinutes` is failed
    `interrupted`, never resent.
  - An unclear gateway answer is failed `uncertain`.
  - Only an OpenWA 503 (`gateway_unavailable`), a transient refusal
    such as a rate limit (`gateway_refused`), a channel list that did not
    load, or a run out of time is retried: `retry`, up to `maxAttempts`.
    A Whapi 503 is `uncertain`.
  - A queued warning older than `queueExpiryMinutes` is skipped
    `expired`.
  - A send keeps the number of its first claim
    (`staff_alert_sends.channel_id`): a retry never moves to a number the
    rule was switched to, and fails `no_channel` once that number is
    gone.
    Only the number is pinned: a retry reads the rule's current text,
    template and values. A rule switched between a Meta and a
    linked-device number in between fails the retry, or sends the stored
    text through the pinned number; it never sends twice.
  - A run stops sending `STAFF_ALERT_RUN_BUDGET_MS` (5 min) after it
    starts and hands every untried row back as `retry`, due at once. It
    must end before the cron's `singleFlight` (10 min) lets a second run
    start, whose claim would fail those rows `interrupted` while the
    first run still sent them. A handed-back row has used an attempt
    (the claim counts it), so three hand-backs in a row fail it; as the
    oldest rows they are claimed first on the next run.
- **Another number stands in** (`any-number.ts`: rules, their test, To
  submit, the case follow-up). Only after a code in `NOTHING_SENT`, and
  not on a rule's later attempt, since an earlier one may have gone out:
  only on a second one whose first certainly sent nothing
  (`nothingSentYet` reads its error). An unclear answer from a stand-in is
  `uncertain`, not retried; a Meta number never stands in.
- **The number for automatic messages** (443,
  `whatsapp_config.automation_only`, one per workspace, OpenWA). It alone
  sends all of the above; the rest happens only with its
  `automation_fallback`, and then as without it, from the rule's own
  number on.
  - **Nothing else may see it.** `loadChannels` leaves it out, a
    RESTRICTIVE policy hides it from every session, and each other
    service-role reader of `whatsapp_config` filters
    `automation_only = false`. A new reader does the same. Only
    `loadAutomationNumber` hands it out, once a phone has linked.
  - What arrives on it is answered 200 and dropped, after the signature
    check: no contact, chat or message.
  - A new sender of staff messages loads it with the channels and passes
    it to `sendFromAnyNumber`; a lookup that fails sends nothing.
  - Its API is `/api/staff-alerts/number` (admins), not
    `/api/whatsapp/openwa/*`, which answers 404 for it.
- **Sending never touches the CRM's chats.** No contact, conversation or
  `messages` row is written. Sends go through `provider.ts`
  (`sendText` / `sendTemplate`) with channels from `loadChannels`; the
  module never touches a gateway or decrypts itself.
  - Linked-device numbers call `checkAutoStartAllowed` first: Team
    activity's daily new-chat limit, which fails open.
  - Meta numbers send only an approved Utility template of the account
    that `template-check.ts` passes: no header or link-button variable, a
    media header with a stored link, at most `templateParamsMax` body
    values. The API (save), the sender, the editor's list and the rule
    card all use it. A blank value goes as `-` (Meta refuses a blank).
  - Personal numbers never send.
- **Tests and the time zone.**
  - "Send me a test" goes only to the caller's own number, at most
    `testsPerDay` per workspace, and is logged with `is_test`. The limit
    is counted, then the test is sent and recorded, so two admins at the
    same moment can send one over it; it only stops a runaway button.
  - The workspace clock is `team_activity_settings.timezone`, else
    Asia/Dubai: `private.staff_alert_tz` in SQL and the API's zone
    helper. Change both. The SQL validates the zone by converting with
    it, never by scanning `pg_timezone_names`, and `claim_due` works it
    out once per workspace per run.
- **One rule cannot stop the others.** `staff_alert_claim_due` runs each
  rule in its own `BEGIN … EXCEPTION` block: a failure is a WARNING with
  the rule id and SQLSTATE (never the row's text), its run row is undone,
  and it is tried again next minute within the grace.
- **Retention and privacy.** `staff_alert_claim_due` deletes sends and
  runs older than `retentionDays`, through the indexes on
  `staff_alert_sends.created_at` and `staff_alert_runs.ran_at`. The tables are staff data in
  `lib/privacy/data-map.ts`.
- **Cron.** `scheduleStaffAlerts` in the automations cron runs every
  60 s: claim due, then up to 20 sends, sequentially, about 1 s apart
  per linked-device number.

### Cases that stay in To submit (`to-submit.ts`, `to-submit-run.ts`, migrations 438, 442)

One settings row per workspace (`staff_alert_to_submit`), not a rule of
415: after some hours the bank's coordinators get a summary and a banner,
after some days chosen people get a summary, later admins see a banner.

- **The cases** are one function, `private.to_submit_cases`: an ACTIVE
  submission group of an open case whose `case_status_key` is
  `TO SUBMIT`, since `submission_status_at`. The messages, the card's
  figures and the banner all read it.
- **No table grants.** Nobody reads or writes `staff_alert_to_submit`
  directly, the service role included: admins go through
  `staff_alert_to_submit_get` / `_save`, everyone's banner through
  `to_submit_banner`, the sender through `staff_alert_to_submit_claim`
  (service role only).
- **Once per person, step and day** is the unique index
  `staff_alert_sends_automation_once_idx`. The claim hands out one summary
  at a time, already `sending`, and hands it out again only when the last
  try certainly sent nothing (`no_number` and `NOTHING_SENT` in
  `any-number.ts`: the same list in both places), in a later run.
  `p_now` is the run's start: keep it the same for the whole run, or a
  refused summary is claimed over and over.
- **From number to number.** The run goes to the next connected
  linked-device number only after a code in `NOTHING_SENT`; anything else
  may have gone out and is never repeated. An OpenWA 503 is recorded as
  `uncertain` here, not retried as 415 does.
- **No customer in the log.** `staff_alert_sends` is staff data in
  `data-map.ts`, so the log keeps counts per bank
  (`toSubmitLogText`) and, in `cases`, ids and times (442), never the
  text that went out. The text itself is English, like every staff alert.
- **Links and several messages** (442, `to-submit-message.ts`). The claim
  says for each case where its link leads _this_ person
  (`private.to_submit_case_links`); `/go/<ref>` (`lib/cases/chat-link.ts`)
  decides again with their own client when they open it: the same order in
  both, change both. Each workspace counts its own cases, so the link ends
  in `workspaceMark`: opened while another workspace is active, it leads to
  the case list, never to that one's case of the same number. The first message decides what became of the summary;
  one that went out is never sent again for its last cases.
- **The line in the chats.** `staff_alert_to_submit_sent` runs after the
  send and only adds: one `conversation_events` row
  (`to_submit_reminder`, no customer name) per chat, case and day, a
  second person joins it. The group page and the case tab read
  `to_submit_reminders`. `foldReminders` (`reminder-line.ts`) folds days
  with nothing in between on every screen.
- **The wording** (`coordinator_text` / `people_text`) is saved by
  `staff_alert_to_submit_text_save`, which leaves `updated_at` alone:
  the claim skips a day whose settings changed after its time.
  `TO_SUBMIT_TEXT_MAX` and the required `{cases}` ↔ 442's CHECK.
- `TO_SUBMIT_DEFAULTS` ↔ 438's column defaults, `TO_SUBMIT_MAX` ↔ its
  CHECK (`to-submit.test.ts` reads the file).
- **Send now** answers after 45 s at most (`running: true`) and goes on
  without the request: Cloudflare ends one at 100 s.
- The banner (`components/layout/to-submit-banner.tsx`) is in the shell
  for agents and up, and reads every 5 minutes while its tab is visible.
  `use-case-banner.tsx` is the strip and the list it shares with the
  banner below; each brings its own function and words.

### Cases in Returned to RO (`returned.ts`, migrations 444, 446)

A banner, no message: `returned_cases_banner` answers a person about the
cases where they are `cases.agent_id`, never a team's or a workspace's.

- **An agent without a live staff login** (446): the case shows for their
  team leader (`private.case_banner_viewer`), with the agent's name in
  `agent`; the card counts it for that leader. `unseen` is what has
  neither.
- **One settings row per workspace** (`staff_alert_returned`), no table
  grants: admins through `staff_alert_returned_get` / `_save`. A save
  changes only the argument it is given (a blank text is the built-in
  words again), so the switch never puts back older words.
- **The status is compared by `case_status_key`** (151), as To submit's is:
  Compass decides how it is written.
- **`since` may be NULL** (a status stored before 267): the list shows no
  time rather than the group's age, and puts those cases first.
- **The words.** The built-in ones are the reader's language
  (`CaseBanner.returned`), an admin's own are shown as written; both take
  `{count}`. `RETURNED_TEXT_MAX` ↔ 444's CHECK.

### Approved cases that are not funded (`unfunded*.ts`, `lib/cases/funding-run.ts`, migration 451)

Two automations over one settings row per workspace
(`staff_alert_unfunded`), both off by default: the person responsible gets
a reminder every `staff_every_days`, the customer a message every
`customer_every_days`.

- **The cases** are one function, `private.unfunded_cases`: open at
  `Approved` (TS: `caseNotFunded`) and, since 456 (the owner's rule of
  2026-12-18), Compass's current word `Approved UF`; the _Not funded_ tag
  still shows for plain Approved, and `funding_reminders` answers null there. `since` is the newest history move to
  Approved, else 422's `approved_at`, else when the case was opened. Its
  `blocked` says why no message goes to the customer; the claims, the
  card and the case page all read it.
- **Why people can stop it.** Under the Compass lock nobody can move a
  case to Funded by hand, and Compass had not sent Funded once by
  2026-12-17. `case_funding_stops` ends both parts for one case and counts
  only while `stopped_at >= since`: a later approval starts afresh.
  `customer_max` is the second brake. Stopping needs `case_can_write`,
  not the lock.
- **The staff reminder is a row of `staff_alert_sends`** (automation
  `unfunded_people`). `staff_alert_unfunded_claim` inserts the bell
  (`case_not_funded`, no customer name: it is pushed to lock screens)
  with the new row, so a retry never rings twice. Without a saved number
  the row ends as `skipped` / `bell_only`, which is no fault.
  `case-list-run.ts` is the one send loop, shared with To submit;
  `caseListMessages` the one builder.
- **The customer's message** is the only message of this page that goes to
  a customer, and the only one that writes to a chat: `sendSystem` for the
  case's group, `lib/whatsapp/company-chat-send.ts` (shared with CSAT) for
  the company chat. Never a personal number, never the number for
  automatic messages (443).
  - `case_funding_claim` → `case_funding_handoff` → the gateway →
    `case_funding_finish`. The hand-off is the last call before the
    gateway and asks again: the switch, the case, the customer and the way
    to them. After it, no clear answer means `unconfirmed`, never a second
    send. `held` means nothing went out: 3 tries a day, an hour apart,
    then the next send day. A third try the gateway itself refused is
    `failed`, so a dead number is not tried on every send day.
  - The claim takes HR's per-person lock and counts
    `automated_sends_today`, which 451 restates with these rows: a
    migration that restates it again keeps all five counts.
  - `case_funding_messages` holds ids, dates and a status, no text.
- **A save changes only what it is given** (as 444's), so a page read a
  while ago never turns back on what another admin turned off. Keep it so:
  the card sends a switch alone, and Save only the edits.
- **The names.** `funding_reminders` / `_stop` are the case page's two
  functions. They do not start with `case_`: `verify-cases.sql`,
  `verify-case-sla.sql` and `verify-case-tools.sql` list every `case_*`
  function a signed-in person may call.
- `UNFUNDED_DEFAULTS`, `UNFUNDED_LIMITS`, `UNFUNDED_BLOCKED` and the
  longest texts ↔ 451 (`unfunded.test.ts` reads the file).
  `unfunded-view.ts` works out the day of the first messages for the
  question before the switch goes on: change it with the claim.
