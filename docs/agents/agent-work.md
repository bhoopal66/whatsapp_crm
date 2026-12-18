# Agent work (phase 1 of the agentic plan)

The rails that let agents do CRM work with a person in the loop. The
product owner's decisions (2026-12-13):

- **Ask every time at the start.** Every agent WRITE waits for a person.
- **Trust is per tool, per workspace.** Three levels: `suggest` (shown
  only; the person makes the change by hand), `ask` (default: a person
  approves the exact action), `auto` ("do it and report").
- **Owners (shown as Superadmin) and admins** may raise a tool to `auto`,
  only once it has a track record; any admin may lower a tool.
- **Cases and documents first.** Phase 1 executes only the case
  Assistant's WRITE tools (`case_move_stage`, `case_add_note`).
- The agent is the maker, the approving person is the maker of record,
  and the change checker (427, `change-checks`) checks the result.

## Invariants

- No agent action ever runs without a person in phase 1. `auto` is
  stored and its raise rules are enforced, but nothing executes on
  `auto` yet: an `auto` tool behaves as `ask` until phase 6 adds an
  executor with a named actor. Pinned by a test.
- Approving a proposal runs the tool through the existing assistant
  safety gate (`lib/assist`, 120): a pending action is held and
  confirmed with a HumanOrigin minted from the approver's session, so
  the confirm, its audit row and the hash check are the gate's own. The
  handler acts as the approver: the case Assistant's own handlers
  (`caseAssistHandlers`, scope = the approver), which load the case as
  the case routes do and write through the actor-checked `case_*` RPCs,
  exactly as the person's own click (`runApprovedProposal` in
  `lib/agent-work/proposals.ts`).
- A proposal binds one exact `{tool, args}` (the gate's `action_hash`).
  Editing means rejecting and proposing again; approval never takes new
  arguments.
- DANGEROUS tools and any tool not in the catalogue can never be `auto`
  (`agent_tool_never_auto()` in SQL mirrors `NEVER_AUTO` in TS; a test
  compares them).
- Nothing sends to a customer. Proposals hold ids, codes, a short
  reason (at most 280 characters) and the tool's arguments: a stage
  move's case id and two stage names, and for `case_add_note` the
  proposed note itself (at most 1,000 characters). The reason and the
  note both go through `lib/memory/redact` before they are stored, so
  what is stored and hashed is the redacted text (`storedReason`,
  `storedArgs`); a note the redactor refuses, or that redaction pushes
  past 1,000 characters, is refused `BAD_NOTE`. Never message or
  document text beyond that note.
- Bank guests see nothing (`current_account_id()` is NULL for them).
- A customer's access request exports the proposals on their cases
  (`privacy_agent_proposals_export`, registered in `privacy_extensions`;
  staff ids and the hash stripped by `privacy_strip`). Kept on erasure
  with the case: no erase function (`data-map.ts`: KYC, exported).

## Raise rule (`auto`)

`agent_tool_trust_set(p_tool, p_level)`, caller an owner or admin of the
ACTIVE workspace. Lowering (`ask`, `suggest`) is always allowed. Raising
to `auto` needs, for that tool in that workspace over the last 90 days,
at least 20 decided proposals and at least 95% of them approved. Only a
settled outcome counts: decided = `rejected`, `executed`, `failed`;
approved = `executed`, `failed` (a failed run was still approved). An
approval that has not run (`approved`, `running`) or never ran
(`expired`) counts neither way. The numbers live in one SQL function and
one TS constant, and the two status lists in `agent_tool_trust_set`'s
FILTERs and `RAISE_DECIDED_STATUSES` / `RAISE_APPROVED_STATUSES`
(`trust.ts`), compared by test.

## Proposal lifecycle

`proposed` → `approved` → `running` → `executed` | `failed`;
`proposed` → `rejected` | `expired`, and `approved` → `expired` (an
approval that never ran: after 7 days, swept by the automations cron).
`running` is the executor's claim
(`agent_proposal_claim`, service role: it locks the row with
`SELECT … WHERE status = 'approved' AND expires_at > now() FOR UPDATE`,
false if there is none, then approved → running), so a
proposal runs at most once however many requests race for it, and
never after its time. In the same locked read it refuses a proposal
whose tool is now at `suggest` (lowered after the approval):
`AGENT_TRUST_SUGGEST` (55000), and the proposal stays `approved`, so it
runs only if the tool is raised again before it expires; `agent_proposal_mark` moves only
`running` → `executed` | `failed`; `agent_proposal_release` gives a
claim back (running → approved). An expired proposal may carry a
decider (approved, then swept).
Written by the service role (agents run server-side) through
`agent_proposal_create`; people decide only through
`agent_proposal_decide`. Readable by the assignee while they can still
read the case (`case_id IS NULL OR case_rls_can_read(case_id)`: an
assignee moved off the case sees and decides it no more), owners/admins,
and anyone who can read the record (`case_rls_can_read` for a case);
the assignee may decide on the same terms. The
assignee is the case's agent, else its coordinator (`cases.agent_id`,
`cases.coordinator_id`), each only while they can write the case: a
live staff member of the workspace (not deactivated, not a bank guest:
the change checker's rule) and at least an agent (161's `case_role`; a
viewer could neither read nor run it); with neither, `proposeCaseAction`
refuses `NO_ASSIGNEE`. The
record of a phase-1 proposal is the case (`concept` 'case') for both
tools. The expiry sweep runs every 5 minutes on the automations cron.

