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
  handler runs on the approver's RLS client, never the service role.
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

`proposed` → `approved` → `executed` | `failed`; `proposed` →
`rejected` | `expired` (after 7 days, swept by the automations cron).
Written by the service role (agents run server-side) through
`agent_proposal_create`; people decide only through
`agent_proposal_decide`. Readable by the assignee, owners/admins, and
anyone who can read the record (`case_rls_can_read` for a case). The
assignee is the case's agent, else its coordinator.

On `executed`, the proposal records the row it produced
(`result_table`, `result_id`). The change checker's runner adds
`agent_proposal_id` and the agent key to a finding's `evidence` when an
executed proposal produced the checked row; the maker stays the person
who approved.

## Screen

`/agent-work` (nav: "Agent work"): proposals for me, then (team leader
and up) for my team. Each row: the agent, the record, the action in
words, the reason, Approve / Reject. `suggest` tools show no Approve.
Settings → AI → Agent tools lists each catalogue tool with its level,
its approval rate and the raise rule's state.

## Catalogue

`lib/agent-work/catalogue.ts` is the one list of agent tools, built from
`lib/ontology/system.ts` (`TOOLS`) and the assistant registries' risk:
name, concept, effect, risk, and whether it can execute in the queue
(phase 1: the two case WRITE tools).
