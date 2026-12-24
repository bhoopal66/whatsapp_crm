> Moved verbatim from `CLAUDE.md` (2026-11-22). Read this file before changing this area.

### Assistant safety (`lib/assist/*`, migration 120)

The gate for a future AI assistant's tool calls. `docs/assistant-safety.md`
is the contract.

- **Five callers: the inbox Assistant panel (343, `lib/chat-assist/*`), the staff assistant (420, `lib/staff-assist/*`: eight READ tools and one WRITE, a customer note the person saves, held by its text's fingerprint; `staff-assistant.md`), the case page's (`lib/case-assist/*`: `case_read`, `case_move_stage` never to a final stage and only from the stage seen, `case_add_note`, `case_task_create` (431: an internal task with its own title, never on a closed case or one with a live withdrawal request); facts only, no names, amounts, notes or chat), and a call transcript's (`lib/call-assist/*`: `call_read` logs a `transcript` access first; `call_create_task` the person's own follow_up; transcript masked, no identity), and the agent work queue (428, `lib/agent-work/*`: `runApprovedProposal` runs a proposal its decider approved through the case Assistant's router and handlers, held, confirmed and consumed as the panel's own click; and, from 436, the deal room summary tool `deal_room_summarise` through its own registry in `lib/deal-room-summary/*`: run only by its approver, who must manage the room in the ACTIVE workspace, group messages masked with this redactor before one `generateReply` (failing closed: no AI call, no post), posted only into the room's Team notes through the one poster the guest guard allows; `agent-work.md`).** Never in a personal chat (`personal_owner_id`): the three chat routes answer 409 `personal_chat` and the button is not shown. Edit before Confirm (`revise.ts`): only a note's body (the staff assistant's: its fingerprint) or a task's title, never in place; the old pending action is denied and the edited one held anew under an `-edit:` run, then confirmed as usual. Below, the inbox panel's details.
  Its own registry (`CHAT_ASSIST_TOOL_SPECS`: `chat_read` and
  `brain_search` READ; tag, task, assign, note and `brain_remember`
  WRITE; nothing DANGEROUS, nothing that sends), a
  guard and router per request, every call `supervised` (so every WRITE
  waits for the person). Handlers run on the caller's RLS client through
  the app's usual writers. Cards carry the nonce to the person only
  (`notifyHuman` keeps it, parsed from the prompt's last line); Confirm is
  `/api/assist/pending/[id]` then `/api/assist/chat/[id]/run` with the
  same args (hash checked). Off by default (`inbox_assistant_settings`, set
  only by `inbox_assistant_set_enabled`, admin+). `DEFAULT_TOOL_RISKS` still
  has no handlers. `router.test.ts` pins no-WRITE-without-confirmation.
- **Risk.** READ / WRITE / DANGEROUS; modes supervised / cautious
  (default) / autonomous. An unregistered tool is DANGEROUS; DANGEROUS
  always needs a person, WRITE only in supervised. Model arguments only
  feed the action hash, never approve.
- **The router exposes only `execute()`.** The human prompt (with the
  nonce) goes to `notifyHuman`, never to the model; the person confirms
  through `POST /api/assist/pending/[id]`, whose HumanOrigin is minted
  from the session. Agent work's `runApprovedProposal` (428) also mints
  one (`humanOriginFromChannel`, channel `dashboard`) from the approver's
  session, in the request of the decide or run route the approver made,
  and only for a proposal they decided.
- **The database owns the nonce, TTL (300 s) and cap** (5 open per
  person, across workspaces) in `assist_pending_request`; status moves
  only through the `assist_pending_*` SECURITY DEFINER functions.
- **Consume and its decision audit row are one SQL call**
  (`assist_pending_consume`): wacrm has no client transactions. A failed
  audit insert rolls the consume back (`AUDIT_UNAVAILABLE`).
- **Fail closed.** Rate state unavailable, audit unavailable and
  confirmation state unavailable all deny. `assist_rate_reset` is not
  granted to the service role.
- `assist_audit` is append-only, owner included. Crons: pending sweep
  every minute, rate prune hourly (automations cron).
  `verify-assistant-safety.sql`.
- **Middleware (019e, 019f; migration 132).** Only the staff assistant
  runs it (`runAgent` with `auditAfterAgent` alone; `callProvider` masks
  every turn); the three panels call the router themselves, one model
  call per request. `middleware.ts`
  runs hooks in a fixed order and the 019a router stays the only tool
  layer; redaction is terminal, applied to every message just before the
  model. `promptcache.ts` lays out STATIC, WORKSPACE, VOLATILE tiers and
  fails closed (`PromptCacheError`). The provider mapping of
  `cacheControl` is UNVERIFIED. `agent_run` audit rows hold counts only.
- **Tool advisor (019d, `advisor.ts`).** Idle: nothing calls
  `adviseTools`. It ranks registered tools for a piece of text through
  the `tool_advice` selection caller: suggestions only, never
  `execute()`. Text is vault-tokenised (when given) then
  `redactClipped`; each tool goes as an ordinal noul (`t1 … tN`)
  carrying its description, never its name. Model mismatch or any
  failure is `unavailable`; no key or a disallowed account is `off`.
