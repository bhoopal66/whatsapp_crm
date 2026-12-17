# Case desk

The case desk (migration 220, `/desk`) is where staff hand documents and
information for bank cases to the coordinators. Every upload is one
**intake item**. An upload whose details are complete is filed at once;
anything else waits in a **sorting queue** for a person. It is a port of
the outside package's release 035 (modules 035a, 035b and 035c), fitted
to this repo's cases.

## Numbers

- A company is identified by its **trade licence number** (stored
  upper-case with spaces and dashes removed). One company request is an
  **application**, numbered `TC-YY-NNNNN` from one counter per workspace
  that never restarts by year (`YY` is the opening year in Dubai, for
  display only). Numbers are gapless: a refused open does not use one.
- Each bank in an application is its own case, numbered
  `TC-YY-NNNNN-BBB`, where `BBB` is the bank's three-letter **desk code**
  (Case desk → Desk codes, owners and admins). A second case of the same
  application at the same bank is `BBB2`, up to `BBB9`. A bank keeps its
  desk code once it has numbered cases.
- The **caption code** is the short form staff write: the application
  number without leading zeros, the bank part, and one check character,
  e.g. `1RAK1`. Any single mistyped character is refused (the check is a
  Luhn mod 36 over `NNNNN` + bank part), so a typo never files a
  document to another case.
- Cases opened before 220, or outside the desk, have no number; upload to
  them through the case page as before.

## What a desk case is

A desk case is an ordinary **lead** (migration 130): it opens at
*Interested* in the uploader's name, for a CRM **contact**, with lead
source `desk`. It needs a contact because every case file lives in that
contact's customer folder (178–181). The rest of the case tools work on
it unchanged, and a later submission from Compass attaches to it as to
any lead. One open lead per contact and bank still holds: a contact who
already has an open lead at that bank for another company or product
gets `CASE_CONFLICT`.

## Uploading

Any live staff member (agent and up) uploads. An upload says what it is:

| Kind | Needs | Files to |
|---|---|---|
| Pending document | a case number or caption code, a file | that open case |
| Information | a case number or caption code | that open case |
| New case | bank, company legal name, trade licence, product, customer contact | the company's case at that bank (opened, or joined) |

- A **caption** is optional shorthand and fills only the fields left
  empty: `4271RAKD ejari`, `INFO 4271RAKD customer travelling`,
  `NEW RAK Kite Trading 1234567` (`RAK` is the desk code).
- Files: PDF, JPEG or PNG, up to 10 MB; the bytes must match the type.
  They are stored in the private `case-files` bucket at
  `intake/<item id>/<sha256>.<ext>` and, once filed, recorded as the
  uploader's staff upload in the contact's folder, so the NAS worker
  copies them like any other case file. They land **unclassified**; the
  case team classifies them on the case page.
- Anyone holding a valid case number or caption code may upload to that
  case, even if it is not theirs: the code is the proof, and the file
  lands unclassified for the case team to review.
- A new case joins an existing one only under the company's own legal
  name (case and spacing ignored). The licence on file under another
  name waits as `CASE_EXISTS_NAME_MISMATCH`.
- The same bytes filed twice to one case become a **duplicate** of the
  first upload; no second file is registered.
- Each upload carries an idempotency key; resending it returns the first
  result.

## Waiting and sorting

