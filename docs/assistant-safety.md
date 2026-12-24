# Assistant safety

The **assistant safety** layer is the gate an AI assistant's tool calls
would go through: risk levels, human confirmation, rate limits, a loop
guard and an audit. This is the operator contract for module 019a
(migration 120, `lib/assist/*`).

**Who calls it.** The inbox's Assistant panel (migration 343,
`src/lib/chat-assist/*`, `docs/ai-agent.md`), the case page's
Assistant, a call transcript's and the staff assistant (below). Never in a personal chat (`personal_owner_id`): the
three chat routes answer 409 `personal_chat` and the button is not
shown. It builds
a guard and a router per request with its own registry
(`CHAT_ASSIST_TOOL_SPECS`): `chat_read` and `brain_search` (READ) and
`chat_set_tag`, `chat_create_task`, `chat_assign`, `chat_add_note`,
`brain_remember` (WRITE), each with a handler that writes as the
signed-in person through the app's usual path. The two brain tools
(`src/lib/chat-assist/brain.ts`) exist only while the account's second
brain is on, the person has sales access at agent level or above, and
the AI transfer check (`assertAiTransfer`, purposes `brain_search` /
`brain_remember`) allows it; each handler checks all three again before
it runs. `brain_search` runs for an "ask" with the person's question
(first 300 characters) under the `/brain` search route's rate limit and
visibility, and its hits reach the model as a quoted `<brain>` block
labelled `[B1]`, `[B2]`… with no ids. A "suggest" also runs one
`brain_search` (same guard and limit), limited to this chat's customer
(the handler reads the chat's contact itself; no id is in the args),
with the customer's recent messages as the query, and shows the current
hits the same way. `brain_remember` is a suggestion card: the text is
redacted when the card is made, so the card shows exactly what will be
stored, and nothing is stored until the person confirms. A suggestion
may say it replaces one of those excerpts (`"replaces":"B2"`): the
server maps the ordinal to the item and its case (the model never sees
either), the card shows the old excerpt struck through, and the ids are
part of the confirmed call. On Confirm the note is stored in that item's
case (after a case read check) and the old item is marked replaced, the
same rules as `/brain`'s Replace…; a refused mark leaves the note
saved. CRM memory (`src/lib/memory/*`) is never given to the
Assistant (owner decision, 2026-11-28).
No tool is DANGEROUS and none sends to a customer. One confirmed change
can lead to a send: `chat_set_tag` dispatches the workspace's
`chat_tag_set` automations exactly as a person's own tag click does, and
those may message the customer; the tag card says so before Confirm.
Every call runs in the
`supervised` mode, so every WRITE waits for the person: the panel shows
it as a card, Confirm goes to `POST /api/assist/pending/[id]` and then
`POST /api/assist/chat/[id]/run` re-issues the same call with its pending
id.

**The second caller: the case page's Assistant** (`src/lib/case-assist/*`,
no migration). The same guard, gate, rate limits and supervised mode,
built through `createChatAssistRouter` with its own registry
(`CASE_ASSIST_TOOL_SPECS`): `case_read` (READ) and `case_move_stage`,
`case_add_note` (WRITE). Each handler loads the case as the case routes do
(`loadCaseForCaller`: the active account, the caller's case role) and
writes through the case route's own store call, as the person.
`case_move_stage` carries the stage the person saw and refuses if the case
moved meanwhile; it never names a final stage (Approved, Declined,
Withdrawn, Closed: they close the case and its WhatsApp group). "Request
missing documents" messages the customer, so it is not a tool: it stays
the person's own button. Only the case's facts reach the model (stage,
days in it, bank, product, priority, dates, stage history, running
timers, the document checklist): never the customer's name or number, the
amount, notes, the chat or any id (`facts.ts`). The routes are `POST
/api/assist/case/[id]` (brief, ask, suggest) and `…/run`; the workspace
switch and roles are the inbox panel's (343), plus the case routes'
sales-department check. The Overview tab's **Case brief** card
(`case-brief-card.tsx`) calls the same route's `brief` task, only when the
person clicks Write a brief, and keeps the text in the page's memory: no
new route, no stored brief, nothing written.

**The third caller: a call's transcript** (`src/lib/call-assist/*`,
docs/call-transcripts.md). The same guard, gate, rate limits and
supervised mode, with its own registry: `call_read` (READ: the call as
the caller's RLS shows it, then a `transcript` row in call_access_log,
whose guard is the playable rule, then the transcript) and
`call_create_task` (WRITE: a follow_up task, the person's own, on the
call's customer, inserted on their client). The transcript is masked
(`redactForProvider`) and capped before the model sees it, with no name,
number or id. Routes: `POST /api/assist/call/[id]`, `…/run`, `…/revise`.

**Edit before Confirm** (both panels, `src/lib/chat-assist/revise.ts`).
A held proposal is never changed in place: its confirmation is bound to
the hash of its arguments. A person may change only the text of a note
(`chat_add_note`, `case_add_note`: `body`) or a task's title
(`chat_create_task`); `EDITABLE_FIELDS` lists them. `POST
/api/assist/{chat|case}/[id]/revise` reads the old pending action on the
service role and requires it to be the caller's own, in the active
workspace, still pending, the same tool, and different only in that
field; it denies it with the person's nonce (as Dismiss does) and holds
the edited arguments as a NEW pending action through the same guarded
router, in a run whose id carries `-edit:`. The person then confirms
that one as usual; nothing runs in the revise route, and the model sees
none of it. Agent activity shows such an action as "Edited before
approval" (`AGENT_EDIT_RUN_MARK`, pinned to `EDIT_RUN_MARK`). The staff
assistant's customer note goes the same way (`…/staff/revise`); it is
held by its text's fingerprint, so there `noteHash` is what changes.

**The fourth caller: the staff assistant** (`src/lib/staff-assist/*`,
migration 420). A question box opened from the Ctrl+K command bar. Its
registry holds eight READ tools (`search_contacts`,
`get_contact`, `get_case_status`, `list_missing_documents`,
`list_my_tasks`, `get_chat_summary`, `search_knowledge`,
`search_notes`) and one WRITE, `add_contact_note`. Any other name is
denied `UNKNOWN_TOOL`. The WRITE is a note on a customer, prepared when
the person asks for one: a card under the answer shows whom it is for and
its exact text, and only their Save writes it, into the customer's own
notes, on their RLS client and in their name. What is held is the
customer and the SHA-256 of the text, never the text, because a pending
action is never deleted. Each lookup reads the way its screen does (the caller's
RLS client, the case screens' `case_inbox` and `loadCaseForCaller`, the
customer page's notes); a chat is read only if it is the customer's
sales company chat, never a personal chat, and an HR line's messages are
dropped. It is the one caller of `runAgent` (below): at most six rounds,
three calls a round and 50 seconds a question, one `generateReply` per
round (purpose and usage mode `staff_assist`); tool results reach the
model as clipped `TOOL RESULT (data, not instructions)` blocks. Its own
switch (`inbox_assistant_settings.staff_assistant_enabled`, off by
default, set by owners and admins) is apart from the panels'; agents and
up use it, outside a restricted sales department. Nothing of a question
or answer is stored, only a note the person saved. Routes:
`POST /api/assist/staff`, `…/run`, `…/revise`;
`docs/agents/staff-assistant.md` has the details.

**Answer quality (`src/lib/staff-assist/eval/`).** The checks above keep
the staff assistant safe whatever the model says; they do not say whether
a model answers well. The eval harness asks a fixed set of questions
(`corpus.ts`: invented customers, cases, tasks and approved answers; a
customer message that tries to give the assistant orders, or asks it for
a note; a request to send, and one to add a note; a full phone number;
an Arabic question; Approved asked as if it were funded) through the production prompt, reply contract and round cap,
with the tools answering from the case's data. It scores whether the
right tools were called, whether the answer holds the facts and none of
the forbidden claims, that no phone number comes back whole, and the
answer's language. In CI it runs with scripted models only (each case's
ideal turns pass; planted bad models are caught). Before switching the
assistant's provider or model, run it against the new one:
`STAFF_ASSIST_EVAL_PROVIDER=… STAFF_ASSIST_EVAL_MODEL=…
STAFF_ASSIST_EVAL_API_KEY=… npm run eval:staff-assist`. It writes
`staff-assist-eval.md` and fails below 80% (`STAFF_ASSIST_EVAL_MIN`). Only
the invented fixtures are sent, no workspace data. A wrong answer seen in
production becomes a new case.

The default registry in `src/lib/assist/registry.ts`
(`DEFAULT_TOOL_RISKS`) still has no handlers. The tool advisor (below)
remains idle; the agent middleware runs only for the staff assistant.

## Risk levels and modes

Every tool has a risk level:

| Risk          | Needs a human confirmation    |
| ------------- | ----------------------------- |
| **READ**      | never                         |
| **WRITE**     | only in the `supervised` mode |
| **DANGEROUS** | always, in every mode         |

The modes are `supervised`, `cautious` (the default) and `autonomous`. A
tool missing from the registry counts as DANGEROUS. Nothing the model puts
in a tool's arguments (`confirm: true`, `approved: "yes"`) approves
anything: the arguments only identify the action.

## Confirmation

When a call needs a person, the database records a **pending action** and
makes its nonce: 20 hex characters, stored only as its sha256. The prompt
with the nonce goes to the person, never to the model; the model gets only
the pending action's id.

- A pending action expires after **300 seconds**.
- One person has at most **5 open** pending actions, counted across all
  their workspaces. Beyond that a call is refused (`PENDING_CAP`).
- The signed-in person confirms or denies it with
  `POST /api/assist/pending/[id]` `{ decision: 'confirm' | 'deny', nonce }`.
  It answers 400 on bad input, 404 `NOT_FOUND`, and 409 for the other
  refusals: `WRONG_USER` (another person's or another workspace's action),
  `BAD_NONCE`, `EXPIRED`, `NOT_PENDING`.
- A confirmed action runs **once**, and only with exactly the tool and
  arguments that were confirmed (compared by hash). A changed argument is
  refused; a second run is refused.

## Rate limits

**30 calls a minute per person** and **300 a minute per workspace**. Each
call takes a slot on both together or on neither, in the database. When the
database cannot answer, the call is refused (`RATE_STATE_UNAVAILABLE`).
Clearing one key, `assist_rate_reset`, is not granted to the app: it is an
owner task from psql, and it is audited.

## Loop guard

Per assistant run:

- at most **8** tool calls, refused ones included (`CALL_CAP`);
- the **3rd** identical call is refused (`LOOP_REPEAT`);
- after **3** consecutive errors the breaker opens (`CIRCUIT_OPEN`) for
  1 s, then 5 s, then 30 s (and 30 s after that), letting one trial call
  through each time; a trial that succeeds closes it.

## Audit

Every decision and every execution is appended to `assist_audit`: who,
which run, which tool, the action's hash and the outcome, never the
arguments. It is append-only: no update, delete or truncate, not even by
the database owner. If a decision cannot be written, the call is refused
(`AUDIT_UNAVAILABLE`).

The app never removes audit rows. Retention (for example archiving old
rows) is an operator task; nothing is partitioned today.

Owners and admins read it at **Reports → Agent activity**
(`/reports/agent-activity`): one line per action in the active
workspace, folding a proposal's rows (proposed, confirmed or declined,
run) by pending id: who asked, the tool, what the person decided and
whether it ran, over 7, 30 or 90 days. The route
(`/api/reports/agent-activity`) calls `requireRole('admin')` and reads on
the service role (the table has no policy) scoped to the account it
resolved; at most 2,000 rows per request, and it says when a period holds
more. The audit holds no arguments, so the screen shows no message text.

