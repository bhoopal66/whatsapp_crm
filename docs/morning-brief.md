# Morning brief

Every morning each person in the workspace gets a short list of the work
that is theirs, most urgent first: chats assigned to them, chats of
customers they own, chats where a colleague mentioned them in a note,
their overdue tasks, and today's meetings, calendar events and reminders.

## Turning it on

Settings → AI & automation → **Staff alerts** → _Morning brief_. Only
superadmins and admins can change it. It is **off** until an admin turns
it on. The time is 09:00 by default, in the workspace's time zone, and
can be set between 05:00 and 12:00.

Everybody who is a member of the workspace gets it, except bank guests
and people who were deactivated.

## Where it arrives

- **My worklist**: the full brief, at the top of the page.
- **WhatsApp**: a short version to the person's own number, the one saved
  in Settings → Members, sent from the workspace's number for automatic
  messages (see `staff-alerts.md`). Without a saved number the brief is
  only in the CRM.

## What is in it

The brief looks at the last 24 hours.

- **Urgent**: a customer has waited 4 hours or more for an answer, a
  mention has gone unanswered for 4 hours or more, or a task is 2 days or
  more overdue.
- **High priority**: a customer is waiting less long, there is a new
  mention, unread messages, a voice note to listen to, or an overdue task.
- **Regular**: the rest of the person's active chats.
- **Today**: meetings, calendar events and tasks due today.

The priority comes from these fixed rules. AI writes only a one-line
summary of each chat and a suggested next step, for at most 15 chats,
through the same AI provider and limits as the rest of the CRM. It never
reads chat notes, and it never summarises a personal chat. If AI is off
or fails, the brief goes out without summaries.

## Voice notes

When the workspace runs its own speech service (`CALL_TRANSCRIBE_URL`,
see `call-transcripts.md`) on its own network, customer voice notes are
turned into text: the brief's summary and _Draft a reply_ then include
what the customer said. Up to 6 new voice notes are transcribed for each
brief and 3 for each draft; each is kept, so it is transcribed once.
Only voice notes saved in the CRM's own storage are read, and the audio
never goes to another company: with no speech service, or one outside
your network, a voice note is only counted, as before. The text is
erased and exported with the customer.

## The team leader at noon

If a customer has still had no reply for 4 hours or more at 12:00, the
team leader of the agent the chat is assigned to gets one WhatsApp that
lists those chats: the customer, the agent, how long they have waited,
and a link. Reminders of the team that are 3 days or more overdue are
listed in the same message. It goes once a day, only about chats the leader can open, and
never about a personal chat. Admins can turn it off or change the time
(after the brief's time, at the latest 20:00) on the same card. The log
keeps only how many chats it named.

At the same time, when somebody was mentioned in a note 4 hours or more
before and has not answered (no note of theirs and no reply to the
customer since), the colleague who wrote the note gets a bell in the CRM:
"<name> has not answered your note yet". Once per note and person; it
goes with the noon alert, so turning that off stops it too.

## The team leader in the evening

At 17:00 (migration 460) each team leader gets one WhatsApp listing the
tasks of their team that are still open and were due today or earlier,
grouped by team member: each person's count, how many are late, and up
to five of their tasks with the customer's name (only a customer the
leader may see) and "due today" or "N days late". The rest of the team
is named on one line as having nothing left for today. A leader whose
team has no such task gets nothing. The leader's own tasks, a
deactivated member's, tasks due tomorrow or later and tasks with no due
date are left out.

It goes once a day, only while the morning brief is on, from the same
number. Admins can turn it off or change the time (12:00 to 22:00) on
the same card. When these settings are saved after the evening's time,
the first list goes the next day. Only a team leader, admin or
Superadmin gets it: somebody set back to agent gets neither this list
nor the noon alert, even while a team still names them as its leader. The log keeps only how many tasks and people it named.

## 15 minutes before a meeting

Each meeting and timed calendar event listed in the day's brief rings a
bell in the CRM 15 minutes before it starts. If your own calendar reminder
is already set to 15 minutes, you get one bell, not two. A meeting that
was cancelled or moved since the morning does not ring.

## Going through it

On My worklist, **Go through it one by one** shows one item at a time.
For each you can:

