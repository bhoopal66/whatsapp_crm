> Moved verbatim from `CLAUDE.md` (2026-11-22). Read this file before changing this area.

### Flows vs Automations

Two independent engines, deliberately kept apart:

- `lib/flows/*` — stateful, per-contact conversational runs over a node graph
  (`flow_runs`), suspending on customer input. Concurrency is enforced in the DB
  (idempotency on `meta_message_id`, optimistic update on `current_node_key`,
  partial unique index for one active run per contact). Abandoned runs are swept
  by `GET /api/flows/cron`.
- `lib/automations/*` — stateless trigger → steps rules (keyword, chat
  tag, inbound message, button reply, meaning, schedule).
  `conversation_assigned` is never dispatched (`triggerRuns`): it is
  disabled in the builder and refused on activation. Parked waits resume
  via `GET /api/automations/cron`.
- `time_based` (344) is a schedule (5-field cron, Dubai time unless
  `timezone`) plus an audience chat tag (`chat_tag_id`, optional
  `chat_sub_tag_id`; required to activate, and one saved without it never
  runs: `automationRuns`). The automations cron evaluates it once a
  minute (`time-based-run.ts`, pure rules in `time-based.ts`): an
  occurrence is due for an hour and never caught up after that, nor from
  before the automation was created. Each due occurrence runs once per
  chat at the tag, through `runAutomationForSubject`, so the same send
  path and guards as every other trigger; opted-out and do-not-contact
  customers are left out. The claim row (automation, chat, occurrence)
  in `automation_time_runs` is written before the run and is the only
  "once": a repeated or overlapping pass starts nobody twice, and a run
  that dies after its claim is not retried. At most 100 chats per
  automation per pass; the rest go in the next minute's pass.
  At most once a day (its sends have no daily cap and no quiet hours):
  minute and hour one number each (`firesAtMostOnceADay`, refused on
  save, skipped by the cron), closed chats left out, a chat claimed in
  the last 20 hours skipped, an invalid `timezone` refused on save.
  A wait suspends the whole run and parks it by the wait's step id
  (`wait_step_id`, 269), so saving must keep step ids: only
  `automation_save` writes the steps of an existing automation. Every read
  a resumed run starts from happens before its first step; only those are
  retried. A step runs at most once per run.

Only `flow_save` (300) writes an existing flow's nodes: one transaction, the
caller's own rights, a version of `edited_at ?? created_at` (a counted run or a
status change is nobody's edit). A live flow is validated before it is saved.

A flow's `fallback_policy.on_unknown_reply` (JSONB, resolved in
`lib/flows/fallback.ts`) decides what an off-script reply does: reprompt,
hand off, end, ignore — or `ai`, which answers with the AI agent while
the run stays on its node.

**Seven cron endpoints**, all authenticated by `AUTOMATION_CRON_SECRET` in
an `x-cron-secret` header, none of which the app pings itself (Vercel
Cron / GitHub Actions / any pinger):

- `GET /api/automations/cron` — scheduled automation steps. It also
  carries the others' work, each throttled per process (`everyInterval`)
  inside `after()`, a failure only logged: channel health, Team
  activity alerts, case SLA, case rules sweep (187) and case group-end
  retries (5 min), edge
  purge and chat file sweep (15 min), deal-room reconcile,
  submission groups and the meeting note taker (2 min), journey tick, PBX housekeeping, push
  delivery, calendar reminders, the assist pending sweep and the
  personal-number history import, the HR automated-message drain,
  customer document reading (386), the reminders and customer messages for
  approved cases that are not funded (451) and time-based automations (1 min),
  closing empty instant meetings, the HR rule sweep with draft
  expiry and reply nudges, desk tray escalation, the change checker (427) and the retry for an
  inbound Whapi file that arrived late (5 min),
  assist rate prune (1 h), memory expiry, knowledge-gap topics and
  the unsent-attachment sweep (24 h). An install that pings
  only this one is covered. A new background job joins this list.
- `GET /api/flows/cron` — sweeps abandoned runs.
- `GET /api/whatsapp/broadcast/cron` (migration 053) — delivers
  scheduled broadcasts. It is deliberately the *resume* machinery from
  migration 038 (`broadcast-resume.ts` → `broadcast-core.ts`), not a
  third fan-out: claim the delivery lock, plan from the frozen
  `broadcast_recipients`, deliver in `after()`. Quiet hours
  (`lib/broadcasts/quiet-hours.ts`, jsonb `{start, end, tz}`) defer a due
  campaign to the end of its window. A tick also continues at most one
  scheduled campaign left `sending` with recipients pending
  (`broadcast-continue.ts`: lock free, appointment at most 7 days old,
  the reason its pass stopped no longer true, and only from the routed
  number: while that phone is logged out it waits, no stand-in; one shared
  by the phones goes on from whichever is connected and has room, 466); one sent from the wizard
  has no appointment and is finished by the detail page's Resume. Every
  pass runs through `broadcast-pass.ts`: the lock's timestamp is its
  owner's token. Every tick also runs migration 066's recipient
  reconcile.
- `GET /api/whatsapp/health/cron` (migration 065) — the channel health
  sweep. The automation cron also runs it, throttled to once per 5
  minutes per process, so an install that pings only that one is
  covered.
- The automation cron also drains the inbound WhatsApp queue (migration
  264, `lib/whatsapp/inbound-drain.ts`) once a minute per process: it has
  no endpoint of its own, so an install without that cron retries nothing.
- `GET /api/journeys/cron` (migration 086) — the journey tick: due
  timers and outbox items.
- `GET /api/deal-rooms/cron` (migration 088) — rooms stuck in
  `creating`, and stale invite claims.
- `GET /api/pbx/cron` (migration 089) — recordings, call-backs, event
  retries, purge.

- **Only in a sales chat.** `salesChatOnce` (`lib/ai/not-sales-chat.ts`) is
  one lazy decision per inbound message, passed as `salesChat` to Flows,
  journeys, automations and the AI reply. Not a sales chat, or unreadable:
  no flow or journey takes the message and message steps are skipped
  (`sales_answers_off` carries that across a wait); internal steps run, except
  `assign_conversation` and campaign rotation (who holds a chat may read
  it). A
  new customer-facing dispatcher takes the check too.
- **Nothing answers a message that reaches us over an hour late (467).** A
  number that was blocked hands over its backlog at once. The pipeline gives
  Flows, journeys, automations and the tag dispatches `withLate(salesChat)`:
  the same stand-down, but here `assign_conversation` runs
  (`late_answers_off` carries it across a wait). Priority, pins, campaign
  sorting and the pipeline's own assignment take the plain check.

**Bounds (2026-11-25).** The cron calls every `schedule*()` before the drain, because their
`after()` work starts only once the route answers: keep a new job there. The drain
(`fairDueRows`, `lib/cron/fair.ts`) works one row per account and round, 50 in all (the first round
always whole), 5 lanes, 25 s; a run slower than 5 s goes on by itself while its lane turns to
another account, and its own account is free again once it has ended. `lib/automations/limits.ts`: 100 steps per resume, 10 webhook calls per run
(waits included), shared with the runs its chat-tag steps dispatch (`RunBudget`), and 5,000 parked
runs per account. `validate.ts` refuses an automation over the first two; an older one stops there.