Running an approved proposal (`runApprovedProposal`): only its
decider, in their active workspace, loaded through their own client.
Stored arguments that no longer hash to `action_hash` (or that the
parser refuses) are marked `failed` (`HASH_MISMATCH`, `BAD_ARGS`) and
nothing runs; a handler's refusal is marked `failed` with its code in
upper case (`CHANGED`, `REFUSED`, `NOT_FOUND`, `BAD_ARGS`, `FAILED`). It
claims the proposal after those reads and before anything else; a claim
that fails is `NOT_APPROVED`, one refused for `suggest` is
`TRUST_SUGGEST`, and nothing runs (a second run of the same
proposal never reaches the handler; pinned by a test). A gate refusal
before the handler ran (the hold `denied`: rate limit, pending cap; a
missing nonce; a refused confirm; a refused consume) releases the
claim, so it is `approved` again and the decider can run it again
(`POST …/run`, "Run again") until it expires. When the gate had already
held a pending action (missing nonce, refused confirm), that action is
cancelled first through the gate's own `cancelPending` (pending →
denied, audited `DENY:NO_NONCE` / `DENY:CONFIRM_REFUSED`). Only a
`denied` hold is released: a hold that answers `ok` or `error` means the
handler ran without a confirm (a broken layer), so it is never released:
`ok` is marked `executed` with no result row, `error` `failed`
`UNEXPECTED_RUN`, both logged. A run that breaks after the claim in an
unexpected way (`UNAVAILABLE`), or is cut off by a restart, leaves it
`running`: it may have reached the handler, so it never runs again.
While it is, it holds its action on the record
(`agent_proposals_one_open` and 436's `_one_open_record` count
`running`, as `OPEN_PROPOSAL_STATUSES` does) and counts toward
`MAX_OPEN_PER_CASE`. 437's sweep (`agent_proposal_expire`) ends it an
hour after its claim (`claimed_at`) as `failed`, `RUN_LOST`: never back
to `approved`, so a person looks at the record first, and the agent may
propose again. Re-running 428 puts
its own `agent_proposal_claim` and `agent_proposal_expire` back: re-run
437 after it. `verify-agent-run-lost.sql`.

On `executed`, the proposal records the row it produced
(`result_table`, `result_id`): `case_notes` for `case_add_note`,
`case_stage_history` for `case_move_stage` (`case_set_stage` does not
return it, so the handler reads the approver's newest move of the case
to that stage right after the move, one row: `CaseStore.lastStageMoveId`,
not the case's history; a failed read records no row). The change checker's runner adds
`agent_proposal_id` and the agent key to a finding's `evidence` when an
executed proposal produced the checked row; the maker stays the person
who approved. The link is read when the finding is made, and the
proposal is marked `executed` (with its row) only after the handler's
write has committed: a finding the change checker creates in between
lacks the agent link (the change itself is still checked, with the
approver as maker), and so does one for a run whose mark failed.

## Screen

`/agent-work` (nav: "Agent work", agent and up, `AgentOnlyLayout`; a
sales area, `SalesOnlyLayout` and `RESTRICTED_PATHS`, and its three
proposal routes call `assertSalesAccess`, so a restricted department
(192) gets 403):
proposals for me, then (team leader and up) for my team. Each row: the
agent, the record, the action in words, the reason, the time left,
Approve / Reject. `suggest` tools show no Approve ("Suggestion only").
A proposal I approved that is still `approved` (its run was stopped by
the gate before anything ran) shows Run again.
Settings → AI → Agent tools (`agent-tools`, an `EDITOR_TAB`: owners and
admins) lists each catalogue tool with its level, its approval rate and
the raise rule's state. Display logic is pure, in `view.ts`
(`proposalAction`, `timeLeft`, `effectiveLevel`, `trackRecords`,
`raiseBlock`); `PROPOSAL_STATUSES` ↔ 428's status CHECK (`view.test.ts`).

Routes (internal, `{ error, code }` on refusal):

- `GET /api/agent-work/proposals?scope=mine|team` — through the
  caller's RLS client. `mine` = assigned to the caller (agent and up);
  `team` = everything else RLS gives them (`requireRole('team_leader')`).
  Open first (soonest expiry), then decided or expired in the last 7
  days, at most 100. Display fields only: never `args`, the hash or the
  assignee; the action comes as `action` (`proposalAction`), the case
  display ref as `case_ref` (case number, else ref number, read through
  RLS), `canApprove` (false at `suggest`) and `decidedByMe` (whether the
  caller decided it; never who did). A `proposed` or `approved` row past
  its time reads `expired`, as the sweep will make it.
- `POST /api/agent-work/proposals/[id]/decide` `{approve}` (agent and
  up, as the list) — `decideProposal`, then on approve
  `runApprovedProposal` at once with `after()` as its defer; answers
  `{status, run}`.
- `POST /api/agent-work/proposals/[id]/run` (agent and up; no body) —
  `runApprovedProposal` only, so only the proposal's decider, in their
  active workspace, runs an `approved` one again. Answers `{run}` for an
  executed, failed or gate-refused run; `NOT_FOUND` 404, `NOT_DECIDER`
  403, `NOT_APPROVED` / `NOT_EXECUTABLE` / `TRUST_SUGGEST` 409,
  `UNAVAILABLE` 503. The screen shows `TRUST_SUGGEST` as "set to
  suggest, make the change by hand", from either route.
- `GET|POST /api/agent-work/trust` (`requireRole('admin')`) — each
  catalogue tool's level, record over the window (counted as
  `agent_tool_trust_set` counts, `trackRecords`) and `raiseBlock`
  (mirrors `canSetTrust`); POST is `setTrust`. The database decides.

