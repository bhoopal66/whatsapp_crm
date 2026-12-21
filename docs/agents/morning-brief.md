> Read this file before changing this area.

### Morning brief (`lib/morning-brief/*`, migrations 453 and 458)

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
  the noon alert. The leader must still hold the role
  (`team_leader`, `admin`, `owner`): `set_member_role` leaves
  `teams.leader_user_id` alone, and `tasks_select` stops showing a
  demoted leader the team's tasks. 460 puts the same rule into 453's
  `morning_brief_leader_claim` (re-applying 453 undoes that part: apply
  460 again). A settings save after the evening time waits for the next
  day (`updated_at > v_at`). `verify-leader-evening-tasks.sql`.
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

#### Acting by itself (458, bhoopal 2026-12-18: "all three, with daily caps")

Three switches in `morning_brief_agent_settings` (no client grant; read
and saved only through `morning_brief_agent_settings_get/_save`, admins),
all off by default; the caps' bounds are 458's CHECK and
`AGENT_BOUNDS` (`agent-settings.ts`, pinned by its test). Drafts and
internal work also need the brief's own switch
(`morning_brief_agent_switches`). Every action is one
`morning_brief_agent_actions` row (ids and times, no text).

- **Drafts go only on the person's own answer.** `agent-drafts.ts` makes
  up to `WA_DRAFTS_MAX` drafts with `generateReply` (mode
  `morning_brief`, so `assertAiTransfer`), only where the workspace has a
  number for automatic messages: the OpenWA webhook's `automation_only`
  branch is the only reader of answers (`approve.ts`, `parseApproval`;
  anything else is still dropped unrecorded). The answer's sender is
  matched to 414's numbers (`morning_brief_member_by_phone`; nobody when
  two people share the number), and
  `morning_brief_draft_claim` decides each draft under one lock per
  workspace, asked for one number at a time and right before its send:
  skipped for an opted-out customer, a customer who wrote after the draft,
  a chat answered since (a colleague's draft for the same chat counts from
  the moment it is claimed: two briefs can carry one chat), a chat the
  person can no longer open
  (`no_access`), or the person's `reply_cap`. A draft is sent with
  `sendCompanyChatMessage` (a bot message from a company number) and
  settled once by `morning_brief_draft_finish` (`sent`/`unconfirmed`
  count). Never a personal chat: `pickForDrafts` takes only items the
  walk-through would draft on open; never a chat that is not a sales chat
  (`notSalesChat`, `readOnly`; unreadable means no draft).
- **An answer counts for today's brief only.** `approve.ts` passes the time
  it was written (`p_answered_at`; the webhook hands on no time as none,
  never as "now"), and the claim says `late` when today's drafts are
  newer. A quoted message must be that person's `morning_brief` send of the
  day (`provider_message_id`, compared by the part after the last `_`).
  Otherwise nothing is sent and the person is asked to answer again.
  The claim also wants today's `staff_alert_sends` row: a brief cut off on
  its way (still `sending`, or `interrupted`) leaves its drafts unread, and
  the "1" of a person who only sees yesterday's brief must send nothing.
- **A ready draft is one the person was sent.** Drafts travel only from the
  number for automatic messages, never a stand-in. When that brief
  certainly did not go out, `dropReadyDrafts` runs before another number
  sends the brief without them (key `:other`); while they cannot be
  deleted no other number sends. After an unclear answer they stay.
  `makeBriefDrafts` clears an earlier try's drafts before anything else,
  also when it then makes none. For a person who approves drafts nothing
  else is numbered (`numbersAreDrafts` in `message.ts`).
- **A draft the gateway may have is never called "not sent"**
  (`unconfirmed` → "may have been sent, look at the chat"): the person
  would send it again by hand. An answer is dealt with once per process
  (`recentAnswers`), whatever became of it.
- **Internal work never writes to a customer.**
  `morning_brief_move_reminders` (before each person's brief) and
  `morning_brief_hand_over` (every minute, 08:00 to 20:00) share the
  workspace's `internal_cap`. The hand-over is a second automatic
  assigner beside `assignment_rotate_assign` (bhoopal's choice): only a
  non-personal chat whose customer has waited 4 working hours on someone
  not seen in the CRM for 30 min, at most once a day per chat, only to an online
  (5 min) live agent or team leader of the same team for whom
  `conversation_note_user_can_see` holds (mostly the team leader: agents
  cannot open each other's chats), fewest open chats first. "Of the same
  team" is `private.morning_brief_teammates`: the members and
  `teams.leader_user_id`, because most leaders are not members of the team
  they lead. The
  contact owner follows (169); both get a `conversation_assigned` bell
  with `meta.handed_by = 'morning_brief'`.
- **A holding reply is not an answer.** `morning_brief_holding_claim`
  takes sales chats only, at most one reply per customer and day and one
  chat per number and minute (the pace; `holding.ts` does not wait), 08:00
  to 20:00, after `holding_minutes`, under `holding_cap` and the shared
  `automated_sends_today` limit of 3, toward which it counts.
  `morning_brief_holding_handoff` asks again right before the gateway and
  settles the row itself when the answer is no. The database keeps the
  chat's waiting time through the reply; nothing puts it back afterwards:
  the hand-off stamps the row (`handed_at`, `sent_text`) before the
  gateway, and the triggers on `messages` recognise the message through
  `private.holding_reply_of`, so the text handed over must be exactly the
  text sent.
- **458 restates four functions of earlier files**, each with one addition:
  `automated_sends_today` (451; 346 and 362 before it),
  `response_note_waiting` (237), `response_reply_status_changed` (345) and
  `ai_owner_draft_clear_on_reply` (432). After re-applying any of those
  files, apply 458 again. While no holding reply was ever sent, all four do
  what they did before.
- Known limits: the owner drafts of 432 still take a holding reply for an
  answer when they look for chats to draft in (`ai_owner_draft_candidates`,
  `_store`), so a holding time shorter than their wait leaves those chats
  without a draft; chats without a number of their own share one pace slot.
- Retention runs in `morning_brief_hand_over`: drafts 14 days, holding
  rows and the action log 30. Privacy: `privacy_morning_brief_agent_*`.
- Verified by `supabase/ci/verify-morning-brief-agent.sql`.
