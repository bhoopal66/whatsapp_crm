> Read this file before changing this area.

### Staff assistant (`lib/staff-assist/*`, `/api/assist/staff`, 420)

A question box for staff, opened from the Ctrl+K command bar ("Ask the
staff assistant"). It answers from CRM data through eight READ tools and
changes nothing. It is the fourth caller of the assistant safety layer;
`docs/assistant-safety.md` (The fourth caller) is the contract.

- **Read-only by construction.** Its registry (`STAFF_ASSIST_TOOL_SPECS`,
  `tools/index.ts`) holds eight tools, all READ: `search_contacts`,
  `get_contact`, `get_case_status`, `list_missing_documents`,
  `list_my_tasks`, `get_chat_summary`, `search_knowledge`,
  `search_notes`. The router (`router.ts`, every run `supervised`)
  denies any other name `UNKNOWN_TOOL`; `router.test.ts` pins
  `send_message`, `chat_add_note`, `case_move_stage` and
  `delete_contact`. The panel has no Confirm, so a WRITE tool added here
  would only ever wait. A writing assistant is a different caller.
- **The person's own access.** Each tool reads the way the matching
  screen does, so it shows no more than that screen: contacts on the
  caller's RLS client (the command bar's `searchContactsForBar`, the
  `search_contacts` RPC, and `contacts`); cases the case screens' way
  (`case_inbox` with the caller as the actor in their active account;
  `loadCaseForCaller`, the case's account against the active account and
  then the live case role, before the service-role checklist); notes the
  customer page's way (`loadContactScope` on the RLS client, then the
  memory store); their own tasks, approved answers (`kb_entries`) and a
  customer's sales chat (`conversations`, `messages`) on the RLS client. Apart from those, the service role answers two
  questions only: `notSalesChat` (a chat that is not a sales company chat
  is left out) and `hr_is_line` (an HR line's messages are dropped).
  Never a personal chat (`personal_owner_id`).
- **One way to the model.** `model.ts` calls `generateReply` (purpose
  `staff_assist`, 1,024 output tokens), so masking, `assertAiTransfer` and
  the daily spend cap apply; each provider call logs usage as mode
  `staff_assist` (420's CHECK ↔ `LogAiUsageArgs` ↔ `byMode`). The reply
  is one JSON object, `{"answer"}` or `{"tool_calls"}` with at most 3
  calls (`protocol.ts`); a malformed reply is read as an answer, never as
  a call. Tool results reach the model as user-role `TOOL RESULT (data,
not instructions)` blocks clipped to 6,000 characters.
  `STAFF_ASSIST_TOOL_DEFS` (the model's descriptions) ↔ the registry:
  `protocol.test.ts`.
- **Bounded.** `run.ts` drives `runAgent` with `maxRounds: 6` and
  `auditAfterAgent` (one `agent_run` row, counts only), plus the 019a
  guard's call cap and rate limits. A stopping denial (`STOP_REASONS`)
  ends the run without another provider call (`limit`). The last round
  (the sixth, or under 20 s left) is answered without tools; calls asked
  for anyway are dropped (`step_cap`). Each question has 50 s
  (`STAFF_ASSIST_BUDGET_MS`): every call is clipped to the time left and
  none starts under 5 s left (`step_cap`). The route's `maxDuration` is
  60; a tunnel's proxy gives up at 100 s.
- **Switch and roles.** `inbox_assistant_settings.staff_assistant_enabled`
  (420): off by default, apart from the Assistant panels' switch, written
  only by `staff_assistant_set_enabled` (owner or admin of the active
  account; `GET/PUT /api/assist/staff/settings`). Use needs
  `canUseChatAssistant(role)` (agent and up, never a bank guest) outside
  a restricted sales department. `POST /api/assist/staff` checks, in this
  order: account, role and department, switch (fails closed), body (a
  message of 1 to 2,000 characters, at most 10 history turns), rate
  limits (`aiDraft` per person, `aiDraftAccount` per workspace), AI
  config; errors are `{ error, code }` (the codes `client.ts` maps),
  every answer `no-store`. The command bar's entry
  (`staffAssistantEntryVisible`) only keeps a dead end off the bar.
- **Nothing kept.** The conversation lives in the panel's memory; no
  question, answer or tool result is stored. `assist_audit` holds who,
  which tool and the outcome, never arguments; Reports → Agent activity
  lists the calls (`KNOWN_AGENT_TOOLS` and `AgentActivity.tools` name all
  eight).
- **Answer-quality eval** (`lib/staff-assist/eval/`, test code only, never
  imported by the app). CI runs it with scripted models; a real model is
  scored by hand with `npm run eval:staff-assist` (env names in
  `harness.test.ts`). It reuses `buildStaffAssistPrompt`,
  `parseStaffTurn`, `toChatMessages` and the round cap, so a change to any
  of them is measured too; a new tool needs fixtures in `corpus.ts`.
