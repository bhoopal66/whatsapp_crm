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

The page has five parts: the number these messages go out from, a card
for cases that stay in _To submit_, a card for cases in _Returned to RO_,
a card for approved cases that are not funded, and the rules about your
staff's own activity.

## A number only for automatic messages

**Number for automatic messages** (migration 443) is one WhatsApp number
you link by scanning a QR code, on a phone that is not already connected
to the CRM. Once a phone is linked, every automatic message to your staff
goes out from it: the rules, their tests, the _To submit_ summaries, and
the questions and digest of the case follow-up
(`docs/case-withdrawals.md`).

- **It does nothing else.** Nobody can open or start a chat on it, and it
  is not offered for campaigns, automations, WhatsApp groups or the public
  API. Settings → WhatsApp → Numbers has one line about it, whether it is
  linked, and leads here. Messages to customers never go out from it.
- **While it is disconnected** no automatic message goes out, unless you
  switch on _If this number is disconnected, send from another company
  number_. Superadmins and admins get a notification when it disconnects,
  and the card has _Scan again_.
- **Without one**, or until a phone is linked, the messages go out as
  described below: a rule's from its own number, a summary from any
  connected company number.
- **A rule still names a number of its own.** It is used when this one is
  removed, or while it is disconnected if you allow that. A rule written
  for the Meta number sends the words of its template from here.
- **What people write back** to it stays on that phone. The CRM does not
  bring it in.
- **Removing it** logs the phone out of the CRM. One workspace has one
  such number, and it is always an OpenWA number (`docs/openwa.md`).

## Cases that stay in To submit

This card (migration 438) watches open cases whose submission group is
active and whose Compass status is _To submit_. The time counts from when
the case got that status.

| After    | Who                               | What happens                                           |
| -------- | --------------------------------- | ------------------------------------------------------ |
| 24 hours | The coordinators of the case bank | A WhatsApp summary a day, and a banner in the CRM      |
| 3 days   | The people you choose             | A WhatsApp summary a day, on their own WhatsApp number |
| 10 days  | Superadmins and admins            | A banner in the CRM                                    |

You can change the three limits, the time (10:00 by default) and the days
(Monday to Saturday by default), and switch off each message or banner.
Everything is off until an admin switches the card on.

- **One summary, never a message per case.** It lists the person's cases
  by bank with how long each has waited, the longest first, and it is
  sent again every day for as long as the cases stay in _To submit_.
  Someone with no such case gets nothing. Each step has its own message:
  a coordinator you also choose for the second step gets two. A list too
  long for one WhatsApp message (about 30 cases) is split into several,
  numbered (2/3).
- **Each case names its chat and links to it** (migration 442): _Group
  chat_, _Chat with_ and the customer's name, or _Case_ for a person who
  may open neither. The link opens that chat in the CRM, after signing in
  if needed: the case's WhatsApp group first, else the customer's own
  chat, else the case.
- **The chats show it.** Each chat a summary named gets a line in its
  history, _WhatsApp reminder sent to Kabita: the case has been in To
  submit for 5 days_: the customer's own chat, the submission group and
  the case's Conversation tab. Only staff see it; nothing is sent to the
  customer or the group. Days in a row with nothing in between show as
  one line.
- **Your own words.** _Edit the message_ beside each step changes its
  text. `{cases}` is where the list goes and must stay in it;
  `{first_name}`, `{name}`, `{count}`, `{limit}` and `{link}` (the case
  list) are optional. The preview shows the result, and _Use the standard
  text_ brings back the built-in one. New words apply from the next
  summary.
- **Coordinators** are the agents and team leaders who hold the case's
  bank (Settings → Members). Each of them gets the summary, so a case of a
  bank with two coordinators is in both. An admin who holds a bank is not
  in this step; add them to the second one.
- **The number it goes to.** For a coordinator, the WhatsApp number saved
  with their banks, else their personal number in Settings → Members. For
  a person you choose it is the other way round. Someone with no number
  gets nothing; the card and the log say so.
- **The number it goes from.** The number for automatic messages, when
  there is one. Otherwise any connected company number on Whapi or
  OpenWA, the one connected first. When that one is not connected, has
  reached its daily limit of new chats or is refused by WhatsApp, the next
  one is tried. Personal numbers are never used, nor the Meta number,
  which would need an approved template.
- **When.** Once a day per person and step, at the time you set. If the
  server was down it is sent up to 3 hours late, but not after midnight;
  then the day is skipped. A change saved after the day's time starts on
  the next day. A summary that certainly did not go out is tried up to 3
  times in those 3 hours, an hour apart. One whose outcome is unclear is
  not sent again.
- **Send now** sends today's summaries at once to everyone who has not had
  theirs, on any day.
- **The banner** cannot be closed. It goes by itself when the cases move
  on, within 5 minutes. _Show cases_ lists them with a link to each. A
  coordinator sees only their banks' cases.
- **The log** (_Recent messages_) keeps how many cases per bank a summary
  had, not the customers' names.

## Cases in Returned to RO

A case whose Compass status is _Returned to RO_ waits for the person who
filed it. While this card (migration 444) is switched on, each person with
such a case sees a banner at the top of the CRM, for example _You have 3
cases in Returned to RO, waiting for you to act._

- **Each person sees only their own cases**: the open ones where they are
  the case's agent. A team leader or admin sees the cases they filed
  themselves, not their team's. Someone without such a case sees nothing.
- **When the agent has left** (their login is deactivated, they were
  removed, or they are a viewer now), **their team leader sees the case**
  (migration 446), with the agent's name and _inactive_ beside it. That is
  whoever leads the last team the agent was in, or, if nobody does, who
  led it when they left. The case itself stays the agent's until somebody
  reassigns it, and that leader can: see _Who sees and does what_ in
  `docs/cases.md`.
