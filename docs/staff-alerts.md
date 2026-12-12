# Staff alerts

Settings → AI & automation → **Staff alerts** sends automatic WhatsApp
messages to your staff's personal numbers when a rule's condition is
met. The numbers are the ones superadmins and admins record in
Settings → Members, in _Add person_ or a person's _Edit details_
(migration 414).

Example: the rule _No call by 10:30_ runs every working day at 10:30.
Everyone it covers who has a personal number and has made no call yet
that day gets a WhatsApp warning on that number.

Only superadmins and admins see the page and the log.

## A rule

| Part          | What it sets                                                                                                                                                                                                                                                      |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What to check | **Calls:** fewer than N calls. **WhatsApp messages:** fewer than N messages sent to customers. **CRM use:** has not used the CRM.                                                                                                                                 |
| Counting      | From a start time that day (00:00 by default) until the check. Calls: which calls count (outgoing, internal, incoming answered, and dialled calls nobody answered). Messages: all chats, or company numbers only.                                                 |
| When          | The check time (10:30 by default) and the days it runs (Monday to Saturday by default).                                                                                                                                                                           |
| Who           | Roles (all ticked by default), teams, departments, only these people, never these people. Call rules can be limited to people with a phone extension (on by default). Call and message rules can be limited to people who used the CRM that day (off by default). |
| Send from     | One company number. On a Whapi or OpenWA number you write the message. On the Meta number you pick an approved Utility template and say what fills each `{{1}}`, `{{2}}`.                                                                                         |
| Message       | Text with placeholders (below), up to 1,000 characters.                                                                                                                                                                                                           |
| On / off      | New rules start off.                                                                                                                                                                                                                                              |

A workspace can have up to 50 rules. **Duplicate** copies a rule, for
example to warn again at 12:00 with other wording.

### Placeholders

| Placeholder    | Becomes                                                         |
| -------------- | --------------------------------------------------------------- |
| `{name}`       | The person's full name                                          |
| `{first_name}` | The first word of it                                            |
| `{count}`      | What they did in the window: calls or messages (1 or 0 for CRM) |
| `{minimum}`    | The rule's minimum                                              |
| `{time}`       | The check time, e.g. 10:30                                      |
| `{since}`      | The start of the counted window, e.g. 00:00                     |
| `{date}`       | The day, DD/MM/YYYY                                             |
| `{rule}`       | The rule's name                                                 |

## When a rule runs

- **The clock** is the workspace's time zone, the one set in Team
  activity. Without one it is UAE time (Asia/Dubai). The page shows
  which zone it uses.
- **Once per rule per day.** A rule runs at the first minute at or after
  its check time, on the days ticked. If the server was down, it still
  runs up to 60 minutes late. After that, the day is skipped.
- **It checks at that moment.** Someone who made a call at 10:30:30 is
  not warned at 10:31.
- **A rule saved after today's check time starts on its next day.** So
  creating or editing a 10:30 rule at 11:00 sends nothing until the next
  day it runs.

## Who gets a message

A person gets a message when all of these hold:

- they are a member of the workspace and not deactivated;
- they have a personal WhatsApp number;
- they match the rule's "who";
- their count is below the minimum.

Partner-bank guests are never included.

## What counts

- **Calls**: a call counts for each person who took part in it, as on the
  call report's first and last calls:
  - whoever placed an outgoing or internal call;
  - whoever answered an incoming call, or the other end of an internal
    call;
  - everyone who answered a leg of a transferred call.

  A call that only rang someone's phone never counts for them. The rule
  then keeps only the kinds ticked. _Calls nobody answered_ counts
  dialled calls that did not connect.

- **WhatsApp messages**: messages the person sent in chats. Failed
  sends, notes, group chats, and messages sent by automations or
  broadcasts are not counted. _Company numbers only_ leaves out chats on
  personal numbers.
- **CRM use**: the person used the CRM at some point since the start of
  the window: a CRM tab on their screen that they were using. A tab left
  open in the background, or a screen left alone for 5 minutes, does
  not count.

## Sending

- **Nothing is created in the CRM.** No contact, chat or inbox message is
  created. If the person replies from their phone, the reply reaches the
  company number like any other incoming message, and a contact is
  created for their number then.
- **Whapi and OpenWA numbers.** WhatsApp can restrict a number that
  messages many people who never wrote to it. Team activity's daily
  limit of new chats per number applies, when its enforcement is on: a
  warning over the limit is skipped, and the log says so. Keep these
  rules to the people who need them, or send from the Meta number.
- **The Meta number** sends only an approved **Utility** template whose
  variables are all in its text. A template whose header or link button
  needs a value of its own, or whose image, video or document header has
  no stored file, can't be filled, so the editor doesn't offer it; nor
  one with more than 10 variables. Create one in Settings → Templates
  and wait for Meta's approval. An empty value, such as a person with
  no name, is sent as `-`.
- **When a send fails:**
  - A number that is not connected fails the message.
  - An OpenWA gateway that is not ready, a WhatsApp rate limit, or a
    list of numbers that could not be loaded is tried up to 3 times,
    2 minutes apart. A retry goes from the same number as the first try,
    even if the rule was changed in between.
  - One round of sending stops after 5 minutes; what it did not reach
    is tried again at once.
  - A warning not sent within 3 hours is dropped; it would be out of
    date.
  - A message whose outcome is unclear is never sent again, so nobody
    gets the same warning twice.

## Check who would get it now, and Send me a test

- **Check who would get it now** works on the rule as it is in the
  editor, saved or not. It lists everyone the rule covers with their
  count up to this moment. Those who would get a message come first,
  then people without a number. Nothing is sent.
- **Send me a test** sends the message to **your own** personal number,
  filled in with your name and a count of 0. Add your own number in
  Members first. A workspace can send 20 tests a day, and tests show in
  the log with a _Test_ badge.

## The log

**Recent messages** lists every message for the last 90 days:

- when it was sent, the rule, and the person;
- its status: sent, failed, skipped or queued;
- the reason, when it failed or was skipped;
- the text that went out.

Older entries are deleted.

## Setting it up

Apply `supabase/migrations/415_staff_alerts.sql`, then
`417_staff_alert_rules_session_rows.sql`, as a superuser or a role with
BYPASSRLS. 415 needs 414, the personal numbers. The messages
are sent by the automations cron, so it must be running
(`AUTOMATION_CRON_SECRET`, `docs/docker.md`).

CRM use is recorded from the moment 415 is applied: until a person
first uses the CRM after that, they count as not having used it. New
rules start off, so nothing is sent before an admin switches one on.
