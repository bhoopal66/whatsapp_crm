> Moved verbatim from `CLAUDE.md` (2026-11-22). Read this file before changing this area.

### Submission groups (`lib/submission-groups/*`, migration 115)

One WhatsApp group per submitted case, opened by the external
submission app. `docs/submission-groups.md` is the contract.

- **Trigger.** `POST /api/v1/submission-groups` (scopes
  `submission_groups:read|write`), idempotent per `(account, submission_id)`;
  `PATCH` reports a status and a final one ends the group. `mcp-server/`
  is not involved. Staff are named by login email (`sg_staff_by_email`).
- **Participants** are the hosting number, the customer and an
  optional coordinator phone; a customer WhatsApp will not add gets the
  invite link 1:1. The CRM access list is separate (label agent /
  coordinator / team_lead, per group, not the account role).
- **Hosting number (441, 466, 476).** Any company phone, Whapi or OpenWA
  (`isCompanyPhone` ↔ `submission_groups_guard`). While the phones share new
  work they make the groups one after another (the product owner's rule,
  2026-12-23): `createTurn` → `groupTurn` in `spread.ts`, the last create
  longest ago first, whoever may use the number. It is decided in
  `createPending`, not when the row is written: the `channel_id` of a pending
  row only says where it waits. The row moves (`sg_move_create`, under the
  create claim) BEFORE the gateway is asked, because an attempt without an
  answer is looked for on the number the row names, and only that number is
  asked until the look came back empty. Never moved once WhatsApp has the
  group. All of them keep one pace, the slowest (`slowestPace`): with its own,
  the number linked longest ago would make four times as many. Without
  sharing: `chooseHostingNumber`, and `standInNumber` while the group's own
  number is down (441). 476 restates functions of 267, 441, 457 and 466: run it
  again after any of them.
- **Writes are `sg_*` RPCs only**: the tables are RLS-forced and even the
  service role reads but never writes them directly. Like 114 it must be
  applied as a superuser or BYPASSRLS role.
- **Approved keeps the group (421-422, 426, 2026-12-12).** A group ends
  only at Funded, Unfunded, Declined, Withdrawn or Closed (Compass
  `TERMINATED` = Withdrawn; since 456 `APPROVED F` = Funded, `REJECTED` =
  Declined, `CANCELLED`/`CANCELED`/`AGENCY WITHDRAWAL` = Withdrawn); `APPROVED`
  and `APPROVED UF` are not final, so `FINAL_STATUS_STAGES` in `rules.ts` ↔
  `case_final_result_for_status` and `APPROVED_STAGE_STATUSES` ↔ the IN list
  of `case_apply_submission_status` (both newest in 456) change together.
  `submission_groups.approved_at` is stamped only by 422's trigger (456:
  Approved, Approved UF or Approved F) when an active group's status becomes one; the "Not funded"
  tag is `approved_at` set and `status = 'ACTIVE'` (and, on a case, stage
  Approved with `closed_at` NULL), never stored as a status. 421's
  `sg_close_hold_until` holds a group ended on Approved (`FINAL_STATUS:APPROVED`,
  `CASE_APPROVED`) until 2099 so its WhatsApp group survives until 426
  reopens it; any other end keeps 170's two-day hold, and re-running 170
  undoes 421 (re-run 421 after it). 426 is a one-time data fix, run after
  the new build is live: it reopens groups ended on Approved that still
  have their WhatsApp group and ends active groups at Terminated. Apply
  421-426 in order, once.
- **The list's tabs** (`TAB_QUERY` in `ui.ts`) split the ACTIVE groups on
  `approved_at`, the "Not funded" tag's own rule: `?approved=no` is Active,
  `yes` is "Funded or unfunded", neither lists both (a page opened before
  the tab existed). `tabs` on each first page names the waiting and the
  unread groups, read through the caller's RLS: the count, the dots, the tab
  an opened group is shown on, and which rows of later pages a refresh drops
  (`mergeFirstPage`) all come from it.
