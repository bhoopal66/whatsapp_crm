# Submission groups

An external **submission application** opens one WhatsApp group per
submitted case, through the public API. The company's phone numbers make the
groups one after another; staff work them from the CRM. This is the operator
contract for module 018a (migration 115, `lib/submission-groups/*`). It is separate from
[WhatsApp groups](whatsapp-groups.md) (migration 114): different tables,
different screens, and nothing here reaches the inbox, flows,
automations, the AI or outbound webhooks.

## How the submission app triggers it

An API key with the `submission_groups:write` scope (and
`submission_groups:read` for lookups) calls `POST
/api/v1/submission-groups` when an agent submits a case. The contract is
in [public-api.md](public-api.md).

```json
{
  "submission_id": "SUB-10482",
  "customer": { "phone": "+971501234567", "name": "Jane Doe" },
  "agent_email": "agent@example.com",
  "coordinator_email": "coord@example.com",
  "team_lead_email": "lead@example.com",
  "coordinator_phone": "+971507654321",
  "subject": "Jane Doe - SUB-10482",
  "channel_id": "3f2c0c1e-0000-4000-8000-000000000000"
}
```

`customer.name` (Compass sends the company) is stored on the group
(`submission_groups.customer_name`, migration 141) and shown as the case's
customer; the CRM contact found or created by phone keeps its own name.

The internal Submission groups screens tag each group with its case's
bank: every list row, and the header of an opened group beside its name.
The tag is the bank's name in the workspace's bank list (Settings ->
Cases), else its code, filled with the bank's brand colour
(`src/lib/banks/theme.ts`; a bank without one gets a fixed colour of its
own). A group with no case yet, or whose case has no bank, shows none.

The list has three tabs. **Active** holds the cases still being worked
on. **Funded or unfunded** holds the groups whose case the bank approved
and which wait for Funded or Unfunded (see Ending): a group moves there by
itself when its status becomes Approved, and to **Ended** once Compass says
Funded or Unfunded or staff close the case. The tab shows how many of the
groups you see are in it, following the search and the bank filter, and a
green dot marks it, or Active, while it is not open and a group in it has
messages you have not read. A group opened from a link or a notification is
shown on its tab. In the API, `status=active&approved=yes` is that tab and
`approved=no` the Active one; `status=active` alone lists both. Every first
page also carries `tabs`: the ids of the groups that wait for funding
(`waiting`) and of those with unread messages (`unread`).

A bank filter beside the list's search (`GET /api/submission-groups?bank=
<code>`) shows only the groups whose case is at that bank, on every tab.
For an active group the bank is matched on the service role and the
caller's own access decides which of those groups they see, a batch of
100 at a time: matching through the caller's access to the case would
hide groups they reach only through the group's people list.

Only `submission_id`, `customer.phone` and `agent_email` are required. The
call is idempotent per `submission_id`: a repeat returns the existing group
(`200`). A new group answers `201`. If WhatsApp could not create the
group yet, the answer is `202` with `whatsapp.pending: true` and the
cron finishes it. Errors: `409 consent_required`, `422 unknown_user`,
`duplicate_user`, `no_whapi_number`.

When the case reaches a final status the app reports it with `PATCH
/api/v1/submission-groups/{submission_id}` `{ "status": "FUNDED" }`. An
`APPROVED` status does not end the group (see Ending).

## Without a WhatsApp group (migration 136)

Opening the WhatsApp group is a per-workspace switch,
`case_account_settings.submission_whatsapp_groups` (**Settings → Cases →
Open a WhatsApp group for each submission**), **off by default**; only
owners and admins change it (`case_settings_set_whatsapp_groups`).
Each row carries `submission_groups.wa_mode`, fixed at creation:

- `group` — everything on this page, as before 136 (every older row).
- `none` — the row is only the CRM's record of the submission: `ACTIVE`,
  with its customer contact but no hosting number (`channel_id` NULL),
  never a `wa_group_id`, never a create claim. `sg_send_begin` refuses
  it and nothing is stored: a case reply answers `409