An upload that cannot file waits, oldest first, in the queue of its bank
(the bank given, or the case's bank), or in the **no-bank queue**, with a
reason: `NO_KIND`, `NO_CASE`, `NO_CONTACT`, `NO_FILE`, `CASE_NOT_FOUND`,
`BANK_MISMATCH`, `CASE_EXISTS_NAME_MISMATCH`, `COMPANY_RESTRICTED` (the company, or the
open case's customer, is not the uploader's to see), or the refusal that
stopped it.

- **Who sorts.** Owners, admins and team leaders sort every queue,
  including the no-bank queue. A coordinator — a live agent or team
  leader holding a bank in Settings → Coordinators (133) — sorts that
  bank's queue only. There is no separate desk roster: the bank holders
  are the desk, and 161 already lets them read and work that bank's
  cases.
- **Sorting** files the upload to an open case of a bank the sorter
  sorts and that they may work (a bank holder is its coordinator by 161;
  a team leader works only their team's cases, so filing into another
  team's case, or looking it up, answers as not found). No case is
  pre-selected: the screen shows the case's number, bank and company
  first, and a company-name mismatch needs the case number typed.
  Sorting can also open the company's case (in the uploader's name; a
  sorter holding the bank is named its coordinator), or reject the
  upload with a reason the uploader sees.
- **Retag.** Only the uploader may correct the details of their own
  waiting upload; it is routed again.
- **My uploads** shows each upload's fate.
- **Overview** (team leaders and up): per bank, how many hold it, how
  many uploads wait and the oldest's age, with an alert:
  `no_coordinator` (nobody holds the bank) › `lead` (over 4 hours) ›
  `second` (over 2 hours) › `none`. The two thresholds are the package's
  and await the owner's confirmation.

## Company contacts

Migration 229 (design 035 D1). A company is not a phone number: the
**Companies** tab lists who acts for each company, with a role
(owner, PRO, accountant, other) and an **authorised** flag.

- **Many to many.** One PRO's phone may act for several companies, and a
  company has several people. A CRM contact is one phone per workspace,
  so linking a contact links its phone.
- **Automatic link.** Opening a desk case links the case's contact to
  the company (role *other*, not authorised, shown as *From a case*).
  Existing desk cases were linked once when 229 was applied. The link
  never fails a case write.
- **A fact, never a grant.** A link opens no case, chat or contact to
  anyone. WhatsApp routing (a later slice) reads it and never files a
  document by phone alone: a phone that acts for more than one company
  goes to a person.
- **Who.** Anyone who can read one of the company's cases sees its
  people; anyone who can write one (its agent, the bank's coordinator)
  and team leaders and up change them. Only contacts you can see can be
  linked. Someone with no case of the company gets *Company not found*,
  as for an unknown one.
- **Privacy.** The links are in a customer's PDPL export and are kept on
  erasure (KYC: who acted for a company account); the contact itself is
  anonymised as before.

## One document, several banks

Migration 231 (design 035 D5, D11, D13). Under Companies, **Banks and
documents** shows a company across its banks.

- **Every case, stage only.** Anyone who can read one of the company's
  cases sees all of them with their stage, never another bank's files,
  notes or reasons.
- **Stored once, linked per bank.** A file of a case you can open can be
  linked into another open case of the same company that you can change.
  Nothing is copied: the other case gets its own row with its own
  status, so a rejection at one bank never touches another.
- **Consent per bank.** Linking into another bank's case needs the
  company's consent for that bank, recorded with its evidence (for
  example "WhatsApp reply 21 Nov: yes") and revoked with a reason. The
  history is kept; nothing is deleted. A WhatsApp reply is enough
  evidence, and every bank's agreement allows reuse (owner's decision,
  28 Nov 2026; see Legal decisions below).
- **The database refuses a cross-customer file** on every insert, by
  any writer: a case file must be the case customer's document or, for a
  desk case, a document of a person who acts for the same company.

## WhatsApp routing and the tray

Migration 230 (design 035 section 4). **Off by default:** an owner or
admin switches it on under Case desk → Desk codes → WhatsApp routing.

When a customer sends a document 1:1, it is first kept in their document
archive as before. Then the desk decides, and **never by phone number
alone**:

| Evidence | Effect |
|---|---|
| E1: the customer replied to one of our messages that names a case number | file to that case |
| E2: the caption carries a case number or caption code (check character verified) | file to that case |
| E4: the sender acts for one company, which has exactly one open case | file to that case |
| E1 and E2 name different cases, several codes, several companies or several open cases without E1/E2 | tray, every open case listed, none chosen |
| the chosen case belongs to another person (a PRO sending for the owner) | tray: a person files it |
| the sender acts for no company | ignored, unless it arrived on a **desk number**: tray |