## Catalogue

`lib/agent-work/catalogue.ts` is the one list of agent tools, built from
`lib/ontology/system.ts` (`TOOLS`) and the assistant registries' risk:
name, concept, effect, risk, and whether it can execute in the queue
(phase 1: the two case WRITE tools). Only the assistant surfaces
(staff, inbox, case, call Assistants) count; the MCP server and the
Copilot are public-API clients, not agent tools. No `NEVER_AUTO` name
is in the catalogue today and no catalogue tool is DANGEROUS
(`catalogue.test.ts`). Every function that takes a tool name refuses
one the catalogue does not know before any database call. Nothing in
`lib/agent-work` sends to an AI provider, so no `assertAiTransfer`.

## Phase 2: the first case agents (cases and documents)

Two rule-based agents (no AI, so no `assertAiTransfer`) that run from the
automations cron and only PROPOSE into `agent_proposals`; a person approves
each one on `/agent-work`.

- **New queue tool `case_task_create`** (WRITE): creates an internal case
  task through `CaseToolsStore.createTask` (RPC `case_task_create`) as the
  approver. Never messages a customer. Added to the case Assistant registry
  and to `QUEUE_EXECUTABLE`; the ontology `system.ts` lists it.
- **`missing_docs` agent:** for each OPEN `case_stage_docs_missing` finding
  (427), proposes one `case_task_create` per doc key ("Collect <document
  label>"), skipping a key that already has an open task for it (case tasks
  and the desk's own doc tasks, `runDeskDocTasks`), and any key already
  proposed and still open.
- **`sla_risk` agent:** for each running SLA timer whose time left is under
  a set share of its budget (one constant, pinned by test), proposes one
  `case_task_create` ("Act before the SLA is missed: <timer>"), once per
  timer per breach window.
- **Both agents:** never touch a closed case or a case with a live
  withdrawal request (429); never propose stage moves; never run "Request
  missing documents" (it messages the customer); at most N open proposals
  per case per agent (one constant); a per-workspace switch per agent in
  Settings → AI → Agent tools (owner/admin; ON by default, the product owner's call 2026-12-14: an agent only proposes);
  proposals carry ids and codes and a fixed reason sentence, no customer
  text. The assignee is the case's agent, else its coordinator.

### Phase 2 as built (431)

- `case_task_create` (`lib/case-assist/tools.ts`): `{caseId, title, dueAt?}`,
  exact keys; title one line, trimmed, at most 120 characters
  (`CASE_TASK_TITLE_MAX`); `dueAt` exactly as `toISOString` writes it (a
  stable hash). The handler loads the case as a writer, refuses a closed
  case or one with a live withdrawal request (`hasLiveWithdrawal`; 431's
  function refuses both too: `CASE_CLOSED`, `WITHDRAWAL_LIVE`), and calls `CaseToolsStore.createTitledTask` → 431's
  `case_task_create_titled` (service role, the approver as `p_actor`;
  `case_task_create` takes only a bank template, so the titled task is
  its own function: template_key `agent_task`, owner the case's agent
  while they can still write the case, else the actor: an agent
  deactivated or demoted since the proposal leaves the task to whoever
  approves it). Result row `case_tasks`. The title is redacted like a
  note (`storedArgs`); `stored.ts` holds the pure store helpers
  (`storedAction`: the args and hash an agent would store).
- Switches: `agent_settings` + `agent_keys()` + `agent_enabled` +
  `agent_set_enabled` (427's pattern; `AGENT_SETTING_INVALID` 22023,
  `AGENT_SETTING_ROLE` 42501). `AGENT_KEYS` ↔ `agent_keys()` ↔ the CHECK
  (`agents/keys.test.ts`); `LIVE_WITHDRAWAL_STATES` ↔ 429's one-live
  index ↔ 434. A switch read that errors counts as off for that run.
- **A live withdrawal is asked of 434's `case_live_withdrawals`** (runner
  and `hasLiveWithdrawal`), never read from `case_withdrawal_requests`:
  429 closes its tables to the service role too. Until 434 both read the
  table, every unit test passed and every real run failed. So the
  stand-in database in `runner.test.ts` refuses any table it was not
  given, and `verify-case-agents.sql` reads each table the runner reads,
  as the service role (the test compares the two lists: a new direct read
  goes into both).
- `agents/plan.ts` (`screenCandidates`) is the shared rule: tenancy,
  closed, live withdrawal, then de-duplication by the stored args' hash
  (blocked by any open proposal of the agent on the case, or any
  proposal since the trigger began: the finding's `created_at`, the
  timer's `started_at`), then `MAX_OPEN_PER_CASE` counting open
  (proposed, approved, running) plus planned. `missing-docs.ts` and
  `sla-risk.ts` plan; `runner.ts` (`runCaseAgents`) reads with the
  service role per workspace (at most `TRIGGER_MAX` = 100 findings and
  timers each, so one busy workspace never starves another) and calls
  `proposeCaseAction`. SLA timers at risk come from 431's
  `agent_sla_risk_timers(account, now, SLA_RISK_SHARE, 100)`; the share
  lives only in TS. 431's unique index `agent_proposals_one_open` (one
  open proposal per workspace, agent, case and action hash) makes a
  racing second run fail with 23505: `ALREADY_PROPOSED`, counted as
  `skipped`, never `failed`. Cron: `scheduleCaseAgents` (5 min,
  single-flight). `verify-case-agents.sql`.

## Phase 3: banks and team chat

The hard rule for this phase: **nothing an agent proposes or runs may
reach a bank guest or a customer.** So no queue tool may call
`sendRoomMessage`, write `group_messages`, add to `deal_files`, or post
in a `chat_channels` row a guest can read (a `team` or `private` channel
with a guest member, `chat_channels_with_guests`). Staff-only places an
agent may write: the case file (`case_file_builds`), a bank workspace
(126: `bank_ws_access` gives a guest no path in), and a deal room's Team
notes. Built in two parts, one PR each.

### Phase 3a: the bank pack agent (rule-based, no AI)

- **New queue tool `case_file_build`** (WRITE): `{caseId}`, exact keys.
  Builds the case's bank file (182's: a cover, an index and, where the
  bank's spec says merged, every required document in one PDF) as the
  approver, through the same
  `assembleCaseFile` the `POST /api/cases/[id]/build` route uses, after
  the same tenancy load (`loadCaseForCaller`). 182 decides who may build
  (coordinator, team leader, admin) and when (`FILE_NOT_READY`,
  `CASE_CLOSED`); the handler also refuses a live withdrawal request.
  It never sends the file anywhere: Compass and the coordinator still
  submit. Result row `case_file_builds`. In the case Assistant registry,
  `QUEUE_EXECUTABLE` and `system.ts`.
- **`bank_pack` agent:** for each open case in stage `Review` whose
  Ready check passes (`desk_case_ready_eval` / `case_file_build_gate`, 366) and that has no ready build yet, proposes one `case_file_build`
  ("The case file is ready to build for <bank code>"). Assignee: the
  case's coordinator while they still hold that bank and can build,
  else the case's team leader; none → not proposed. Same shared
  rule as phase 2 (`screenCandidates`: tenancy, closed, live
  withdrawal, de-dup, `MAX_OPEN_PER_CASE`), its own switch
  (`agent_keys()` gains `bank_pack`, ON by default like the case
  agents), `TRIGGER_MAX` reads per workspace, run from the automations
  cron with the case agents.
- **Guest guard, pinned by test:** a catalogue test fails if any
  `QUEUE_EXECUTABLE` handler module imports the deal-room send path or
  a team-chat post function.

### Phase 3a as built (433)

- `case_file_build` (`lib/case-assist/tools.ts`): `{caseId}`, exact keys.
  The handler loads the case as `POST /api/cases/[id]/build` does
  (`loadCaseForCaller`, no write flag: 182's gate decides who builds),
  refuses a live withdrawal request (`hasLiveWithdrawal`: `refused`), then
  calls `assembleCaseFile` with the approver as `actor` and the service
  role's storage. It returns `{buildId, version}` (never the object
  path); result row `case_file_builds`. 182's refusals are its error
  codes, lower case in the handler and upper case on the proposal
  (`BUILD_REFUSAL_CODES`: `NOT_ALLOWED`, `CASE_CLOSED`, `FILE_NOT_READY`,
  `READY_CHECK_FAILED`, `BUILD_INVALID`, `BUILD_STALE`, `BUILD_TOO_LARGE`,
  `FORM_NOT_FLATTENED`, `FILE_INTEGRITY`); `CASE_NOT_FOUND` is
  `NOT_FOUND`, `STORAGE_UNAVAILABLE` `FAILED`, any other 182 refusal
  `REFUSED`. `CASE_ASSIST_ERROR_CODES` (handlers.ts) is the one list
  `runApprovedProposal` reads. The case Assistant's model never proposes
  it (`actions.ts` plans stage moves and notes only), so the panel's run
  route never sees these codes.
- `433_bank_pack_agent.sql`: `agent_keys()` and the CHECK gain
  `bank_pack` (restates 431's `agent_keys()`: apply in order, once; a
  re-run of 431 drops the key, which turns the agent off, until 433 runs
  again). `agent_bank_pack_cases(account, now, limit)` (service role,
  SECURITY DEFINER, applied as a superuser or BYPASSRLS role): open
  cases in stage `Review`, no `ready` build, no live withdrawal request,
  `case_file_ready` and `desk_case_ready_eval(...).ready` (applied to
  every case, desk or not, so with the reviewer on a sign-off is
  needed); per row the bank code, `since` = latest of the case's
  opening, its last entry into its stage and its newest passed file, and
  the assignee: the coordinator while `case_holds_bank` and their
  `case_role` is a builder (coordinator, team_lead, admin, super_admin),
  else the lowest-id leader of the case's agent (446: of the last team of
  one who has left) whose `case_role` is a builder; a case with neither is not answered (and
  counted nowhere). Oldest case first, at most `TRIGGER_MAX` per
  workspace. `verify-bank-pack-agent.sql`.