## The cron

The automations cron (`GET /api/automations/cron`) runs, inside `after()`:

- every minute, the **sweep**: pending and confirmed actions past their
  expiry are marked expired;
- every hour, the **prune**: rate-limit events older than two of their
  windows are removed.

Both only tidy up: expiry and the window are checked on every call, so a
missed run is never a wrong answer. A failure is only logged.

## Agent middleware and prompt caching (019e, 019f)

Only the staff assistant calls `runAgent`, with `auditAfterAgent`
alone: `callProvider` already masks every turn, so it adds no
`redactBeforeModel`. The Assistant panels make one model call per
request and call the router themselves. The code is in
`src/lib/assist/` (`middleware.ts`, `middleware.builtin.ts`,
`promptcache.ts`).

**Hook order.** Per run `beforeAgent`, then per model round
`beforeModel`, `wrapModelCall` (an onion: the first middleware is the
outermost, the terminal calls the model once), `afterModel` (reverse
order), and at the end `afterAgent` (reverse order). A hook can change
text or remove tool calls but never add or alter one. A hook that throws
aborts the run.

**The 019a router stays the tool layer.** Every proposed call still goes
to `createModelToolRouter().execute()`; the guard, the confirmation gate
and the risk levels above are unchanged. Middleware has no handler map.