- An automatic filing is the system intake (`registered_by` empty), the
  file then waiting *unclassified* on the case like any other.
- **Staff on WhatsApp.** A document from a staff member's saved WhatsApp
  number (Settings → Members, the coordinator number) becomes a desk
  upload in their name, tagged from its caption exactly like the upload
  form's caption field (`4271RAKD ejari`, `NEW RAK Kite General Trading
  12345`); what the caption does not settle waits in the sorting queue.
  It shows under *My uploads* as arriving by WhatsApp.
- A document that could not be copied (a file type the desk does not take,
  too large, a passing storage error) still appears in the tray, marked
  "could not be copied", with where the original is. Only somebody who may
  write to a case can file into it from the tray. (Migration 303.)
- **The tray** (Case desk → Tray) shows the sender, the companies they
  act for, why the document is there, the document, and the candidate
  cases with their reasons (*quoted*, *case code*, *asked for a
  document*, *sender's own case*). Nothing is pre-selected. Team leaders
  and up see every item; a bank's holders the items with a candidate at
  their bank. Filing to a company the sender does not act for needs its
  legal name typed. Another person's document is copied through the
  desk intake in the sorter's name. Dismissing needs a reason; the
  document stays in the customer's archive.
- **Search the tray** by the customer's name (Arabic too) or phone
  number: the box narrows the items you already see, never more; a
  number matches its digits, so "+971 50" finds 97150…. (Migration 348.)
- **Duty owner and escalation.** A team leader puts someone on duty;
  new tray items carry them. An item still open after the delay
  (default 120 minutes, 15–1440) becomes one follow-up task for the duty
  owner (else the workspace owner), from the automations cron. The task
  names no customer.
- Not built yet: E5 (a case that asked for a document in the last 72
  hours) is not a candidate reason; nothing is sent back to the staff
  member who uploaded by WhatsApp (they see it under *My uploads*).

## The application across banks

Migration 233 (design 035 section 5).

- **Merged checklist** (Companies → Banks and documents): every
  document the company's open cases require, asked once against the
  strictest validity any bank sets, with each bank's own status for it
  (missing, received, checking, accepted, rejected, replaced). Only the
  cases you can open are columns; another bank's case shows only its
  stage, above.
- **Expiry and replacement tasks.** Every hour the automations cron
  looks at accepted files on open desk cases **not yet submitted**:
  one expiring within 14 days, one expired, or one another bank has
  since replaced with a newer accepted version. Each becomes one
  follow-up task for the case's coordinator (else its agent). Nothing on
  the case changes, and a submitted case is never touched.

## Ready for submission

Migration 366 (design v2: "all required documents passed, validity above
the bank minimum, pre-submission checks passed, coordinator sign-off.
Then the existing packet build.").

- **The Ready check** is the last row of the merged checklist: for each
  bank case, **Ready**, or what still stands in the way. A case is ready
  when every document its checklist requires has an accepted file
  (a newer rejected version counts against it), each still valid for the
  bank's minimum on today's Dubai date (a file with no expiry date is
  valid), and a person approved the case review (Cases → the case file
  reviewer) **after** the newest accepted file. A case with no required
  documents is never ready. The sign-off counts only if it came after
  the newest file **passed** its checks. With the reviewer off no
  sign-off can come, so the documents alone decide and the check says
  the sign-off was not asked.
- **The gate** (Settings → Case desk → *Build the case file only when
  ready*), owners and admins, **off by default**: when on, the case file
  (packet) of a desk case is built only once its Ready check passes; the
  build is refused and the case page says why. Turning it on needs the
  case file reviewer on. It holds every build path (the build, its
  reservation and its record), and only desk cases.
- The submission itself still comes from the submission tracker: the
  gate holds the packet, not the tracker.

## Daily reminder to customers

Migration 234 (design 035 D9). **Off by default.** An owner or admin
switches it on under Desk codes → Daily reminder to customers, naming an
**approved utility** template whose text uses `{{1}}` for the
application number and `{{2}}` for what is missing, for example:
"Application {{1}}: still needed: {{2}}. Reply STOP to pause reminders."

- **One message per company per Dubai day at most**, from the send hour
  (default 10:00) until 21:00, only while a case is open and not yet
  submitted and a required document is missing or rejected. Each
  document is listed once: "All banks: Trade licence, Ejari. ENBD: KYC
  form".
- **Rhythm:** not again within the gap (default 2 days) of the last
  reminder, nor of the last document anyone from the company sent: a
  document resets it.
- **Who receives it:** an authorised person of the company (Companies
  tab), else the contact of its oldest open case, on their company chat
  and the chat's own number. Never a personal chat or number, never
  someone opted out or marked do-not-contact.
- **At send time** everything is checked again: the switch and the
  template, quiet hours (none before 08:00 or from 21:00 Dubai),
  opt-out, and the **daily cap of 3 automated messages per person**,
  counted across HR automated messages, these reminders, CSAT rating
  requests (346) and the messages about approved cases that are not
  funded (451). A reminder over the cap is cancelled. A send whose result
  never came back is marked *unconfirmed* and never resent.
- **STOP:** replying STOP (or *unsubscribe*, *توقف*, *إيقاف*) to a
  reminder received in the last 30 days opts the person out.
- At most 5 reminders go out per 5-minute pass. On a Whapi or OpenWA
  number the number's daily limit of new chats applies (Team activity's
  limit for automatic senders): over it the reminder fails with
  `number_daily_limit` and may queue again the next day (263). Opt-out and
  do-not-contact are checked again right before each send (`opted_out`).
- A reminder is a service message, not marketing (owner's decision,
  28 Nov 2026), so it needs no marketing opt-in; STOP, opt-out and quiet
  hours still apply. Since 346 HR automated messages, reminders and CSAT
  requests all count each other toward the one cap of 3 a day.

## Coordinators, leave and cover

Migration 232 (design 035 revision A: each bank has one or two
coordinators). Under Overview → **Coordinators and cover** (team leaders
and up):

- Owners and admins name each bank's **primary** and **second**
  coordinator from the people who hold that bank (Settings → Members).
  Someone who stops holding the bank loses the role.
- **Leave** is entered by the person or a team leader and up (first and
  last day, Dubai dates). It changes no access. Every staff member sees
  their own under My uploads → **My leave** (347), where they add, change
  and cancel it; an agent never sets anyone else's.
- **Who covers today:** the primary, else the second, else the lead
  (the desk duty owner, else the workspace owner).
- **Queue alerts** (instead of load caps): when a bank's sorting queue
  has an upload waiting over 2 hours, the second coordinator (else
  whoever covers) gets a follow-up task; over 4 hours, the lead does. The
  no-bank queue goes to the lead at 2 hours. One task per bank, level
  and Dubai day, from the automations cron.
- **The Overview tab** (team leaders and up, 366, design 8.7) shows per
  bank its primary / second coordinator, uploads waiting and the oldest's
  age, files waiting for their checks on its open desk cases (*To
  verify*), its cases not yet submitted that pass the Ready check
  (*Ready*), and the status: OK, *No second coordinator*, over 2 hours,
  over 4 hours, or *No coordinator*. *To verify* counts submitted cases
  too: a document the bank asks for later still needs its checks.
  Under the table, one line about Jev: the banks it is on and in shadow
  for (off banks are not named), and its Strong precision over the last
  7 days (of the Strong answers a sorter has since decided, how many
  matched) beside the workspace's target, green at or above it and amber
  below. With nothing decided yet it says so. Owners and admins get
  **Turn off**, which switches Jev off for the workspace and keeps the
  target; switch it back on in Settings → Case desk. When Jev's settings
  cannot be read the line is left out and the table is unchanged.

## WhatsApp groups linked to a bank

Migration 355 (the CC group wall). The link is set from the group wall
screen (`docs/whatsapp-groups.md`, "Group wall").

- **Link.** Owners, admins and team leaders who can see a WhatsApp group
  link it to one bank (`desk_group_link_set`; several groups may feed one
  bank; no bank removes the link). *Intake* and *replies* are separate
  switches, replies only with intake (`INVALID`). A submission group's
  mirror is never linked (`GROUP_NOT_FOUND`, as for a group the person
  cannot see); an unknown bank is `BANK_NOT_FOUND`. A WhatsApp group is
  linked through ONE of our numbers only (`GROUP_ALREADY_LINKED`: unlink
  it on the other number first), as each number keeps its own row for the
  group and would otherwise file and reply twice.
- **Who posted.** `desk_group_staff_for_phone` answers the one live staff
  member (agent and up, not deactivated) whose saved number has the
  sender's digits; none, or two people on one number, is nobody.
- **What became of a file.** `desk_group_intake_record` keeps one row per
  group message: an outcome (`filed`, `new_case`, `queued`, `duplicate`,
  `refused`, `unknown_sender`, `no_copy`, `file_type`, `chat`), a reason
  code (never free text) and the desk upload it became. The first record
  wins; a message of an unlinked group is `NOT_LINKED`.
  `desk_group_outcomes` reads the upload's state *now*, so a queued file
  a coordinator files later shows filed, with its case number.
- **Replies.** `desk_group_reply_claim` hands out a reply at most once per
  message, only while the link has replies on and the outcome is one the group is
  told of (not `chat`, `unknown_sender`, `no_copy` or `file_type`);
  `desk_group_reply_settle` records sent (with our message id) or failed.
  A failed reply is not retried.
- **The wall.** `desk_group_wall` gives, per linked group the person can
  see (others are left out without an error), the bank and its desk
  code, the primary and second coordinator, the bank's files filed today
  (Dubai day, any channel), its sorting queue and oldest wait, and the
  alert: `no_coordinator` (no primary and no second) first, then `lead`
  at 4 hours, `second` at 2 hours.
- Who sees a group is the groups screen's rule (owner and admin every
  group; otherwise the groups the person, or for a team leader their
  team, created or manages), staff only: viewers and bank guests see
  nothing here. `verify-desk-group-intake.sql`.

### Files posted in linked WhatsApp groups

Once a group is linked with intake on, every file posted in it goes
through the desk exactly as if the poster had sent it to the desk on
WhatsApp themselves: tagged from its caption (`4271RAKD ejari`,
`NEW RAK Acme Trading 12345`, `INFO …`), filed when the caption settles
it, otherwise waiting in a sorting queue. A caption that names no bank
gets the group's bank.

- **Who must have a saved number.** The poster is matched by phone to
  the one live staff member (agent and up) whose saved number
  (the coordinator number in Settings → Members) has those digits. Anyone
  else, two people sharing a number, or a member WhatsApp shows only as a
  private id (`@lid`), is treated as not a staff number: recorded as
  *sender not recognised*, and nothing is filed.
  Customers and bank staff in the group are never filed.
- **Whapi needs mirroring on.** The desk reads a file only from this
  install's own storage. A Whapi number copies group files only when the
  number's "mirror inbound media" setting is on; without it the file keeps
  Whapi's link and is recorded as *no copy*. Company OpenWA numbers always
  copy.
- **Accepted types.** PDF, JPEG and PNG, checked by their content, up to
  the desk's upload limit. Anything else (a video, a voice note, a Word
  file) is recorded as *file type* and left in the group.
- **Text is not recorded.** Only files; the wall shows text as chat.
- **Redelivery is safe.** The desk upload's id comes from the WhatsApp
  message, so a message delivered twice, or seen by two of the
  workspace's numbers in the same group, is one upload.
- **Replies are off by default.** With replies on, the desk answers the
  file in the group, quoting it, in plain words: "Filed to
  TC-26-00412-RAK as Ejari.", "New case TC-26-00431-RAK opened. Caption
  code 431RAK5", "Sent to the RAKBANK sorting queue: <reason>.",
  "Already on this case - nothing more to do.", "Could not file:
  <reason>." Never for a sender not recognised, no copy or file type. A
  reply goes out at most once per message and is not retried.
- **Anti-ban limit.** Replies share the group's budget of 20 messages a
  minute with staff sends; over it, the reply is skipped (recorded as
  failed) rather than queued.

### Link settings

A team leader, admin or owner links a group from its column on the
group wall: **Link to a bank** on an unlinked column, **Link settings**
on a linked one. The dialog picks the bank (the desk's bank list; *Not
linked* removes the link) and has two switches: **File documents posted
here** (intake) and **Reply in the group with the outcome**, which stays
disabled until intake is on. Replies are off by default; they share the
group's 20-messages-a-minute budget, and a Whapi number needs media copy
("mirror inbound media") on before any file can be filed. A refusal is
shown in plain words (not allowed, group not found or hidden, bank gone,
replies without intake). The routes are `GET`/`PUT /api/desk/group-links`
(`PUT` body `{ groupId, bankCode | null, intakeEnabled,
repliesEnabled }`), `GET /api/desk/group-wall?ids=` (at most 8 groups)
and `POST /api/desk/group-wall/outcomes` (`{ messageIds }`, at most
500); all pass the caller's active account, and the database decides
who may link and which groups are seen.

## Follow-ups and suggestions

Migration 235 (design 035 D8 and D12).

- **My worklist** shows a *Case desk* card with what waits for you:
  WhatsApp documents in the tray you may sort, uploads in your sorting
  queues, your own uploads still waiting for tags, and desk follow-up
  tasks assigned to you (tray escalations, queue alerts, document
  expiry), each with the oldest age.
- **Suggest a case** (Tray): Jev reads the document's type, file name
  and caption and the candidates' bank, product and missing documents
  (never a company or person name) and names the most likely case with
  how sure it is. It is advice only: nothing is filed, linked, sent or
  changed, and the case is never selected for you. No suggestion when
  the workspace has no Jev access or its AI safety checks switch
  (Settings -> AI safety checks) is off, the check fails, it is under
  60% sure, or two cases are within 10 points of each other. Each person
  may ask 20 times a minute.

## Jev on uploads (shadow first)

Migration 367 (design v2 section 7). **Off by default.** Settings → Case
desk → *Jev suggestions on uploads* (owners and admins): the workspace
switch, then per bank **Off**, **Shadow** or **On**.

- **Shadow:** Jev answers each upload waiting to be sorted (what it is,
  which bank, which document, whether every page is legible and the
  document complete, whether an *information* upload needs action) and
  the answers are stored, but **nobody sees them**. An upload with no
  bank is only ever judged in shadow.
- When a person files or rejects the upload, their choice is stored
  beside Jev's (kind, bank, document), so its precision can be measured
  per question and bank.
- **On** shows a *Strong* or *Possible* band only for a question whose
  thresholds an owner or admin has set from that measurement (no
  threshold, no band). The design's default target: a Strong answer is
  right at least 98 times in 100 (an assumption for the owner to
  confirm).
- **Daily precision check:** over the last 7 days, if a question's
  Strong answers that a person has since decided number at least 20 and
  are right less often than the target, Strong is switched off for that
  question (Possible still shows) and the desk lead gets a follow-up
  task. Setting the question's threshold again brings Strong back.
  Uploads already waiting follow at once (383): the band in the sorting
  queue is always the one the answer earns under the thresholds as they
  are now, so a demoted Strong answer reads Possible (or disappears) and
  a threshold changed since applies too. An answer that earned no band
  when Jev gave it is never shown.
- Stored: the question and its version, a hash of what was sent, the
  answer as an option label, the probabilities, the band, whether it was
  shown, the person's decision and how long Jev took. **No document
  text, file name, caption or note** is stored with it. What is sent is
  text only (never the file), with passport, Emirates ID and IBAN
  numbers and dates of birth masked, through the AI transfer register.
- **Re-scans (394):** Jev also asks whether a new file is the same
  document as an earlier version, re-scanned. It compares the new
  file's text with up to three earlier PDF versions of the same document
  on the case, newest first, and never with a file that has the same
  bytes (that is code's to see). It asks this in two places: an upload
  waiting to be sorted that names a case and a document (with no kind, a
  bank mismatch, or a filing that failed), and a file **filed onto a
  case**. A file filed
  straight onto a case never waits in the queue, so this is where most
  re-scans arrive. For filed files, a classified PDF from the last 7 days
  on an open case is checked while its bank is in shadow or on. In mode
  On, the case's **Files** shows *"Jev: v3 looks like a re-scan of v2"*
  with its band under that document. Whoever may change the case answers
  *It is a re-scan* or *It is not*, and that answer is what the daily
  precision check measures for J9. Until people answer, J9's Strong band
  is never checked, so start J9 with a Possible threshold only.
- Jev never files, links, rejects, marks a duplicate, changes a stage or
  sends anything.

## Rules held in the database

- Tables (`desk_bank_codes`, `desk_customers`, `desk_number_seq`,
  `desk_applications`, `intake_items`, `intake_item_events`) force RLS
  with no policy and no grants. Every access is a SECURITY DEFINER
  function granted to the service role only; the API routes call them
  with the caller's id and **active** workspace.
- An item's state changes only through `intake_set_state`, which appends
  one `intake_item_events` row each time; the event log is append-only.
- `supabase/ci/verify-case-desk.sql` asserts the numbering vectors (the
  same as `src/lib/desk/case-number.test.ts`), gapless numbering, the
  routing rules, duplicates, scope and the closed tables.
- `desk_customer_contacts` (229) is closed the same way; links change
  only through `desk_customer_contact_set` / `_remove`.
  `supabase/ci/verify-desk-customer-contacts.sql` asserts the automatic
  link, who may read and change, one phone across two companies, the
  privacy export and the closed tables.
- `desk_tray` and `desk_settings` (230) are closed the same way; the
  tray changes only through `desk_tray_file` / `_resolve` / `_dismiss`
  and the router. `supabase/ci/verify-desk-whatsapp-routing.sql` asserts
  the evidence order, the tray rules, escalation, privacy and the closed
  tables.
- `desk_doc_consents` (231) is closed the same way and append-only (a
  row is only revoked, once). `case_document_files_same_customer` guards
  every insert into `case_document_files`.
  `supabase/ci/verify-desk-shared-documents.sql` asserts the refusals,
  consent, per-case status, stage-only visibility and the register.
- `desk_bank_roles` and `desk_leave` (232) are closed the same way.
  `supabase/ci/verify-desk-bank-cover.sql` asserts roles, leave, cover
  and the alert levels.
- `supabase/ci/verify-desk-application-view.sql` (233) asserts the
  checklist's union, strictest validity, readable-only columns and the
  document task kinds.
- `desk_digest_settings` and `desk_digest_outbox` (234) are closed the
  same way. `supabase/ci/verify-desk-reminder-digest.sql` asserts the
  switch, the template rule, one a day, the summary, the gap and reset,
  quiet hours, opt-out, the cap and STOP.
- `supabase/ci/verify-desk-worklist-suggest.sql` (235) asserts the
  worklist counts per role and that the suggestion input carries no
  names and only what the sorter may see.

## API

All under `/api/desk`, session-authenticated, sales departments only.
Refusals answer `{ error, code }`.

| Route | Who | Does |
|---|---|---|
| `POST /intake` (multipart) | staff | upload |
| `GET /intake` | staff | my uploads |
| `POST /intake/[id]/retag` | the uploader | correct a waiting upload |
| `GET /queue[?bank=]` | sorters | the sorting queue |
| `GET /lookup?ref=` | sorters | confirm a case before filing |
| `POST /intake/[id]/file` | sorters | file to a case |
| `POST /intake/[id]/new-case` | sorters | open the company's case |
| `POST /intake/[id]/reject` | sorters | reject with a reason |
| `GET /overview` | team leaders and up | queue overview, with 366's coordinators, to verify and ready |
| `GET /banks`, `PUT /banks/[code]` | staff / owners and admins | desk codes |
| `GET /companies?q=` | staff | find a company you can see (licence or name) |
| `GET /companies/[id]/contacts` | readers of a company's case, team leaders and up | its people |
| `PUT`, `DELETE /companies/[id]/contacts/[contactId]` | writers of a company's case, team leaders and up | link (`{ role, authorised }`) or unlink |
| `GET /companies/[id]/overview` | readers of a company's case, team leaders and up | cases (stage only), your files, consents |
| `PUT`, `DELETE /companies/[id]/consents/[bank]` | writers of a company's case, team leaders and up | record (`{ evidence }`) or revoke (`{ reason }`) |
| `POST /files/[fileId]/link` | readers of the file's case who can write the target | `{ caseId }` |
| `GET /companies/[id]/checklist` | readers of a company's case, team leaders and up | the merged checklist |
| `GET /companies/[id]/ready` | the same | each readable case's Ready check (366) |
| `GET /gate`, `PUT /gate` | staff / owners and admins | `{ on }`: build the packet only when ready (366) |
| `GET /digest`, `PUT /digest` | staff / owners and admins | `{ enabled, templateName, language, sendHour, gapDays }` |
| `GET /worklist` | staff | what waits for you at the desk |
| `POST /tray/[id]/suggest` | who may sort the item | a suggested case, advice only |
| `GET /cover` | team leaders and up | roles, today's cover, leave |
| `PUT /cover/[bank]` | owners and admins | `{ role, userId }` |
| `POST /leave`, `PATCH /leave/[id]`, `DELETE /leave/[id]` | the person, team leaders and up | `{ userId, firstDay, lastDay, note? }` (PATCH: no `userId`) |
| `GET /leave` | any staff | the caller's own current and future leave (347) |
| `GET /tray[?state=&q=]` | team leaders and up, a candidate bank's holders | the tray |
| `POST /tray/[id]/file` | the same | `{ caseId, confirmCompany? }` |
| `POST /tray/[id]/dismiss` | the same | `{ reason }` |
| `GET /settings`, `PUT /settings` | staff / owners and admins | routing switch, desk numbers, escalation delay |
| `PUT /duty` | team leaders and up | `{ userId }` or `null` |
| `GET /judge`, `PUT /judge` | staff / owners and admins | Jev on uploads: `{ enabled, strongTarget }` (367) |
| `GET /cases/[id]/rescans`, `POST` | case readers / who may change the case | Jev's re-scan hints on the case's files; `{ fileId, comparedFileId, decision }` records yes or no on a file of that case (394) |
| `PUT /judge/banks/[code]` | owners and admins | `{ mode }`: off, shadow or on |
| `PUT /judge/thresholds/[question]` | owners and admins | `{ strong, possible }`, each null or (0, 1] |
| `GET /judge/precision` | team leaders and up | Jev's tallies for the last 7 days, per question, bank and band (367's `desk_judge_precision`) |

## Not built (known gaps)

- A refused or replayed upload with a file leaves its stored object
  behind (`intake/<item id>/…`, unreferenced).
- No function closes an application or merges two companies
  (`desk_customers.merged_into` is reserved).
- Not ported from the package: its `bank_desks` roster and 035d's desk
  visibility (the repo's bank holders, 133/161, already do both) and
  035e's judge shadow (the repo's Jev judgments cover it).

## Legal decisions (design section 8)

Answered by the owner on 28 Nov 2026. Confirm them with counsel before
relying on them.

1. **Consent evidence.** A customer's WhatsApp reply is enough evidence
   of consent to reuse a document for another bank. Built as is.
2. **Bank agreements.** Every bank's agreement allows reusing documents
   collected for another bank. No per-bank block is needed.
3. **Data role.** Taamul is the controller: it decides how customer data
   is used and answers export and erase requests itself (Privacy screen).
4. **KYC/AML retention.** Case records are kept with no end date, after
   the case closes too; an erase request never removes them. Built as is:
   no sweep removes bank cases or their files.
5. **Reminders.** A pending-document reminder is a service message, not
   marketing. Built as is (off by default).
