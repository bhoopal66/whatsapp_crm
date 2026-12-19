> Read this file before changing this area.

### Morning brief (`lib/morning-brief/*`, migration 453)

Every morning each person of a workspace gets a brief of the chats and
work that are theirs: on My worklist, and on WhatsApp to their own number
when one is saved in Settings → Members. The switch and the time are
admins' (Settings → Staff alerts, off by default, 09:00 in the
workspace's time zone). The server reads the switch only through
`morning_brief_enabled` (`morningBriefEnabled`): the table has no grant,
not even for the service role. While it is off, `POST /api/morning-brief`
answers 409, `GET` says `{ enabled: false }` and My worklist shows no
brief. The operator doc is `docs/morning-brief.md`.

- **Rules decide the priority, AI only writes.** `classify.ts` puts every
  item in Urgent, High priority or Regular from facts (waiting time,
  unanswered mention, unread, voice notes, overdue days); the limits are
  `BRIEF_RULES` in `types.ts`. The model only writes a one-line summary
  and a next step for at most `maxAiItems` chats, through `generateReply`
  (so `assertAiTransfer`, redaction and the spend cap apply), mode
  `morning_brief`. If the model fails, the brief goes out without summaries
  (fails closed, never blocks the brief).
- **Notes never reach the model (241).** A mention item comes from
  `conversation_notes.mention_ids`, but `morning_brief_chats` returns only
  who mentioned and when, never the note's text. Only the chat's own
  messages go to the model, through `draftTranscript`.
- **Who sees what is the database's rule.** `morning_brief_chats` keeps
  only chats `conversation_note_user_can_see` lets the person open, and a
  mentioner they may not see (`private.people_visible_to`) reads
  "Colleague". Personal chats are listed but never summarised.
- **One brief per person and day.** `morning_briefs` is unique on
  `(account_id, user_id, local_date)`; a refresh upserts and keeps
  `item_states`. People change only their own item states, through
  `morning_brief_item_set`. Briefs older than 14 days are deleted by the
  claim.
- **Sending reuses staff alerts.** `morning_brief_claim` writes the
  `staff_alert_sends` row (automation `morning_brief`, once per person and
  day by the 438 unique index) before anything is sent; the run sends
  through `sendFromAnyNumber` from the workspace's automation number and
  finishes with `staff_alert_finish`. Only the `NOTHING_SENT` codes are
  retried, at most 3 times, an hour apart. The log keeps counts only
  (`briefLogText`), never a customer name.
- **The team leader's noon alert** (`leader.ts`, bhoopal 2026-12-18).
  `morning_brief_leader_claim` reads the chats live, not from the stored
  brief: assigned to a live member of a team the leader leads (never
  themselves), not personal, customer waiting since `leader_time` minus
  4 hours, and `conversation_note_user_can_see` for the leader; plus the
  team's open reminders 3 days or more overdue (tasks_select already shows
  a leader their team's tasks). The walk-through changes a reminder only
  through `PATCH /api/tasks/[id]`, so the tasks rules decide. One
  `staff_alert_sends` row per leader and day (automation
  `morning_brief_leader`), logged as a count only. It runs in the same
  cron tick, after the briefs.
- **The team leader's evening task list** (`evening.ts`, migration 460,
  bhoopal 2026-12-19). `morning_brief_evening_claim` at `evening_time`
  (default 17:00, 12:00 to 22:00, `evening_tasks` default on; only while
  `enabled`) hands out the open tasks due before the end of the
  workspace day of live members of the teams the leader leads (never the
  leader's own; no due date means never listed), ordered by member, with
  `days_late`, and `all_done` (the rest of the team). A customer's name
  only through `sg_user_sees_contact`, as the noon alert. One
  `staff_alert_sends` row per leader and day (automation
  `morning_brief_evening`), counts only in the log. Its settings have
  their own `morning_brief_evening_get` / `_save`, so 453's
  `morning_brief_settings_get` / `_save` stay one body (re-applying 453
  does not undo 460). The noon alert and this list share
  `runClaimedSends` (`leader.ts`); it runs in the same cron tick, after
  the noon alert. `verify-leader-evening-tasks.sql`.
- **Unanswered mentions** (bhoopal 2026-12-18). `morning_brief_chats`
  returns `mention_note_id`; the walk-through links `/inbox?c=…&note=…`
  (`lib/inbox/note-link.ts`) and `MessageThread` scrolls to and marks
  that note once (`noteAnchorId`). In the leader window,
  `morning_brief_mention_bells` writes a `chat_note_mention` bell to the
  note's author for each person mentioned 4 to 28 hours before with no
  note of theirs and no agent message since (meta `unanswered_by`, once per
  note and person, no AI). The bell's body is the author's own note text,
  as 241's bells; 241's sync trigger removes it when the note changes.
- **Meeting bells** (bhoopal 2026-12-18): `morning_brief_meeting_bells`
  reads today's `morning_briefs.today`, every minute, and rings
  `event_reminder` / `meeting_reminder` 15 minutes before, claimed in 108's
  `calendar_reminders_sent` with offset 15 (`ev:`/`mt:` keys), so a
  calendar reminder at 15 minutes and this one ring once. Only a confirmed
  event (one-off at the same start) or a scheduled meeting at the same start.
- **Quiet chats** (bhoopal 2026-12-18): `morning_brief_chats` adds up to
  20 own open chats (not personal, not opted out, nobody waiting) whose
  last message is 3 to 14 days old; `classifyChat` marks them `quiet`
  (Regular, `quietDays`), and the walk-through asks `/api/ai/draft` with
  `follow_up: true`, which adds `FOLLOW_UP_PROMPT_NOTE` to the prompt.
- **Drafts written on open** (`draftsOnOpen`, bhoopal 2026-12-18): a
  waiting or unread chat, never personal or opted out, once per item.
- **Drafts never send.** "Draft a reply" calls `/api/ai/draft` and puts
  the text in the chat's composer (`putComposerPrefill`); the person sends.
- **Voice notes as text** (`voice-notes.ts`, bhoopal 2026-12-18). Only
  the operator's own speech service on their own network
  (`inHouseConfig`: `staysInHouse`, never OpenAI), only audio in our own
  `chat-media` bucket of the same workspace (`parseOwnObjectUrl`), only
  customer voice notes. Kept in `voice_note_transcripts` (service role
  only, no client grant), reused, three tries at most. Only while the
  workspace's brief is on. The brief caps new
  ones at `BRIEF_VOICE_NEW_MAX`, a draft at one; the
  draft route reads them only for rows the person's own RLS read returned.
  Fails open to "[sent a voice note]".
- `ai_usage_log.mode` gains `morning_brief` (453 appends to the CHECK):
  `LogAiUsageArgs`, `byMode` and `usage-mode-migrations.test.ts` agree.