NO_WHATSAPP_GROUP` ("This submission has no WhatsApp group"), a
  documents request `409 REFUSED` with `refusal: "NO_WHATSAPP_GROUP"`. `sg_end` works as usual: a final status ends the
  row and closes the case, with no WhatsApp close (`closed: false`,
  `close_deferred: false`).

A case filed by a coordinator is always opened as `none`, whatever the
switch: Compass names one person as both `agent_email` and
`coordinator_email`, or the agent holds banks as a coordinator
(`coordinator_banks`). They stay the case's agent. So is a case whose
agent is an owner or admin here: groups are for regular staff, meaning
agents and team leaders. A case whose
`agent_email` is not an active staff member here is refused
(`unknown_user`), so it gets no group and no case.

So is a case whose body `channel_id` names a number its agent may not use,
and, while the phones do not share new work ([below](#which-number-makes-the-group)),
one whose agent has no WhatsApp number they may use (every number is
allocated to other people): it opens as `none`, answered `201`, instead of
being refused. The server log names the agent, so an admin can allocate a
number for their later cases; a case already open keeps its mode.

With the switch off, a **new** submission is opened as `none`: staff
emails are still resolved (`unknown_user`, `duplicate_user`), but no
phone number is looked up (no `no_whapi_number`; a body `channel_id` is
ignored), consent is not
checked because nothing is sent to the customer, there is no invite, and
the answer is `201` (a repeat `200`), never `202`. With it on, a new
submission is a `group` row. Turning the switch on or off never changes
an existing row. The case page's Conversation tab says the case has no
WhatsApp group instead of offering a composer. The internal `/submission-groups` screens do the same: a `none` row
shows a "No WhatsApp group" badge instead of "Setting up", an info
banner instead of the pending, create-error and number-removed notices,
no composer and no Retry create (the views expose `wa_mode`; `pending` is
true only for `group` rows).

## Who is in the WhatsApp group

- the **hosting number**, one of the company's phones (next section);
- the **customer**, found or created as a contact by phone;
- every **coordinator of the case's bank** (`bank`) who has a saved
  WhatsApp number (Settings → Members, migration 142): live agents and
  team leaders set up as coordinators of that bank;
- optionally the **coordinator's own phone** (`coordinator_phone`).

The coordinator numbers are the bank's first, then `coordinator_phone`,
each once, never the customer's own number, at most 5 in all. They are
fixed when the group is created (`submission_groups.coordinator_phones`):
a coordinator added to the bank later does not join an existing group,
and a message from any of these numbers is logged as the coordinator's.
Groups-off submissions (`wa_mode 'none'`) look nothing up.

## Which number makes the group

WhatsApp blocks the phone that makes the most groups, so since migration 476
the linked company phones make them **one after another**. That holds while
they share new work (Settings → WhatsApp → Sending rules → **All linked
phones, shared evenly**, the default; `docs/whapi.md`):

- The number is chosen when the WhatsApp group is really made, not when the
  case arrives. The next group is made by the phone whose last one is longest
  ago, and one that has made none comes first.
- Whapi and OpenWA numbers take part, also those limited to certain people: a
  group belongs to its case, not to the people of a number. The official
  number, personal numbers, the number for automatic messages and those of HR
  recruiters do not.
- A phone that is disconnected, or rests after it was linked (see
  [The cron](#the-cron)), is left out. It has nothing to catch up on when it
  is back: it takes its turn like the others.
- They all keep the slowest pace among them, so that no phone makes more than
  the others: while one is in its first week, each makes at most one an hour
  and 5 a day, and two groups are made at least 30 minutes apart, whichever
  phones make them (see [The cron](#the-cron)).
- A number that is logged out, or whose gateway refuses it, gives way to the
  next one at once. When WhatsApp itself refuses the group, or the OpenWA
  gateway is older than 0.34, the group has failed: its page says why, those
  behind it go first, and it is tried again after them on the next phone.
- An attempt without an answer may have made the group. It is looked for on
  the number that was asked, and only when it is not there does the group go
  on in turn. Until that number is connected again, the group waits for it.

Without sharing, a group is made by `channel_id` if given (it must be a phone
number the agent may use), else by the agent's own number as a new chat would
pick it (allocation rules of migration 060), a connected one before a
disconnected one. While that is disconnected, it is made on another connected
number the filing agent may use (migration 441). With sharing, `channel_id`
is only the number the group is first given.

Once the WhatsApp group exists its number never changes.

The group's name is `subject` when Compass sends one; otherwise it
defaults to `<company> x Taamul Credit`, the company being
`customer.name` (the customer's phone when no name is sent).

If WhatsApp refuses to add the customer (privacy settings), the group
still exists and the group's invite link is sent to them 1:1 from the
hosting number (as plain text on an OpenWA number, and when the group has no
picture, which Whapi's rich invite needs). This holds however the group came to exist:
the first request, a repeat request, the cron's retry or an admin's
retry. A group created with no usable invite link records that as the
failure. That invite is the one message this module sends without
storing it: it appears neither in the group's log nor in the inbox. Its
outcome is recorded on the group (migration 118): `invite_sent_at` when it
went out, or the reason it failed, and the group page's header shows
"Invite link sent to the customer" or "Invite link could not be sent".
An owner, an admin or anyone with an open label on the group can send it
again with **Resend invite** in the group's details, on an active group
that has its WhatsApp group, number and contact. A customer who opted out
or is marked do-not-contact gets nothing, and so does one already in the
group. A resend within 10 minutes of the last attempt is refused, because
repeated sends risk the number being flagged. A failed attempt also waits
10 minutes, because it may have reached the customer. The window is spent
atomically before the gateway call (`sg_invite_claim`), so two clicks send
once. A group with no usable stored link fetches the
current one for that send.

## Adding another number (migration 211)

Anyone who can open an active group (an owner, an admin, or anyone with
an open label on it) can add another phone number to its WhatsApp group
with **Add number** in the group's details. `POST
/api/submission-groups/{id}/participants` `{ "phone": "+971…" }`.

- `sg_add_number_begin` decides, under the group's row lock: who
  (`sg_can_read`), the group's state (active, with a WhatsApp group and
  a number), the number itself (digits with country code, not the
  group's own number), consent (a contact whose number ends in the same
  9 digits and who opted out or is do-not-contact is refused, so a
  contact saved as `050…` still counts), one attempt per number at a
  time, and at most **10 attempts per group in 24 hours** (declined and
  failed ones count too), because adding people in bulk risks the number
  being restricted.
- Every attempt is logged in `submission_group_added_numbers` (who,
  which number, when, outcome), settled once by `sg_add_number_settle`:
  `added`, `refused` (WhatsApp declined, usually the person's privacy
  settings) or `failed` (the gateway call failed or never ran).
  `invited` is reserved; nothing writes it yet. An attempt nobody settled
  (the request was cut off) is settled `failed` / `unconfirmed` after 10
  minutes by the cron (`sg_add_number_sweep`). The table is service-role
  read only, like the rest of 115.
- When WhatsApp declines, the answer carries the group's invite link for
  the staff member to share. Nothing is sent 1:1 to the new number.
- `verify-submission-group-add-number.sql` asserts the SQL.

## Has the customer joined?

Each group with a WhatsApp group records whether the customer is in it
(migration 174). Staff see "Customer not in group" on the list rows only
when the customer is known to be missing from a live group, and the
detail card has a Customer row.

- **In the group** (`joined`): a `groups` webhook reports them added, the
  participant list names them, or they wrote in the group (a SQL trigger).
  It takes positive evidence: not being refused when the group was created
  proves nothing, so a new group stays unchecked and the cron reads its
  list within minutes.
- **Not in the group** (`absent`): WhatsApp refused them at creation, a
  webhook reports them removed or leaving, or the participant list shows
  only real numbers and none is theirs.
- **Not checked yet** (`unknown`): nothing is known. No warning is shown.

A refusal is matched against every form of the customer's phone (a `00`
prefix, a trunk `0`), because the number on file is not always the number
WhatsApp was given.

WhatsApp can hide a number behind an `…@lid` id, and such an id matches
nobody. If the customer is not listed and anyone in the group is hidden,
the customer could be that person: a hidden number never counts as
absence, and it clears an earlier **Not in the group** back to **Not
checked yet** (internally `unsure`, which is reported but never stored).
The same goes for a `groups` webhook adding a hidden number and a refusal
at creation that names a hidden id; a webhook removing a hidden number
changes nothing. An empty list or a group with no phone on file says
nothing, so the answer stays as it was.

The cron re-reads the participants of every ACTIVE group not marked
`joined`, once unchecked or six hours after the last check, at most 10
groups per account per run. This pass runs after every account's pending
creates and close retries, so it can never delay them, and it starts no
read once it has used 15 seconds; a single read gives up after 8 seconds.
A group on a disconnected number is stamped as checked without calling
the gateway, because a background check must never wake a stopped
channel. A read that fails stamps its group as checked too, and that
number is left alone for the rest of the run while other numbers carry
on; its remaining groups stay due. A group, number or contact that is
gone is stamped as checked. Every stamped group waits six hours like the
rest.

## The access list and labels

Staff are named by **login email**: the agent (required), optionally a
coordinator and a team lead. Each must be a live agent, team leader,
admin or owner of the workspace (never a viewer or bank guest), and one
person holds one label per group. The label (Agent, Coordinator, Team
Lead) belongs to the group, not to the person's account role. Owners and
admins can change the list on an ACTIVE group.

When a WhatsApp group is opened for a submission with a `bank`, every
coordinator of that bank is added to the list as a Coordinator too
(142), whether or not they have a saved number; someone the request
already names keeps the label the request gave them.

A coordinator of the case's bank (Settings → Members) also reads and sends
in that bank's **ACTIVE** groups as Coordinator without being on the list,
including groups opened before they were given the bank (163). Someone with
an open list row keeps their own label. Taking the bank away removes the
access at once. An ENDED group is unchanged: its archive is read only by
those who were on the list at the end.

The team leader of the case's agent also reads and sends in an **ACTIVE**
group as Team Lead without being on the list (173); once that agent has
left, the leader of their last team does (446). An open list row keeps
its own label, leading the agent comes before holding the bank, and an
owner or admin who also leads a team stays an owner or admin. An ENDED
group is unchanged here too.

### A staff member's saved number follows their access (migration 219)

A staff member's saved WhatsApp number (the coordinator number in
Settings → Members; only live agents and team leaders have one) is
linked to the access list both ways, on an ACTIVE group that has a
WhatsApp group:

- **Access given → number added.** After an admin adds someone to the
  list (`PUT …/access`), their saved number is added to the WhatsApp
  group unless it is already in. The list change is saved first and is
  never undone by WhatsApp: the response's `number` field says what
  happened (`added`, `already`, `none` for no saved number, `skipped`
  with a reason, `refused` when WhatsApp would not add them — share the
  invite link — or `failed`).
- **Access removed → number removed** (`DELETE …/access`), if it is in
  the group. A coordinator of the case's bank keeps reading and sending
  through 163 even without a row.
- **Number joins → access given.** When a staff member's saved number is
  added to the WhatsApp group (by **Add number**, or from a phone, seen
  through the webhook), `sg_staff_number_joined` opens a list row
  labelled Coordinator. An open row keeps its own label. A number two
  people saved, or a person no longer live staff, gets nothing.

Our own number and the customer's number are never added or removed this
way. Staff numbers are not customers: no consent check, and they do not
use Add number's 10-a-day allowance.

## Which number a message goes out from, and the prefix

What a staff member writes goes out from **their own WhatsApp number** when
that number is linked in the CRM, connected and in the WhatsApp group: as
they wrote it, with nothing in front. The hosting number being disconnected
does not stop it. Before each send the CRM asks that phone whether it is in
the group (for about 5 seconds at most). When the phone cannot say, the
message goes out from the hosting number if that is connected; if not, the
CRM goes by whether it has seen the group on the person's number. A message
the person's own number refuses is not sent from the hosting number instead:
the page says it was not sent.

When the hosting number is connected it receives the message too, as every
phone in the group does; the CRM knows it by WhatsApp's own key and does not
store it twice. If the gateway's answer to a send is lost, the message stays
"sending" until the person's own phone reports it, normally a moment later,
and is then marked as sent. Without that report it is marked as not sent after
10 minutes.

Everyone else's message goes out from the hosting number as
`Name (Label): text`, for example `Sam Ali (Coordinator): documents
received`. Automatic messages always go out from the hosting number too, with
no prefix. The label is the person's
label on the group's access list (Agent, Coordinator, Team Lead); an
owner or admin who is not on the list sends as `Name (Manager): text`
(migration 352).

## While the hosting number is disconnected

The page shows what the hosting number receives, and a disconnected number
receives nothing. Then the messages come from the phones of staff who are in
the WhatsApp group and have their own number linked in the CRM
(`own-phones.ts`): a few seconds after such a phone gets a message it is on
the page, with its file, once however many of those phones got it. The bells,
the case's response time and the customer's documents folder follow as for any
other message. The automatic questions about documents do not, because they
would go out from the disconnected number.

The cron looks back as well: to an hour before the number went down (a week
when that time is not known), and for a day after it is back. So what was
written before anybody noticed is not lost. A message that reached the CRM
more than 5 minutes after it was written shows both times, for example "Sent
Dec 18, 2026, 2:10 PM, arrived here 1:40 PM". A file waits up to 10 minutes
for our own copy of it.

What somebody types on the company phone itself is not shown, as always. If
WhatsApp hides that phone's number from every staff phone in the group, the
message does show, as one from an unknown number.

With no such phone in the group nothing arrives, and the page says that
messages may be missing until the number is linked again. Nothing is taken
over for a customer who was deleted from the CRM.

Once the number is linked again, what is still missing is read from the number
itself (migration 471, `docs/whapi.md`). The automatic questions about
documents are not asked for messages more than an hour old.

## Attachments and voice notes (migration 210)

Staff can also send a photo, video, document or voice note. The browser
uploads the file to the `chat-media` bucket under
`account-<id>/groups/` (not `staged/`, so the unsent-attachment sweep
never touches it) and posts `{ media: { kind, url, path, caption?,
filename?, mimeType? } }` to `POST /api/submission-groups/[id]/messages`.

- The server accepts only an upload of the caller's own workspace in that
  folder, and rebuilds the link on the app's public storage address
  before the gateway sees it: a link to any other host is never sent.
- From the hosting number the caption carries the prefix
  (`Name (Label): caption`); with no
  caption it is just `Name (Label)`. From the sender's own number the
  caption is only what they wrote. A voice note goes out as a voice note
  and is stored as `audio`; WhatsApp shows no caption on a voice note (the
  gateways drop it), so the customer sees only the number it came from.
- The row is written pending before the gateway call by
  `sg_send_begin_media`, under exactly the rules of the text send
  (`sg_send_begin`; both are wrappers over one body, `sg_send_begin_row`).
  The same per-person send limit applies, and consent, an ENDED group or
  a group without WhatsApp refuse it as they refuse text.
- Apply 210 in order, once: re-applying 115 or 136 afterwards restores a
  text-only `sg_send_begin` with the same rules, but `sg_send_begin_media`
  keeps working.

## Who reads and sends, and when

| State      | Read                                                                                                         | Send                                                                                                   |
| ---------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| **ACTIVE** | anyone on the open access list; the team leader of the case's agent; owners and admins of the workspace      | anyone on the open list; the team leader of the case's agent; owners and admins of the workspace (352) |
| **ENDED**  | owners and admins; a coordinator or team lead who was on the list at the end, for **60 days** after it ended | nobody                                                                                                 |

Since migration 352 an owner or admin of the workspace (not deactivated)
sends to any ACTIVE group without being on its list; their messages are
prefixed `Name (Manager):`, one label for owners and admins alike, and
the group page shows them "You: Manager". Listed, they keep their list
label. Apply 352 after 173, once: re-running 173 reverts it.

Agents never read an ENDED group. An ENDED group's **messages** are read
only through the archive view, and **every archive view is written to an
audit log first** (who, when, which window); a refused view writes
nothing. Its details (submission id, customer, final status, the access
list at the end) stay listed, without an audit entry, for the same people
who may open its archive. Messages that
arrive after the end are kept but hidden from every live read.

Each staff member and each phone number has a colour of their own in the
chat, here and on the case's Conversation tab. The rules are in
[WhatsApp groups](whatsapp-groups.md#telling-senders-apart).

## Unread and the bell

Each person has their own read marker per group (173), so opening a group
clears nothing for anyone else. The sidebar and the group list count the
inbound messages since you last opened each ACTIVE group you can read. A
group you have never opened counts only the last 7 days. Opening a group
clears its count and your bell for it.

Only a customer's message rings the bell and sends a push (the push setting
is under Messages). It goes to the case's agent and coordinators, both those
named on the list and holders of the case's bank, with at most one unread
bell per person per group, so a run of messages rings once. The bell shows
the customer's name, never the message text.

While an ended group is still open on WhatsApp, a customer's message rings
those on its list who may read its archive, or the owner and admins when
none of them may. An agent, who cannot open an ended group, is sent to the
customer's page instead, if they may see the customer. Such groups are listed
above the active ones ("Ended, new messages"); opening the archive clears
your count and bell.

## Ending

A group ends when its submission reaches a **final status** (`FUNDED`,
`UNFUNDED`, `DECLINED`, `WITHDRAWN`, `CLOSED`, and Compass's `TERMINATED`,
read as a withdrawal; since migration 456 also Compass's `Approved F`, read as
Funded, `Rejected`, read as Declined, and `Cancelled` and `Agency Withdrawal`,
read as withdrawals) via PATCH, or when an admin ends it manually.
Ending closes the access list. **Idle ending is off.** An ended group
never reopens.

**Approved is not the end (changed 2026-12-12).** `APPROVED` keeps the
group active and its WhatsApp group open. While the group is active and
approved (`submission_groups.approved_at`, stamped when the status becomes
Approved, migration 422) the app lists it under **Funded or unfunded** and
shows a **Not funded** tag on it: in the Submission groups list, on the
group page and in its details card, and on the case page while the case is
at Approved and open. A work group with that customer in it moves to the
same section of the Work groups page (`docs/whatsapp-groups.md`). The
group, and with it the WhatsApp group two days later (the hold below), ends
at Funded or Unfunded. Groups that ended on Approved before this change
and still had their WhatsApp group were reopened by the one-time data fix
(migration 426: active again, Not funded, access restored, their cases
reopened at Approved); the rest stay ended. Migration 421 kept their
WhatsApp group open until then.

## Closing on WhatsApp

After the end the number removes every other participant and then leaves
the group. A participant that WhatsApp shows only as a hidden `@lid` is
removed too, unless it could be our own number: then the close says how many
are still in the group and is tried again. A PATCH answer reports `closed` or `close_deferred` (a send
was still in flight; the next call or the cron retries).

## The cron

The automations cron (`GET /api/automations/cron`, throttled to every 2
minutes) opens the case of API-created groups that have none (its details
stay empty until the app syncs them), takes over from staff's phones what
groups on a disconnected number miss (at most 15 s per run), retries pending
creates older than 2 minutes, fails sends still
pending after 10 minutes (one sweep over every workspace), and retries
closes that did not finish, one workspace at a time on that workspace's
own numbers. It starts no new work after 45 s, and leaves a number alone for
the rest of the run once it fails (network, gateway error, revoked token).

**The pace (migrations 457 and 477).** A number makes at most one WhatsApp
group every 10 minutes, 4 in any hour and 20 in any day (`pacing.ts`): on
2026-12-18 WhatsApp logged out both group numbers after one of them made
13 groups in 6 minutes. Two groups of a workspace are also made at least 15
minutes apart, whichever of its numbers make them, and 30 while the number,
or one it takes turns with, is in its first week (below): most groups hold
the same bank's people, so several phones at once look like one sender to
WhatsApp. Every create (the first request, a repeat, the
cron's retry, a person's Try again) first takes a slot from
`wa_group_spaced_slot` (service role only; one lock per workspace). With no
slot the group stays pending, its `wa_create_error` says when the next group
can be made, and its page shows the usual "being created"
notice with that time and no Try again; the cron makes it in turn, and
leaves the others for later runs. A wait is not a failure:
no `submission_group.failed` webhook, the number is not treated as down,
and, when the phones do not share new work, nothing moves to another number
for it. A slot is given back when WhatsApp was never asked, or the request
itself was wrong. One that WhatsApp refuses (403, too many requests) stays
used, also where one number makes the group alone: a number that WhatsApp
holds back is then not asked again every two minutes. A person's Try again on a group whose 5
attempts are used up that finds no slot is left to the cron as one more
attempt. Groups made by hand on the Groups screen are not counted. A
close on a disconnected number waits until it is connected again.

**Quiet hours (migration 476).** While the workspace has quiet hours and
refuses new chats in them (Team activity → Daily limits), no slot is given
either: a new group reaches the customer like a new chat. The groups wait
until the hours end.

**After a phone is linked.** For the first 24 hours the number makes no
WhatsApp group at all, then for a week at most one an hour and 5 a day, then
the pace above: on 2026-12-21 a phone stopped answering 38 minutes after it
was linked, having made 4 groups. "Linked" is the time the number's status
became connected (`whatsapp_config.status_changed_at`), so a number that
comes back by itself, without a new scan, rests too. Nothing is made on a
number the CRM knows to be disconnected. While no other can make the group, it
waits and its page says that the number is disconnected. The rest is an
ordinary wait for the pace.

## Consent

A contact who opted out, or is marked do-not-contact, cannot have a group
created (`409 consent_required`), and a staff send to them is settled
`blocked`. There is no opt-in register: only opt-out and do-not-contact
are checked.

## Removing a number or a contact

A person cannot delete a customer whose group is still active (migration
280): close it first. Removing the hosting number, or deleting the customer
of a closed group, goes through. The group is detached (its number or
contact becomes empty): the archive and its audit survive, but sends are refused
(`NUMBER_REMOVED` / `CONTACT_REMOVED`), a pending create is not retried
and the WhatsApp close is not attempted.

## Cases

Every group has one **case** (module 018c, migrations 122-128): bank,
product, amount, stage, tasks, documents and SLA timers, worked at
`/cases`. The contract is in [cases.md](cases.md).

- `POST` opens the group's case (also on a repeat call) and takes optional
  `bank`, `product` and `amount`; an owner or admin can open the case of an
  older group from the CRM.
- A move of the case to a final stage (Funded, Unfunded, Declined,
  Withdrawn, Closed) ends the group, exactly once; a move to Approved does
  not; the cron retries an end that did not
  complete.
- A `PATCH` with a final status ends the group as above and also moves the
  case to the matching final stage, even when the group had already ended.
  When the case could not take the status the call answers 500 and the app
  sends it again; a repeat re-applies it on the ended group.

### Sync from the submission app (migration 134)

The same `PATCH` can report the case itself: `changed_at`, `stage`,
`outcome_reason`, `bank`, `product`, `amount`, `compass_url` and
`documents`, with `status` optional. It is applied in one call
(`case_sync_from_submission`), stale updates are ignored by `changed_at`,
and the answer adds a `sync` block. A sync that moves the case to a final
stage ends an active group. `GET /api/v1/case-stages` and
`GET /api/v1/case-documents` give the stage and document lists to validate
against. The group lifecycle (`submission_group.ready`, `.failed`,
`.ended`) is also sent to subscribed webhook endpoints. Contract and
rules: [compass.md](compass.md) and [public-api.md](public-api.md).

### Managed in Compass

With the account switch **Submitted cases are managed in Compass** on
(Settings -> Cases), people in the CRM cannot change a submitted case's
stage, bank, product, amount, outcome reason or document received/rejected
status (409 `MANAGED_EXTERNALLY`). Notes, tasks and the rest stay open,
and this API is never locked. See [cases.md](cases.md).

## Automatic messages (170)

- **Welcome.** Posted once into a group after it is ready and its case
  exists; the text is `welcomeMessage()` in
  `src/lib/submission-groups/rules.ts`.
- **Status updates from the tracker.** A Compass `text` notification
  (`POST /api/v1/compass/notifications`) whose `reference` is the
  submission id, or whose customer has a live group, is posted into the
  group instead of 1:1 (`docs/compass.md` §5), once per idempotency key.
- **2-day hold.** After a final status (Funded, Unfunded, Declined,
  Withdrawn, Closed) ends a group, closing it on
  WhatsApp waits 2 days so the last status update can still be posted.
- **System rows.** These are `submission_group_messages` rows with
  `sender_user_id` NULL and a `system_kind` (`welcome` /
  `status_update`), sent from the hosting number with no name prefix.

## Known limits

- If WhatsApp accepts a staff message but the CRM fails to record that
  twice in a row, the sender is told "sent, but not recorded" and the
  stored copy stays pending. The gateway echoes every send back to the webhook,
  and that echo reconciles it: when no message of the group carries the
  echo's id yet and exactly one pending staff message of the group,
  written in the last 15 minutes and not after the echo, has exactly the
  echo's text (name and label prefix included), it is marked sent with
  that id. Two such messages (the same text sent twice) are left pending,
  because the echo cannot say which one it is. Only when the echo never
  settles it does the cron mark the copy failed after 10 minutes,
  although the customer has it. If the gateway call errors after the echo
  already marked the message sent, the sender is told "sent, but not
  recorded", not that it failed. An echo is never stored as a customer message; a media echo is
  ignored.
- The gateways have **no idempotency key**. After a create whose response is
  lost the group is looked for by its name and people before the next
  attempt; one that does not show there can stay behind as an orphan.
- A customer's "stop" written in the group is **not watched** by the AI or
  TypeSafe; opt-outs there are recorded by a person.
- Delivery and read receipts for group sends are **not tracked**; a send
  is `sent` once the gateway accepts it.
- The 1:1 invite link is recorded only as `invite_sent_at` (or the
  failure reason); its text is not stored. A later failed attempt keeps
  the earlier `invite_sent_at`, and nothing records whether the customer
  then joined.
- Text only.
