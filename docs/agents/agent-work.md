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
- Nothing sends to a customer. Proposals hold ids, codes and a short
  reason (at most 280 characters, redacted before storing), never
  message or document text.
- Bank guests see nothing (`current_account_id()` is NULL for them).

## Raise rule (`auto`)

`agent_tool_trust_set(p_tool, p_level)`, caller an owner or admin of the
ACTIVE workspace. Lowering (`ask`, `suggest`) is always allowed. Raising
to `auto` needs, for that tool in that workspace over the last 90 days,
at least 20 decided proposals and at least 95% of them approved. The
numbers live in one SQL function and one TS constant, compared by test.

## Proposal lifecycle

`proposed` → `approved` → `running` → `executed` | `failed`;
`proposed` → `rejected` | `expired` (after 7 days, swept by the
automations cron). `running` is the executor's claim
(`agent_proposal_claim`, service role: approved → running in one
`UPDATE … WHERE status = 'approved'`), so a proposal runs at most once
however many requests race for it; `agent_proposal_mark` moves only
`running` → `executed` | `failed`; `agent_proposal_release` gives a
claim back (running → approved). A `running` proposal counts as
decided and approved in the raise rule.
Written by the service role (agents run server-side) through
`agent_proposal_create`; people decide only through
`agent_proposal_decide`. Readable by the assignee, owners/admins, and
anyone who can read the record (`case_rls_can_read` for a case). The
assignee is the case's agent, else its coordinator (`cases.agent_id`,
`cases.coordinator_id`), each only while a live staff member of the
workspace (not deactivated, not a bank guest: the change checker's
rule); with neither, `proposeCaseAction` refuses `NO_ASSIGNEE`. The
record of a phase-1 proposal is the case (`concept` 'case') for both
tools. The expiry sweep runs every 5 minutes on the automations cron.

Running an approved proposal (`runApprovedProposal`): only its
decider, in their active workspace, loaded through their own client.
Stored arguments that no longer hash to `action_hash` (or that the
parser refuses) are marked `failed` (`HASH_MISMATCH`, `BAD_ARGS`) and
nothing runs; a handler's refusal is marked `failed` with its code in
upper case (`CHANGED`, `REFUSED`, `NOT_FOUND`, `BAD_ARGS`, `FAILED`). It
claims the proposal after those reads and before anything else; a claim
that fails is `NOT_APPROVED` and nothing runs (a second run of the same
proposal never reaches the handler; pinned by a test). A gate refusal
before the handler ran (rate limit, pending cap, a lost confirm) releases
the claim, so it is `approved` again and the decider can try again. A run
that breaks after the claim in an unexpected way (`UNAVAILABLE`) leaves
it `running`: it may have reached the handler, so it never runs again.

On `executed`, the proposal records the row it produced
(`result_table`, `result_id`): `case_notes` for `case_add_note`,
`case_stage_history` for `case_move_stage` (`case_set_stage` does not
return it, so the handler reads the approver's newest move of the case
to that stage right after the move; a failed read records no row). The change checker's runner adds
`agent_proposal_id` and the agent key to a finding's `evidence` when an
executed proposal produced the checked row; the maker stays the person
who approved.

## Screen

`/agent-work` (nav: "Agent work", agent and up, `AgentOnlyLayout`):
proposals for me, then (team leader and up) for my team. Each row: the
agent, the record, the action in words, the reason, the time left,
Approve / Reject. `suggest` tools show no Approve ("Suggestion only").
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
  RLS), and `canApprove` (false at `suggest`).
- `POST /api/agent-work/proposals/[id]/decide` `{approve}` —
  `decideProposal`, then on approve `runApprovedProposal` at once with
  `after()` as its defer; answers `{status, run}`.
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