- **Who reads** lives twice, `sg_rule_can_read` and `rules.ts`: change one,
  change both. An ENDED group's messages are read only through the
  audited `sg_read_archive` (audit row and messages in one statement; a
  refusal writes nothing); its metadata is listed to the same readers
  unaudited. The list branch also requires live staff (`sg_is_staff`).
- **Who sends (352).** ACTIVE only: the open list, the case agent's
  leader, a bank holder, or (352) a live owner/admin of the group's account
  unlisted (`sg_archive_role` inside `sg_can_send`; prefix label
  'Manager' for both: `sendLabel` answers 'owner'/'admin', `ROLE_LABELS`
  prints it; a listed owner/admin keeps the row's label). `canSend` in `rules.ts` mirrors it.
  Apply 352 after 173, once. `verify-sg-admin-send.sql`.
- **Send** writes the `out` row first (`sg_send_begin`, pending), then
  the gateway call, then settles once (`sent` / `blocked` / `failed`);
  the cron fails pending rows older than 10 minutes. An echo of our own
  number settles the oldest pending or failed row of 15 minutes with that
  text or caption (`sg_reconcile_echo`, 267); the gateway's own answer
  (`sg_settle_send`) corrects a wrong guess between identical sends.
- **Which number (2026-12-22).** A staff send goes out from the sender's own
  number (`own-number.ts`: personal, `connected`, in the WhatsApp group by
  its own phone, `isInGroup`) with no prefix; otherwise from the hosting
  number, prefixed. A phone that cannot say is used only by its hidden
  `whatsapp_groups` copy, and one that does not answer only while the hosting
  number is down. It is chosen before the row is written, because
  `prefixed_body` is the text as it goes out, and a failed lookup never stops
  a send. Automatic messages, invites and group changes stay on the hosting
  number (`channelFor` refuses the rest), and so does the file intake's
  question, which is sent in the coordinator's name (`sendFromCrm` with
  `automatic`).
- **One message, two ids.** An own-number send has OpenWA's
  `wa_message_id`; the hosting number gets the same message under its own. The
  copy is recognised by WhatsApp's key (`messageKey`, `store.hasCopyOf`),
  never by id and never settled by its words, which the customer may write
  too: while a send of the same words is running it waits up to 7 s
  (`isOwnNumberCopy`).
- **An own-number send without an answer stays pending.** The own number's
  echo brings the id the answer would have (`settleOwnNumberEcho`, called by
  `inbound-events.ts`) and settles only a pending send of that person, never a
  failed one: a refused send and the same words typed on the phone read alike.
  It first asks whether a send has that id already (`hasCopyOf` … `'out'`),
  because `sg_settle_send` would take it away. No echo: the cron fails it.
