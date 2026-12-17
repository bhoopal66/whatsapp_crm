# Calendar

The staff calendar: one screen that shows a person's own events, the
events they are invited to, scheduled video meetings and their tasks
with a due date. Events live in `calendar_events` and
`calendar_event_attendees` (migration 108); meetings and tasks are read
from their own tables and merged into the same feed
(`GET /api/calendar/feed`).

Staff only. Every policy goes through `current_account_id()`, which is
NULL for a bank guest, so a guest sees and writes nothing here; the
routes refuse a guest with 403 _The calendar is for staff only_.

## Who sees an event

In the caller's active workspace: the creator, every attendee, anyone in
the workspace when the event's visibility is `workspace`, and owners and
admins unless it is `private`. A GET of an event the caller cannot see
answers 404.

## Who can edit

**An event is edited and deleted by its creator (the organiser) only,
admins included.** The attendee list belongs to the organiser too. The
API refuses anyone else with 403 _Only the organiser can change this
event_; the database refuses them as well (RLS), so a direct write
changes nothing either.

**A leaver's event.** When the organiser has been deactivated or is no
longer a member, owners and admins may delete the event, or cancel one
date of a series (migration 278). They still can't edit it, and a
private event stays out of reach. The API's `canDelete` says which;
`canEdit` stays the organiser's.

**Meetings** keep their own rules (`docs/meetings.md`): the host edits a
meeting (title, time, invitees); owners and admins can still end or
cancel one, but not edit it. The calendar only shows them.

## Invitations and answers

Only people the organiser sees can be added (migration 449; the API
answers 400); whoever is on the event already stays.

Adding someone to an event inserts their attendee row as `pending` and
rings them a `calendar_invite` bell. They answer with
`PUT /api/calendar/events/[id]/response` (`accepted`, `tentative`,
`declined`), which rings the organiser (`calendar_response`). An
attendee may change only their own answer and reminders.

Changing an event's title, time, place or repeat rule rings every
attendee (`calendar_update`); cancelling or deleting it rings them
`calendar_cancelled`. Removing someone from the list deletes their row
and rings them `calendar_cancelled` ("You are no longer invited"); so
does leaving them out of one date of a series, for that date only. A
series whose first date is past is called "Repeating event", without a
date. An event that is over, or a date that is, rings nobody. Migration
278.

## Reminders

Rung as bells by the automations cron (`GET /api/automations/cron`, at
most once a minute per process):

- **Events**: the event's own reminders (minutes before the start, up
  to 5), or an attendee's own choice in place of them. Someone who
  declined is not reminded.
- **Meetings**: 10 minutes before the scheduled start, and at the start.
  `meeting_reminder` carries `meta.offset` (10 or 0).
- **Tasks**: 15 minutes before the due time, a quiet heads-up ("Due in
  15 minutes · …", `meta.offset` 15), and again when it falls due, an
  alarm ("Due now · …", `meta.offset` 0), both `task_due` and to the
  assignee. The due-now key is `tk0:<task>:<due epoch>:<assignee>`, so
  moving the due time (a snooze) rings again at the new time.

The SQL sweep (`calendar_reminder_sweep`) covers one-off events,
meetings and tasks; occurrences of a recurring event are computed in
the app (`runRecurringReminders`). Both record what they rang in
`calendar_reminders_sent`, so a reminder rings once even when the cron
runs twice.

### The alarm card

`task_due`, `meeting_reminder` and `event_reminder` bells also show a
ringing card at the top right of every dashboard page (at the bottom of
the screen on a phone). Up to three show at once, with "+N more". Each
has a chime and a pulsing icon, and the tab title flashes while the tab
is in the background. The code is `components/reminders/reminder-alarm.tsx`
on `lib/reminders/alarm.ts`.

- **Chime.** It plays in one tab only (Web Locks), repeats every minute
  up to three times while the card is open, and stays silent during a
  call or meeting (the card still shows).
- **Task:** Open, Snooze (10 minutes, 1 hour, tomorrow 9:00; this moves
  the task's due time) and Done.
- **Meeting:** Join and Dismiss. **Event:** Open and Dismiss.
- **Dismiss** marks the bell read, which closes the card in the person's
  other tabs. A reminder from another workspace offers only Open and
  Dismiss.
- **Missed.** Opening the CRM shows unread reminders from the last 2
  hours, marked "Missed", without a chime.
- **OS notification.** If the tab is in the background and notifications
  are allowed, the page also shows an OS notification that stays until
  dismissed. It has the same tag as the push, so the device shows one.

## Recurring events

A repeating event is one row with an RFC 5545 repeat rule (daily,
weekly, monthly, yearly; an end date or a count), expanded in the app,
never stored per occurrence. Whoever changes or deletes one
occurrence chooses:

- **This event**: a delete adds the occurrence's original start to the
  series' exceptions (`exdates`) and rings every attendee
  `calendar_cancelled` for that date, unless it is over
  (`calendar_cancel_occurrence`). A
  change makes a standalone copy of the occurrence with the change
  applied and adds the exception in one database transaction
  (`calendar_split_occurrence`): attendees keep their answers and get
  `calendar_update`, only newly added people get an invitation.
- **All events**: the series row itself is changed or deleted. Moving
  the series (a new start time or time zone) moves its exceptions by
  the same wall-clock amount, so a skipped "Tuesday 09:00" stays
  skipped.

Every change and delete carries the `updated_at` the browser loaded
(`expectedUpdatedAt`); the database compares it, in the same
transaction as the attendee changes (`calendar_update_event`), and if
someone else saved in the meantime the API answers 409 _This event was
changed by someone else; reload_.

Limits: start and end must fall between 1970 and 2100, a repeat rule
must produce an occurrence within ten years of its start, and moving a
whole series to another day moves its repeat days with it (or is refused
when that cannot be done exactly). An attendee changing their answer
back and forth rings the organiser at most once every ten minutes.

## Time zones

Each event carries an IANA time zone (for example `Asia/Dubai`) and is
stored as instants. A repeating event repeats by the wall clock of its
own zone, so a weekly 09:00 in London stays 09:00 across a daylight
saving change. An all-day event is a day in its zone. The screen shows
everything in the viewer's zone.

## API

| Method | Path                                 | Body / query                                                              | Answer                                                                 |
| ------ | ------------------------------------ | ------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| GET    | `/api/calendar/feed`                 | `from`, `to`                                                              | the merged feed                                                        |
| POST   | `/api/calendar/events`               | event fields, `attendees`                                                 | 201 `{ event, attendees }`                                             |
| GET    | `/api/calendar/events/[id]`          |                                                                           | `{ event, attendees: [{ user_id, response, responded_at }], canEdit }` |
| PATCH  | `/api/calendar/events/[id]`          | changed fields, `attendees?`, `scope?: 'this'\|'all'`, `occurrenceStart?` | `{ event }` (the row, or the new copy for `this`)                      |
| DELETE | `/api/calendar/events/[id]`          | `?scope=this\|all&occurrenceStart=ISO`                                    | `{ ok: true }`                                                         |
| PUT    | `/api/calendar/events/[id]/response` | `{ response, reminders? }`                                                | `{ ok: true, response }`                                               |

`start`, `end`, `allDay` and `timeZone` are always sent together.
`moveSeries: true` marks a drag of all events: cancelled dates move too.
A series whose first date is not one of its repeat days is a 400, unless
it was stored that way and the change leaves both, or drags them together.
Errors are `{ error }`: 400 invalid input, 403 not the organiser, 404
not visible, 409 changed elsewhere.