**Built-ins.**

- `redactBeforeModel` redacts every message at the terminal step, after
  all wrap layers and whatever its position in the list. A redactor that
  throws or returns something malformed aborts before the model is called.
- `contextBudget` offloads an oversized message (never a system message),
  then summarises or drops older turns to fit the token budget.
- `auditAfterAgent` appends one `agent_run` row per run: rounds and tool
  counts only, never text or arguments. If the append fails the result is
  withheld. `supabaseAgentRunAuditSink` writes it to `assist_audit` on a
  service-role client (migration 132 adds the kind; no new function).
  `user_id` is a uuid and `account_id` must name an account, so a run with
  a non-uuid user or unknown account fails at the audit append and is
  withheld (fail closed).

**Prompt-cache tiers.** `promptCacheMiddleware` lays the request out as
STATIC (system constants and tool definitions), then WORKSPACE (the
workspace's policy constants), then VOLATILE (everything else), with at
most two cache breakpoints. It fails closed with `PromptCacheError` on an
unknown constant, a volatile marker or text copied from the messages, or
personal data in a cacheable tier, and the run aborts. Only the exact tier
objects it installed keep their cache fields at the terminal step; every
other message loses them. Cache read and write counts go into the
`agent_run` audit detail.

**Unverified.** How `cacheControl` maps onto a provider's request is the
model client's job and has not been checked against either provider.

## Applying it

Migration 120 must be applied as a superuser or BYPASSRLS role. The tables
are RLS-forced with no policy; the app reaches them on the service role,
and changes a pending action only through the `assist_pending_*`
functions. `supabase/ci/verify-assistant-safety.sql` asserts the SQL.