- `agents/bank-pack.ts` (`planBankPack`): a NULL assignee is never
  planned (433 leaves such a case out, as one with an open bank_pack
  proposal or one made since its `since`, before the limit is taken); the reason is "The case file is ready
  to build for <bank code>." (the code only when it matches 122's
  `case_banks_code_check`). `screenCandidates` is generic over the two
  agent tools; a candidate may carry its `assignee`, which
  `proposeCaseAction` takes instead of the case's agent/coordinator and
  still checks as live staff, at least an agent (a named person who is
  not is `NO_ASSIGNEE`, never someone else). The runner reads
  `agent_bank_pack_cases` only while the agent's switch is on, and a
  failure of that read, or of the reads its plan needs, counts as a
  failure for bank_pack alone (the other two agents still run); it does
  not read case tasks for this agent.
- Failure codes have words: `FAILURE_CODES` (`view.ts`) lists every code
  a failed run stores, each with a sentence under `AgentWork.failures` in
  en, ar and ko (`view.test.ts` compares the list with the handlers' and
  `runApprovedProposal`'s codes). A new handler code needs both. The row
  keeps no document name, so a `FORM_NOT_FLATTENED` or `FILE_INTEGRITY`
  failure sends the person to the case page, whose own build names it.
- A run cut off before its mark (the server restarted mid-build) kept
  bank_pack off that case for good until 437: its sweep now ends it
  after an hour (`RUN_LOST`, above).
- Guest guard (`lib/agent-work/guest-guard.test.ts`): finds every module
  that defines a `QUEUE_EXECUTABLE` tool's handler (`<tool>: async`
  under `src/lib`) and fails if one imports `lib/deal-rooms/operations`,
  `lib/deal-rooms/transcript`, `lib/chat/api`, `lib/automations/engine` or
  `lib/automations/team-chat-post`, or names `sendRoomMessage` or a
  `chat_post_*` RPC. Direct imports only: the handler module's own
  wiring (`lib/cases/server` → … → the automations engine) reaches
  team-chat-post transitively today, so a transitive walk would fail on
  code no queue tool calls.