- **It cannot be closed.** It goes by itself when the cases move on,
  within 5 minutes. _Show cases_ lists them with a link to each and how
  long each has waited. Some older cases show no time: the CRM did not
  keep it yet when they got the status.
- **Your own words.** _Edit the message_ changes the text, up to 300
  characters. `{count}` becomes the person's number of cases, for example
  _3 cases_, in their own language. The rest of your words is shown to
  everyone as you wrote it; the standard text is translated.
- **The card** lists who sees such cases now and how many. It also says how
  many have neither an agent with an active login nor a team leader:
  nobody sees a banner for those, so they need someone else to look after
  them. The banner is off until an admin switches it on. No WhatsApp
  message is sent.

## Approved cases that are not funded

The bank has approved the case, but the customer has not put money into
the account yet: the case is open at _Approved_, shows the _Not
funded_ tag, and Compass's status for it is _Approved UF_ (migration 456).
A case whose status is plain _Approved_ (Compass sends it for cases
submitted before August 2026) gets no reminder: that word does not say
whether the case was funded. _Approved F_ closes the case as Funded. This card (migration 451) has two parts, each with its own
switch. **Both are off until an admin turns them on.**

| Part                          | Who              | How often                     | What                                                                  |
| ----------------------------- | ---------------- | ----------------------------- | --------------------------------------------------------------------- |
| Remind the person responsible | The case's agent | Every 2 days                  | One reminder for all their cases: the CRM's bell, and their WhatsApp  |
| Write to the customer         | The customer     | Every 7 days, 8 times at most | One WhatsApp message about the case, except to those listed below     |

You can change how often, the most messages to a customer, the time
(10:00 by default) and the days (Monday to Saturday by default).

- **The time counts from the approval.** The first reminder comes 2 days
  after it, the first message to the customer 7 days after it. Both end
  by themselves when the case moves on (Funded, Unfunded, Declined,
  Withdrawn or Closed).
- **Stop reminders.** The case page says under the title whether its
  reminders run and what the customer got. Anyone who can work on the
  case can press _Stop reminders_ there: it ends both parts for this case,
  until somebody presses _Start again_. Use it when the customer has
  funded the account and the case still says Approved, for example
  because Compass has not sent the news yet.
- **The person responsible** is the case's agent. When they have left,
  their team leader gets the reminder, as for _Returned to RO_. The bell
  always rings. The WhatsApp message goes out too when their number is
  saved in Settings → Members; it lists the cases by bank, with how long
  each has waited and a link to its chat. The card names everybody who
  has such cases now, and says _bell only_ for those without a number.
- **Where the customer's message goes.** Into the case's WhatsApp group
  when the customer is in it, otherwise into the customer's chat with the
  company. Never from somebody's own number, and never from the number
  for automatic messages. A customer who only writes to an agent's own
  number cannot be reached: the card says _no group or company chat_.
- **Who gets no message**: the customer of a loan (the bank pays the money
  out, there is nothing to deposit), one who does not want messages, one
  marked as do not contact, and one who has had the most messages. A
  customer who already got three automatic messages that day, of any
  kind, gets this one on the next send day. A customer with two such
  cases gets one message a day.
- **When it does not go out** (the number is disconnected, has reached its
  daily limit of new chats, or WhatsApp refuses the message), it is tried
  up to 3 times that day, an hour apart, and again on the next send day.
  Only a message WhatsApp itself refused at the day's third try waits for
  the next one, a week later. A message whose outcome is
  unclear is never sent a second time.
- **A chat on the Meta number** can be written to freely only within 24
  hours of the customer's last message. After that Meta wants an approved
  Utility template: choose one on the card. It needs exactly two
  variables, `{{1}}` for the first name and `{{2}}` for the bank and the
  product, for example: _Hi {{1}}, your {{2}} is approved, but the account
  is not funded yet. Please make the first deposit to start using it. If
  you have already done it, just reply to this message._ Without a
  template such a message waits.
- **Your own words.** _Edit the message_ in each part changes its text.
  For the person responsible, `{cases}` is where the list goes and must
  stay in it; `{first_name}`, `{name}`, `{count}` and `{link}` (all approved
  cases) are optional. For the customer you can use `{first_name}`,
  `{company}`, `{bank}` and `{product}`.
- **The list on the card** shows every such case: where its message would
  go, or why there is none, how many went out and what became of the last
  one. The reminders to your staff are in _Recent messages_ below.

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
- **When a send fails** (with a number for automatic messages, only if it
  may be replaced while it is disconnected):
  - While a rule's number is not connected, has reached its daily limit or
    is refused by WhatsApp, the message goes out from another connected
    Whapi or OpenWA company number, the one connected first. In place of
    the Meta number, the phone sends the template's own words. Only when
    no number can send does the message fail.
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
`417_staff_alert_rules_session_rows.sql`, `438_to_submit_alerts.sql`,
`442_to_submit_chats.sql`, `443_automation_number.sql`,
`444_returned_cases_banner.sql` and `451_unfunded_reminders.sql`, as a
superuser or a role with BYPASSRLS. 415 needs 414, the personal numbers;
451 needs 446 too. The links need
`NEXT_PUBLIC_SITE_URL`, and the number for automatic messages needs
OpenWA (`docs/openwa.md`). The messages are sent by the automations
cron, so it must be running (`AUTOMATION_CRON_SECRET`,
`docs/docker.md`).

CRM use is recorded from the moment 415 is applied: until a person
first uses the CRM after that, they count as not having used it. New
rules start off, so nothing is sent before an admin switches one on.