- For an overdue reminder: **Mark done**, **Move** it to a new date and
  time, or **Open the customer**.
- For a customer waiting or with unread messages, the AI draft is
  already written when the item shows; check it and open the chat with it.
- For a chat of yours with no message for 3 to 14 days (Regular), the
  AI writes a short check-in that picks up from the last topic; check it
  and open the chat with it. Never for a customer who opted out.
- For a note mention still unanswered: **Open the note** opens the chat
  and scrolls to the note that mentioned you, marked.
- **Draft a reply**: AI writes a draft, you edit it, and _Open the chat
  with this draft_ puts it in the chat's message box. Nothing is sent
  until you press send there.
- **Open chat**, **Done**, **Later** or **Skip**.

_Make now_ builds today's brief again (at most 3 times in 10 minutes).

## What it does by itself

Settings → Staff alerts → _What the morning brief may do by itself_ has
three switches. Each is **off** until a superadmin or admin turns it on,
and each stops at its own daily limit.

- **Send drafts approved on WhatsApp** (limit: drafts a person a day,
  20 by default). The 9:00 WhatsApp ends with up to 3 numbered reply
  drafts, for the most urgent chats that have one (at most 400
  characters each). The person answers `1`, `1 3` or `ALL` from their own
  number to the workspace's number for automatic messages; those drafts
  go to the customers from a company number, and the person gets a
  WhatsApp back saying which went, which did not, and which may have
  (WhatsApp gave no answer: look at the chat before sending it again).
  Nothing is sent without that answer, and only that day's drafts. An answer that arrives
  late (written before today's drafts were made) or that quotes another
  message than today's brief sends nothing, and the person is asked to
  answer today's brief again. A draft is not sent when the customer wrote
  again after it was made, when somebody already answered the chat, when
  the customer opted out, or when the person can no longer open the chat.
  Only sales chats get a draft. While this switch is on, nothing but the
  drafts is numbered in a brief. Needs the morning brief on and a number for automatic messages:
  answers are read only there, so the drafts go out only from that number.
  When it cannot send and another number may, the brief comes from the
  other number without drafts. Two people who share one WhatsApp number
  cannot approve drafts.
- **Do internal work** (limit: actions a day for the whole workspace, 30
  by default). Reminders 2 days or more late move to 11:00 today (or half
  an hour from now if that has passed), and the brief says how many
  moved. Between 08:00 and 20:00, a chat whose customer has waited 4
  working hours while the assigned person has not been in the CRM for 30
  minutes goes to a teammate in their team who is online now and can open
  the chat, the one with the fewest open chats. In practice that is mostly
  the team leader, because agents cannot open each other's chats. A chat
  is handed over at most once a day. The customer moves with the chat.
  Both people get a bell.
  It never writes to a customer. Needs the morning brief on.
- **Send holding replies** (limit: replies a day for the workspace, 100
  by default). Between 08:00 and 20:00, a customer who has had no answer
  for the set time (60 minutes by default, 15 to 240) gets one short
  message from a company number, the default being _"Thank you for your
  message. We have received it and will get back to you shortly."_ At
  most once per customer and day, only in sales chats, and never to a
  customer who opted out. Each number sends at most one a minute, so when
  many customers wait some get theirs later. It counts toward the shared
  limit of 3 automatic messages a customer a day. The chat still shows as
  waiting for a reply, so the brief and the noon alert still count it.

Everything these do is logged by ids and times only
(`morning_brief_agent_actions`).

## What is kept

One brief per person and day, for 14 days. The WhatsApp log keeps only
the counts, never a customer's name. A person's briefs are part of their
data export and are erased with them. WhatsApp drafts are kept 14 days,
holding replies and the log of what the brief did by itself 30 days; a
customer's drafts and holding replies are in their data export and are
erased with them.

## Migration

`453_morning_brief.sql`, applied after 452 as a superuser or BYPASSRLS
role. It is safe to run twice.

`458_morning_brief_agent.sql` (what it does by itself), applied after
457 as a superuser or BYPASSRLS role. It is safe to run twice. Until it
is applied the brief goes out as before and the new Settings card shows
an error.

The evening task list is `460_leader_evening_tasks.sql`, applied after
453 the same way. It is safe to run twice, and re-applying 453 does not
undo it.