- **What staff's phones heard (`own-phones.ts`, 2026-12-22).** While the
  hosting number is `disconnected`, a page gets its messages from the hidden
  `whatsapp_groups` copies of staff's own numbers: on arrival
  (`recordFromOwnPhone`, from `inbound-events.ts`, after the file's copy) and
  by the cron (`sweepOwnPhones`), which also looks at the time before it was
  noticed and for a day after the number is back. They go through
  `recordSubmissionGroupInbound` like any other, under
  `false_<group>_<KEY>`, so one message from many phones is one row. Compare
  only by `messageKey`, against rows of both directions. A row is never
  corrected, so nothing is recorded within 3 seconds of the first phone's
  report (`SETTLE_MS`): another phone may know the sender's number. The
  hosting number's own path asks `hasCopyOf` again after a file's copy, which
  can take 20 seconds. `created_at` is the
  arrival; `wa_timestamp` is when it was written, and the page shows it when
  the two are over 5 minutes apart. The case intake is left out
  (`submissionInboundHooks`, `intake: false`): it writes to the customer from
  the hosting number. A group without its contact is never swept: a phone may
  still hold what an erased customer wrote.
- **After the end (267).** A later status is stored on the ENDED group
  and on the case timeline (`case_detail_log`), never moving a closed
  case. Until WhatsApp is closed, a customer's message rings those on the
  list at the end (else the case's agent) and is unread while that bell is.
  Since 308: whoever may read the group (`sg_can_read`) is rung with it; an
  agent who lost it is rung with the customer's page (`contact_id`,
  `meta.ended`, followed by `hrefFor` and `push_bell_url`) only if
  `sg_user_sees_contact` (restates `contacts_select`: change both); the owner
  and admins when nobody on the list may read it. `verify-sg-fixes.sql`,
  `verify-sg-ended-and-joined.sql`.
- **Inbound** group messages arrive through `processInboundEvent`, joins and
  leaves through each webhook route, and are
  stored idempotently on `(group_id, wa_message_id)`; they never reach
  `messages`, flows, automations or the AI. On an OpenWA number everybody may
  be hidden behind an `@lid`, the customer too: `openWAPhoneOf` asks the
  gateway for the number before anything is matched by phone, and
  `getGroupWithPhones` does it for a group's members.
- **Never an ordinary group (299).** A `whatsapp_groups` row with the same
  WhatsApp id is nobody's; access is this module's alone. Removing access
  takes out the number `staff_removal_phone` gives, whoever they are now.
- **Detach on delete:** `channel_id` / `contact_id` are ON DELETE SET NULL;
  a detached group refuses sends (`NUMBER_REMOVED` / `CONTACT_REMOVED`).
- **Consent:** opt-out and do-not-contact refuse create and sends; there
  is no opt-in register.
- **Cron:** the automations cron every 2 minutes (`cron.ts`): pending
  creates, stale sends, close retries. Idle ending is off. One failure of a
  number (`isNumberFailure`: network, 5xx, 401; never a refusal about one
  group or an unsettled create) skips it for the run, creates, closes and
  membership reads alike, and work that failed before goes last and rotates
  (`failedLast`), so neither a number nor a group starves the rest. A close
  on a disconnected number is deferred, never asked: its 404 means "closed".
  A close leaves only an empty group: hidden `@lid` members are removed too,
  never one that could be us (`planClose`), and anyone left makes it an error.
  `verify-submission-groups.sql` asserts the SQL.
- **The pace (457, 477).** `api.createGroup` is called only with a slot from
  `wa_group_spaced_slot` (`pacing.ts` sends the limits: 10 min, 4 an hour,
  20 a day per number, and 15 min since the workspace's last one on ANY number,
  30 in the slow week: the product owner's "only create in a safe interval",
  2026-12-23), taken in `createPending` after the claim, the
  consent re-check and the adopt lookup; no slot or an unreadable pace means
  no create. 476 gives none in the workspace's quiet hours, while they are
  enforced (`private.wa_group_quiet_until`). When the phones take turns, a run
  makes at most one group and the wait is that of the first number to be free. The wait is stored in `wa_create_error`
  (`waitingForPaceText` ↔ `paceWaitUntil` in `wa-errors.ts`) and is not a
  failure: never in `failedChannels`, never a stand-in move, not last in
  `failedLast`, no Try again, and 457's restated webhook trigger (134's)
  sends no `submission_group.failed` for it. A slot is voided only after a
  definite refusal (`refusedCreate`); a spent one holds the next phone back
  like a group, so a refusal by WhatsApp itself (`asked`) is a failure, never a
  wait: the group would keep its place and block the queue. 477 asks 457's `wa_group_create_slot`, the pace of one number,
  which the app no longer calls itself. `verify-wa-group-create-pace.sql`,
  `verify-groups-apart.sql`.
