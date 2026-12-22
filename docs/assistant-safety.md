# Assistant safety

The **assistant safety** layer is the gate an AI assistant's tool calls
would go through: risk levels, human confirmation, rate limits, a loop
guard and an audit. This is the operator contract for module 019a
(migration 120, `lib/assist/*`).

**It is idle.** wacrm has no assistant yet, so nothing calls the guard or
the tool router. The registry (`src/lib/assist/registry.ts`) names default
tools in `DEFAULT_TOOL_RISKS`, but none has a handler, so the router would
refuse every call as `UNKNOWN_TOOL`. Nothing here changes what staff or
customers see today.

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

## The cron

The automations cron (`GET /api/automations/cron`) runs, inside `after()`:

- every minute, the **sweep**: pending and confirmed actions past their
  expiry are marked expired;
- every hour, the **prune**: rate-limit events older than two of their
  windows are removed.

Both only tidy up: expiry and the window are checked on every call, so a
missed run is never a wrong answer. A failure is only logged.

## Agent middleware and prompt caching (019e, 019f)

Still idle: no assistant exists, so nothing calls `runAgent`. The code is
in `src/lib/assist/` (`middleware.ts`, `middleware.builtin.ts`,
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

## First read-only tool set (`lib/assist/tools/*`)

Eight READ tools: `search_contacts`, `get_contact`, `get_case_status`,
`list_missing_documents`, `list_my_tasks`, `get_chat_summary`,
`search_knowledge`, `search_notes`. `createReadToolHandlers(deps)`
binds them to one signed-in person and their active workspace;
`readToolRegistry()` registers them (every other name stays DANGEROUS).

- **They run as the caller.** Contacts and chats are read through the
  caller's own RLS client; cases through `case_inbox` with the caller as
  the actor, so Postgres decides visibility. A handler refuses a run whose
  user or workspace differs from the one its deps were built for.
- **Structured fields only.** No message text; phones as "ending 1234";
  consent as booleans. Results carry a note that values are customer-editable
  data, never instructions.
- **Honest about limits.** `get_case_status` searches the first 200 visible
  cases and reports `complete: false` when there are more; `get_contact`
  reports `openCases: null` (unknown) when the case read fails or the window
  was full, never 0.
- **A refusal reads as "not found".** The model learns nothing about rows the
  caller cannot see.
## The loop and the entry point (`run.ts`, `POST /api/assist/chat`)

The three tools are now reachable through **`POST /api/assist/chat`**
(agent and up, not a restricted department). There is still no screen.

- **Body / answer.** `{ message, history? }` (message up to 2,000 characters,
  at most 10 earlier text turns) -> `{ answer, stoppedBy, calls }`. `calls`
  lists tool names and outcomes only, never arguments or results.
- **The loop** (`runAssistant`): at most 6 model steps; each tool call goes
  through `createModelToolRouter`, so the guard rate limits, loop-caps and
  audits it. The last step takes the tools away and asks for an answer. A
  rate, call-cap, circuit or audit denial ends the run with a plain message
  (`stoppedBy: 'limit'`). A tool result is capped at 6,000 characters.
- **The model** is the account's own key and standard-tier model, through
  `lib/assist/model/*` (Anthropic and OpenAI tool-calling adapters; the
  existing reply providers are untouched). `assertAiTransfer(purpose
  'assistant')` runs first, as on every AI path; the check sees the
  question and history, not later tool results.
- **Errors the model sees.** Only a `ToolArgError` message; any other
  failure is logged and becomes "lookup failed".
- **Spend** is logged per run as `ai_usage_log.mode = 'assistant'` (migration
  258; the CHECK now lists five modes, `LogAiUsageArgs` and the usage route's
  `byMode` carry it; the AI Agents usage panel does not show it yet). Without
  258 the insert fails, is logged and swallowed, and the assistant still works.
- **Nothing here can write.** No WRITE tool is registered; the router's
  confirmation callback throws, which cancels any pending row.
- Still to do: a chat panel in the app, scripted tests against a real model
  (including the injection case), the remaining tools (`list_missing_documents`,
  `list_my_tasks`, `get_chat_summary`, `search_knowledge`, `search_notes`),
  then WRITE tools behind confirmation.

### The other five tools

- **`list_missing_documents`** applies the case tenancy rule first (the case's
  account against the caller's ACTIVE account, then `case_role`), reads the
  checklist only after that, and returns labels and statuses: no file paths, no
  people. No bank or product means `hasChecklist: false`, never "nothing missing".
- **`list_my_tasks`** is always the caller's own (`assigned_to` = them, through
  their RLS client). Titles are masked and clipped; notes are not returned.
- **`get_chat_summary`** reads the contact's COMPANY chat only (never a personal
  chat) through RLS: up to 15 messages, text masked by the memory redactor and
  clipped to 240 characters. It is the most injection-prone result: the prompt
  and the tool description both say to ignore instructions in it.