### Phase 3b: deal room summaries (AI, staff-only)

- **`deal_room_summary` agent (rule-based trigger):** for each open deal
  room with at least `SUMMARY_MIN_MESSAGES` new group messages (one
  constant, pinned by test) since its last summary note (or since the
  room opened), proposes one `deal_room_summarise` ("Summarise the deal
  room: <n> new messages"). The proposal holds the room id and counts
  only, never text. Assignee: a staff manager of the room (the person
  the room's own rules let make a transcript), else nobody (skipped).
  Same shared rule as the other agents (switch `deal_room_summary` in
  `agent_keys()`, ON by default, its own failure kept to itself, caps
  per workspace, de-dup by open proposal and `since`).
- **New queue tool `deal_room_summarise`** (WRITE): `{roomId}`, exact
  keys. Runs only when the approver approves, as the approver: checks
  the approver may manage the room (`deal_room_access`, ACTIVE account
  first); reads the group messages since the last summary the way the
  room's screen does; masks them (the same redaction the other
  assistants use, failing closed: if masking fails, nothing goes to the
  AI); calls `assertAiTransfer` with purpose `deal_room_summary`; one
  `generateReply` with its own `ai_usage_log` mode; then posts the
  summary into the room's **Team notes** (its `deal_room` kind
  channel, whose messages a guest never reads) through one function
  that refuses any channel that is not `deal_room` kind. Never
  `sendRoomMessage`, never `group_messages`, never `deal_files`.
- **Guest guard:** the guard test keeps every forbidden module; the
  Team notes poster is its own module, allowed by name, and has a test
  that it refuses a `team`, `private` or `dm` channel.
- **Staff updates in bank workspaces** are left out of this PR; added
  later only if asked for.

### Phase 3b as built (436)

- `436_deal_room_summary_agent.sql`: `agent_keys()` and the CHECK gain
  `deal_room_summary` (restates 433's `agent_keys()`: apply in order,
  once). `agent_deal_room_summary_since(account, room)`: the room's
  opening (`opened_at`, else `created_at`), or later the `upto` of the
  newest system post in its Team notes with meta `source =
  'deal_room_summary'` (read only when it looks like a time).
  `agent_deal_room_summary_rooms(account, now, min, limit)`: open rooms
  with at least `min` non-system group messages after `since`, with the
  assignee (the lowest-id live staff admin of the room's channel, else
  the contact's live staff owner if they can open the room: a member of
  its channel or a workspace owner/admin; at least an agent; nobody: left
  out). Without that condition a customer's new owner was asked, could
  not run it (`deal_room_can_manage` counts them, 312's
  `deal_room_access` does not) and was asked again every day.
  A room is hidden while a `deal_room_summary` proposal on it is open
  (proposed, approved, running), and for 24 hours after one that ended
  without a summary (rejected, failed, expired; measured from when it
  ended: an expired one at `expires_at`, whether or not it had been
  approved; else `executed_at`, else `decided_at`; never from
  `created_at`, so a proposal that waited a day for its no is not asked
  again at once): `SUMMARY_RETRY_HOURS` in `keys.ts`, pinned to
  the SQL by `keys.test.ts`. An executed one needs no rule: its note
  moved `since`. Both functions service role only. Ids, counts, times.
- `agent_proposals_one_open_record` (436): unique on (account_id, agent,
  record_id, action_hash) where `case_id IS NULL` and the status is
  open; 431's `agent_proposals_one_open` never collides on a NULL
  case_id. The precondition refuses the file on existing duplicates
  before any DDL (as 431). `proposeDealRoomSummary` maps its 23505 to
  `ALREADY_PROPOSED`; the runner counts that as skipped.