- **Rest, then slowly** (the product owner's rule, 2026-12-22). A number
  linked less than a day ago makes no group, and one an hour, 5 a day for a
  week after that (`groupPaceOf`). Since when it is linked is 464's
  `status_changed_at` (`numberLink`), which a number coming back without a
  scan sets too (an OpenWA number's short reconnect as well). The stored status lags a fresh link by up to five minutes,
  so nothing is ever made on a number stored as disconnected, whatever its
  gateway would say: the group stores `NUMBER_DOWN_TEXT`, a wait like the
  pace's for the screens and the queue (`createWaits`), but one that is in
  `failedChannels` and that `submission_group.failed` does report. The event
  is sent whenever the stored reason changes, so a run must not swap reasons
  back and forth: `noteWait` replaces only an outdated wait ("disconnected",
  a time that has passed, or one later than the next turn), read again under
  the claim. A wait can last days, so `retryPending` reads up to
  500 groups. An attempt without an answer, or one that died, may have made
  its group; while its number has no slot it is looked for every half hour
  (`lookFor`), and a look that settles nothing leaves the row as it was. A
  create that is `Stopped` never waits: only a person's Retry goes on with it.
- **Every Compass group gets its case** (`open-case.ts`): POST opens it
  (never failing the request), PATCH opens a missing one before the sync
  (a failure is a 500; `NO_AGENT`, an ENDED group, goes on without), and
  the cron opens it for ACTIVE groups with a `created_by_key`, an agent
  and no case, once they are 2 minutes old: earlier it would beat the POST
  that names the bank, and with it the lead of that bank.
- **PATCH status:** a status the case could not take is a 500 (Compass
  retries), never a swallowed error; the repeat meets an ENDED group and
  re-applies it, which the SQL makes harmless (a case at a final stage is
  left alone; the same `changed_at` is not stale). Only the read-back is
  best effort.
- **Without a group (136).** `submission_groups.wa_mode` ('group' |
  'none') is fixed at creation; a 'none' row has no number, is never
  claimed or sent into (`NO_WHATSAPP_GROUP`), and `sg_end` still ends it.
  New submissions are 'none' while
  `case_account_settings.submission_whatsapp_groups` is off (the default).
  `verify-submission-no-whatsapp.sql`.
- **Customer name (141).** `submission_groups.customer_name` is the
  request's `customer.name`, set by `sg_open` at creation only; the case
  screens show it, else the contact's name (contacts are never renamed).
  `verify-submission-customer-name.sql`.
- **Unread, bell, team leader (173).** `submission_group_reads` is a
  per-person marker written only by `sg_mark_read`, which also reads that
  person's `submission_group_message` bells for the group and refuses an
  ENDED group the caller may not read (308: opening the archive clears it;
  the list answers those groups as `ended_unread`). `sg_unread_by_group` / `sg_unread_count` count inbound
  messages (146's 7-day rule). A trigger rings a customer's message to
  the agent and coordinators, bank holders included, once per person per
  group while unread; the customer's text never goes in the bell. On an
  ACTIVE group a live leader of the case's agent counts as `team_lead`
  after a real open row and before 163's bank holder
  (`sg_leads_group_agent`, service role only; 446: an agent who has left
  keeps their last team's leader); `openAccessLabel` and
  `impliedLabel` are its TS mirrors. A reassign moves access
  (`cases_move_group_access`; a failure there warns and never fails the
  reassign). The type lives in
  `notifications_type_check`, `push_bell_url`, `hrefFor`, `PUSH_KINDS` and
  `kindGroup`: change them together. `verify-submission-group-reads.sql`.
- **Who gets a group.** A new submission opens `wa_mode 'none'` when the
  agent is a coordinator, an owner or an admin (`isAdminAgent`), or has no
  usable number; an unknown email stays `422 unknown_user`.
- **Invites and joining (174).** `createPending` sends a refused customer
  the invite, on every create path, and `resendInvite` backs the page's
  button (10-minute limit, read from `invite_sent_at`).
  `customer_membership` is 'unknown' / 'joined' / 'absent', written only by
  `sg_note_customer_membership`: creation, the webhook's participant
  events, a trigger on a customer message, and the cron's participant
  read (`sg_membership_due`, 6 hours). A hidden `@lid` number never reads
  as absent. `verify-submission-group-membership.sql`.
- **Adopt before re-creating.** After an unconfirmed create (timeout, 5xx, no
  id, or a lapsed claim) `createPending` lists the number's groups WHOLE and
  adopts the one that can only be this submission's; no match in a whole list
  allows a create, anything else does neither. The count lives in
  `wa_create_error` (`unconfirmedError`); after 5 only an admin's Retry goes on.