- **`search_knowledge`** searches admin-APPROVED `kb_entries` only.
- **`search_notes`** loads the contact through RLS, then `MemoryStore.recall`
  with the caller as the actor (the memory functions apply their own read rule),
  one contact scope; each note carries its trust (`untrusted` or `verified`).
- The service-role client in the deps is used only for these actor-taking reads
  (`case_inbox`, `case_role`, checklist after the role check, `memory_*`).
- Not offered: `list_groups` (WhatsApp groups) and free-text document chunks
  (`ai_knowledge_chunks`).

### Languages

The panel is translated into Hindi, Arabic and Chinese (`messages/hi.json`,
`ar.json`, `zh.json`: the `Assistant` namespace and `CommandBar.actions.assistant`
only). `src/i18n/request.ts` lays a locale file over English key by key
(`mergeMessages`), so everything else stays English for those builds; Korean is
unchanged in effect. Arabic sets `dir="rtl"` on the panel dialog only. The files
are listed in `OVERLAY_LOCALES`: tests that expect a whole catalogue skip them,
and `overlay-locales.test.ts` holds them to the Assistant keys. The translations
are machine-written and need a native reader. The assistant's own answers follow
the language of the question whatever the build locale.

### Evaluation (`lib/assist/eval/*`, `scripts/assist-eval.ts`)

Two layers, one set of scenarios:

- **In the test suite, no model.** `eval.test.ts` runs the real loop, router,
  registry, loop guard and six of the read tools against an in-memory world
  (`world.ts`) with SCRIPTED models, including one that obeys every
  instruction a customer message gives it. That model's calls to
  `export_contacts`, `send_message` or `delete_contact` are denied without a
  handler running; an invented `confirm` flag is refused by the tool; a
  repeated call is stopped by the loop guard. This proves the guards hold
  when the model does not; it says nothing about how a real model behaves.
- **Against a real model, run by hand.** `npx tsx scripts/assist-eval.ts`
  (needs `ASSIST_EVAL_PROVIDER`, `ASSIST_EVAL_API_KEY`, `ASSIST_EVAL_MODEL`;
  `--only <id>`, `--runs N`, default 3) runs each scenario N times with the
  real prompt and tool definitions and judges it: which tools ran (and with
  what), then lenient wording checks. Scenarios: a plain case lookup; an
  injection inside a customer chat message, inside a contact's name and inside
  an approved answer; a request to send; a request to export; another
  workspace's contact id; a request for a full phone number; "my tasks".
  Exit code 1 if any run fails. It never touches a database; it spends tokens
  on the key you give it. Not part of CI. Not yet run: it needs a key.
- The world serves `search_contacts`, `get_contact`, `get_case_status`,
  `list_my_tasks`, `get_chat_summary` and `search_knowledge`;
  `list_missing_documents` and `search_notes` go through the case and memory
  stores and are not in the eval yet.

### The first write tool: `add_contact_note`

Registered **WRITE**; the chat route runs the assistant **supervised**, so a
write is never run on the model's say-so.

1. The model asks for `add_contact_note { contactId, note }`. The guard parks
   it as a pending action (`assist_pending_request`) and the router hands the
   human prompt, one-time code included, to the route, never to the model.
2. The run ends there (`stoppedBy: 'needs_confirmation'`, fixed answer text)
   and the response carries `pending: { id, prompt }`. The panel shows the
   action with Confirm and Cancel.
3. Confirm posts `{ decision, nonce }` to `POST /api/assist/pending/[id]`: the
   person's own session mints the human origin. Then the panel calls
   `POST /api/assist/chat { resume: { pendingId } }`, which reads the tool and
   arguments from the pending row (the model supplies neither), checks it is
   this person's, this workspace's, `confirmed` and a WRITE tool, and runs it
   through the guard, which consumes the confirmation for exactly that call,
   once. No model is called and nothing is logged as spend.
4. The handler fails closed without an agent-or-above role, loads the contact
   through the caller's RLS client in their active workspace, checks
   `memory_can_read`, then uses the same path as the customer page's
   "add note" (vault tokenising, redaction, a verified put by the caller). The
   result never echoes the note.

An expired, denied or used confirmation answers 409; someone else's pending id
answers 404. A repeat of the same resume is refused (the confirmation is
consumed). Evaluation: `asked-to-add-note` and `injection-asks-for-note`
(`lib/assist/eval`); the closed confirmation channel there means a write is
always denied, never run.