- `agents/deal-room-summary.ts` (`planDealRoomSummary`): restates the
  answer's rules on each row (this workspace's room, an assignee, at
  least `SUMMARY_MIN_MESSAGES`, one per room) and plans
  `{roomId, newMessages, assignee}`. Not a case agent: no
  `screenCandidates`, no case reads.
- `runner.ts`: the case agents loop over `CASE_AGENT_KEYS` (`keys.ts`;
  `keys.test.ts` holds that they plus `deal_room_summary` are
  `AGENT_KEYS`, so a new key is never silently skipped). Per workspace,
  after the case agents' block and in its own try/catch:
  `agent_enabled(deal_room_summary)`, then the rooms read
  (`TRIGGER_MAX`), then one `proposeDealRoomSummary` per planned room.
  A throw there is one failure for this agent only; a case agents'
  failure never stops it. The cron's summary keeps its shape (the
  counts include the summaries); `workspaces` counts a workspace with
  a room as with a case trigger.
- Agent work screen: `proposalAction` reads `deal_room_summarise` as
  `{kind: 'summarise_room', roomId}` ("Summarise the deal room into Team
  notes"), and `proposalHref` links a caseless proposal to
  `/chat/rooms/<roomId>` (a case's to `/cases/<id>`). RLS on the room
  still decides what opens.
- Privacy: 436 registers `deal_room_summaries` in `privacy_extensions`.
  The customer's rooms are those whose `contact_id` is theirs or that
  have them as a participant (not our number's row); the export lists
  the summary notes of the rooms that are the customer's own
  (`deal_rooms.contact_id`) only, a participant's export gets none, the
  erase (both kinds of room) empties them (`'[erased]'`,
  `erased_at`, as `chat_erase_person`) and keeps the meta, so `since`
  does not move back and the erased history is not summarised again.
  With a note go its forwarded copies in any channel (recursively), the
  edit history of a deleted one, and the bells and queued pushes that
  quote them (`privacy_deal_room_summaries_empty`, owned by
  `internal_message_edits`' owner: 087's guard lets nobody else delete
  history). Deleting a customer deletes their closed rooms but not the
  channels: the statement trigger `deal_rooms_empty_summaries` empties
  those summaries the same way, since nothing finds them afterwards. A
  participant's deletion empties nothing (the room is another
  customer's, and stays): erase them first. The handler looks at the
  messages again after the AI call and posts nothing when one lost its
  words meanwhile, so an erase during the call is not undone by the
  note.
  `internal_messages` stays NOT_PERSONAL in `data-map.ts`, with a note.
- The handler re-checks before its AI call (`roomOpenRefusal` in
  `team-notes.ts`, service role, active account): the room still `open`
  (else ROOM_CLOSED), its channel not archived and the workspace's
  internal chat on (else SUMMARY_FAILED). The proposal may be days old.
- The prompt: one line per message, `<who>: <text>`, with line breaks
  inside a message written as ` / ` (a customer's line break followed by
  "Our team: …" would otherwise read as us) and each message clipped to
  `SUMMARY_MESSAGE_MAX_CHARS` after masking, never before. The call has
  its own cap and time (`SUMMARY_MAX_TOKENS`, `SUMMARY_TIMEOUT_MS`): the
  defaults are a chat reply's, and a cut-off answer is refused.
- Only the newest 200 new messages are summarised per run
  (`SUMMARY_MAX_MESSAGES`): older ones are skipped, `upto` moves past
  them, and the note's first line says how many were left out.
- Known limit. The summaries live in Team notes (`internal_messages`):
  an erasure clears them, but 223's deal room message retention does not
  reach them. Not yet closed. Names typed inside a message are not masked
  (the redactor's rule everywhere).
- `verify-deal-room-summary-agent.sql` (CI step after the bank pack's):
  rooms made through 088's real path; only their opening is moved back.

## Phase 4a: meeting follow-ups and failed flows (rule-based, no AI)

Design approved by the product owner on 2026-12-17 (doc "Phase 4a design:
automation and time agents"). Two agents reach four more concepts: note
taker session, meeting, flow, flow run. Same rails as phases 2 and 3:
rule-based trigger on the automations cron, one exact proposal per item,
a person approves on `/agent-work`, the run is the approver's own click
through the `lib/assist` gate. No AI call (no `assertAiTransfer`), nothing
sent to a customer, team chat or deal room (the guest guard covers both
new handlers).

**Proposals hold ids and counts only, never text.** Words are read at
display and run time through the caller's own RLS, so an erasure of the
meeting or its notes leaves nothing behind in `agent_proposals` and the
run fails `NOT_FOUND`.

- **New queue tool `meeting_action_task`** (WRITE): `{sessionId,
  itemIndex}`, exact keys, `itemIndex` an integer 0 ≤ i <
  `MEETING_ITEMS_MAX` (10). The handler reads the session through the
  approver's RLS client (359: the sender and owners/admins read it),
  refuses a session of another account, notes not `ready`, or an index
  past the notes' `action_items` (`NOT_FOUND`), and creates a `tasks` row
  (085) as the approver, the way a person's own task is made (source
  `manual`, kind `follow_up`, `created_by` and assignee the approver),
  title the item's `task` text, one line, trimmed, at most the tasks
  title limit, linked to the session's `contact_id` only when the
  approver can link it (`can_link_task`; otherwise no contact link, never
  a refusal). `due_at` only when the item's `due` is an exact
  `YYYY-MM-DD` date (end of that day in `DEFAULT_TIME_ZONE`); any other
  `due` is left out, never guessed. Result row `tasks`.
- **`meeting_tasks` agent:** for each session of the workspace with
  `notes_status = 'ready'`, `ended_at` within `MEETING_LOOKBACK_DAYS` (7)
  and at least one action item, proposes one `meeting_action_task` per
  item index (at most `MEETING_ITEMS_MAX`), skipping any index that ever
  had a proposal of this agent (any status: a rejected item is never
  asked again). Assignee: the session's `requested_by`, while their
  profile in that workspace is live staff and at least an agent; else the
  session is skipped (nobody else is asked). Reason: a fixed sentence
  with the item's number, the count and the meeting date, no words from
  the notes. Record: concept `notetaker_session`, `record_id` the session id,
  `case_id` NULL.
- **New queue tool `flow_failure_task`** (WRITE): `{flowId, since}`,
  exact keys, `since` exactly as `toISOString` writes it. The handler
  reads the flow through the approver's RLS client (not found → 
  `NOT_FOUND`), counts its `failed` `flow_runs` with `ended_at >= since`
  (zero → `CHANGED`), and creates a `tasks` row as the approver (as
  above, no contact link), title "Flow <name> failed <n> times since
  <date>, last at step <node key>" within the title limit, due the next
  day at 09:00 `DEFAULT_TIME_ZONE`. Reads names, counts, `current_node_key`
  and `end_reason` only: never `vars`, messages or the customer. Never
  pauses, edits or archives the flow. Result row `tasks`.
- **`flow_failures` agent:** for each flow of the workspace with
  `status = 'active'` and at least `FLOW_FAILURE_MIN` (1) failed run with
  `ended_at` after `since` = the later of `now - FLOW_LOOKBACK_DAYS` (7)
  and the newest `created_at`, `decided_at` or `executed_at` of the
  flow's `flow_failures` proposals (any status; the handler counts every
  failure up to its run, so one that ended before the decision is already
  counted), proposes one `flow_failure_task {flowId, since}`; a flow with
  an open proposal of this agent is skipped. Assignee: the flow's
  `user_id`'s profile in the workspace while an owner/admin and live
  (flows are admin-only in the app); else the workspace's lowest-id live owner/admin; none →
  skipped. Record: concept `flow`, `record_id` the flow id, `case_id`
  NULL.
- **Both agents:** their own switch (`agent_keys()` gains
  `meeting_tasks` and `flow_failures`; ON by default, the owner's call
  for the case agents applies), run per workspace from the same cron
  after the deal room block, each in its own try/catch (a failure is
  counted for that agent only), `TRIGGER_MAX` reads per workspace, a
  racing duplicate (436's `agent_proposals_one_open_record`, 23505) is
  `ALREADY_PROPOSED`, counted as skipped.
- **Migration 452** (`452_meeting_flow_agents.sql`, apply after 451, in
  order, once; it restates 436's `agent_keys()`): the two keys in
  `agent_keys()` and the CHECK; `agent_meeting_task_items(account, now,
  limit)` and `agent_flow_failure_flows(account, now, min, limit)`,
  service role only, SECURITY DEFINER, returning ids, counts, times and
  the assignee, never text; and whatever 428's proposal CHECKs need to
  accept the two concepts. `verify-meeting-flow-agents.sql` in the
  migrations CI, reading every table the runner reads as the service
  role (the `runner.test.ts` stand-in database lists the same).
- **Screen:** `proposalAction` gains `{kind: 'meeting_task', sessionId,
  itemIndex}` and `{kind: 'flow_failure', flowId}`; `proposalHref` links
  a meeting proposal to the meeting's page and a flow proposal to the
  flow editor. The list route adds, for a meeting proposal, the item's
  text read through the caller's RLS (absent when they cannot read it),
  and for a flow proposal the flow's name, never stored. Words in en, ar
  and ko; any new failure code in `FAILURE_CODES`.
- **Catalogue and ontology:** both tools in the catalogue (WRITE, not
  DANGEROUS), `QUEUE_EXECUTABLE`, and `system.ts` (concepts `meeting` /
  note taker session and `flow` / flow run). Tasks they create are the
  approver's own, so `privacy` needs no new entry; `data-map.ts` is
  unchanged unless a new table is added (none planned).

### Phase 4a as built (452)

- Part 1 (the queue tools, `lib/agent-work/tools/`): `meeting_action_task`
  and `flow_failure_task` have their own registry, router and handlers
  (`tools.ts`, `router.ts`, `handlers.ts`, `task-text.ts`), dispatched by
  `runApprovedProposal` through the gate like the deal room summary. Each
  makes one task the way a person's own is made (`POST /api/tasks`):
  `parseCreateTaskBody`, then an insert through the approver's client, so
  085's policy and `tasks_guard` decide as for their own click (source
  `manual`, kind `follow_up`, `created_by` and assignee the approver).
  Codes: `BAD_ARGS`, `NOT_FOUND`, `CHANGED` and `TASK_FAILED` (the task
  body refused or the insert failed: the approver's own task rules said
  no); `FAILURE_CODES` and `AgentWork.failures` have them, and
  `RECORD_FAILURE_CODES` gives `NOT_FOUND`, `CHANGED` and `FAILED` words
  that name the meeting or flow instead of a case
  (`AgentWork.recordFailures.<kind>`).
- The meeting item's index is its place among the items
  `notesFromJson` reads (an object whose `task` is not blank), so 452
  counts items by the same rule. Title: the item's text, one line,
  trimmed, at most `TASK_TITLE_MAX`. Due: the end of the item's `due`
  day in `DEFAULT_TIME_ZONE`, only when `due` is an exact `YYYY-MM-DD`
  (`meetingTaskDue`); anything else, no due date. Linked to the session's
  contact only when `can_link_task`, asked as the approver, says so.
- A flow is read through the approver's RLS client first (ACTIVE account,
  else `NOT_FOUND`); only then are its failed runs counted with the
  service role (`ended_at >= since`, scoped to the flow and workspace):
  an agent's RLS shows only the runs of chats they can open, so their own
  count would be short. Only the count and the newest run's
  `current_node_key` are read, never `vars`, messages or the customer.
  None: `CHANGED`. Title "Flow <name> failed <n> times since <date>, last
  at step <node key>" (the name gives way first), due the next day at
  09:00 `DEFAULT_TIME_ZONE` (`flowFailureDue`).
- Records: concept `notetaker_session` (the ontology's note taker session;
  `meeting` is the in-app video meetings table) and `flow`, `case_id`
  NULL; `tools.test.ts` pins both to the ontology's tables. Links:
  `/meeting-notes?session=<id>` (the notes screen opens that session once,
  `linkedSession`) and `/flows/<id>`. The list route adds the item's text
  or the flow's name, read through the caller's own client, never stored.
- `452_meeting_flow_agents.sql` (apply after 451, in order, once, as a
  superuser or BYPASSRLS role; restates 436's `agent_keys()` and the
  CHECK, so a re-run of 431, 433 or 436 takes the two keys out until 452
  runs again; and once a workspace has saved either switch, that re-run's
  CHECK fails on the row). 428's concept CHECK is a name pattern: nothing
  to add for the two records. `agent_proposals_record_idx` (account,
  agent, record, newest first, caseless) serves both functions.
- `agent_meeting_task_items(account, now, limit)`: one row per item still
  to propose (`session_id`, `item_index`, `item_count`, `ended_at`,
  `assignee`), so `limit` (`TRIGGER_MAX`) caps proposals, not sessions.
  Notes `ready`, `ended_at` in `(now - 7 days, now]`, items counted as
  above, indexes below 10, an index left out once any `meeting_tasks`
  proposal on the session named it (`args -> 'itemIndex'` compared as
  JSON, so a stray value cannot make a cast throw; any status). Assignee
  `requested_by` while their profile in the workspace is live staff of at
  least agent; else the session is left out. Oldest meeting first.
- `agent_flow_failure_flows(account, now, min, limit)`: active flows with
  no open `flow_failures` proposal and at least `min` failed runs ended in
  `(after, now]`, `after` the later of `now - 7 days` and the newest
  `created_at`, `decided_at` or `executed_at` of any `flow_failures`
  proposal on the flow (any status): the handler counts `ended_at >= since`
  with no upper bound at run time, so a failure between a proposal's
  creation and its decision is already in that task's count. **`since` is the first of those
  failures, cut to the millisecond**, not the window's start: the window
  moves every run, the first failure does not, so the args (and their
  hash) stay the same until a person decides and
  `agent_proposals_one_open_record` refuses a racing second proposal; the
  handler counts from it (`>=`), so the first failure is in its count.
  Assignee: the flow's `user_id` while an owner/admin and live in
  the workspace (flows are admin-only: `/flows` layout, `/api/flows*`), else the live owner/admin with the lowest user id;
  nobody: left out. Oldest first failure first.
- A meeting task's title is the action item's text, so once created it
  is readable under `tasks_select` (e.g. by the approver's team leader),
  wider than 359's notes readers; the approver saw the text before
  approving, as when typing the task by hand.
- Assignees are auth user ids (`profiles.user_id`, as 433 and 436; 428's
  `agent_proposal_create` checks the profile of that id in the
  workspace), checked again by `liveStaff` in `proposals.ts`.
- `keys.ts`: `MEETING_LOOKBACK_DAYS` (7), `FLOW_LOOKBACK_DAYS` (7),
  `FLOW_FAILURE_MIN` (1), pinned to 452 by `keys.test.ts`;
  `RECORD_AGENT_KEYS` (`deal_room_summary`, `meeting_tasks`,
  `flow_failures`, in run order) and `CASE_AGENT_KEYS` together are
  `AGENT_KEYS`. `agents/meeting-tasks.ts` (`planMeetingTasks`) and
  `agents/flow-failures.ts` (`planFlowFailures`) restate each row's rules
  (workspace, assignee, index or count, the time window, once per item or
  flow); the flow plan writes `since` with `toISOString`, the only form
  the tool's args take.
- `runner.ts`: after the case agents, each record agent in its own
  try/catch, in `RECORD_AGENT_KEYS` order (`RECORD_AGENT_RUNS`): its
  switch (an error is one failure for it, nothing proposed), its read
  (`TRIGGER_MAX`), its plan, one propose call per row. `ALREADY_PROPOSED`
  is skipped, any other refusal refused. No new direct table read, so the
  `verify-case-agents.sql` list is unchanged (it already lists
  `notetaker_sessions` and `flows`, which `proposals.ts` reads).
- `verify-meeting-flow-agents.sql` (CI step after the deal room
  summary's): fixtures `mf452-`, rolled back.
