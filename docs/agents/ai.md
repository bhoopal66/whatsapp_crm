> Moved verbatim from `CLAUDE.md` (2026-11-22). Read this file before changing this area.

### AI (`lib/ai/*`)

Bring-your-own-key: the account stores an OpenAI, Anthropic,
DeepSeek or OpenRouter key (encrypted) plus an optional separate embeddings key, OpenAI
or OpenRouter (`ai_configs.embeddings_provider`, 395; DeepSeek has none).
A key is only ever sent to the provider that issued it: TTS and the
conversion sidecar use an OpenAI key only, never an OpenRouter one.
**Ollama (418) takes no key** (`providerTakesKey`): its URL and optional
token are the server's `OLLAMA_BASE_URL` / `OLLAMA_API_KEY`, never an
account setting (an admin-typed URL would be an SSRF), the adapter ignores
`args.apiKey`, and a save for Ollama writes `encrypt('')` over any stored
key. Anything that gates on a non-empty `apiKey` must use
`providerTakesKey` instead (`learn-run.ts`, `vision.ts`). `providers/` holds the HTTP
clients behind one shape (DeepSeek, OpenRouter and Ollama over
`openai-compatible.ts`; DeepSeek in non-thinking mode, OpenRouter with
`data_collection: 'deny'`). A cost the provider reports
(`AiUsage.costMicros`: OpenRouter's `usage.cost`, Ollama's 0, opted into per
endpoint) wins over the price table in `usageMicros`. The daily spend
cap holds an estimate before each call: an OpenRouter id is priced by its
name after the vendor (`deepseek/deepseek-v4-pro`), a model the table does
not know is held at the table's dearest price (not the $0.001 floor), and
its 4,096 reasoning tokens are counted. Ollama is outside the cap because
it is assumed to be the workspace's own server: a paid proxy behind
`OLLAMA_API_KEY` would not be capped. `generate.ts` drafts,
`auto-reply.ts` is the bot (per-conversation reply cap, `handoff.ts`
hands the thread to a human and stamps `ai_handoff_summary`),
`usage.ts` logs token spend.

**The provider list lives twice: change both.** `AI_PROVIDERS`
(`types.ts`) ↔ the provider CHECKs on `ai_configs`, `ai_usage_log`
and `message_translations` (029, 033, 154; widened by 390), and
`AI_DESTINATIONS` (`lib/privacy/ai-transfer.ts`) ↔
`ai_transfer_log_destination_check` (224, 390). A new provider is a
new migration restating each CHECK; `provider-parity.test.ts` reads
the migrations and fails when the newest CHECK and the TS list differ.

**Deterministic gates run before any token is spent** (migration 052,
`escalation.ts`): an escalation-keyword match on the latest customer
message (Unicode word boundaries, trailing `*` for prefix match), a
`retrieval_min_score` cosine floor the best knowledge chunk must clear
(only meaningful with an embeddings key), and `strict_grounding`, which
makes the knowledge base the model's _only_ source. A gate hand-off
sends `handoff_message` to the customer (and so does a model hand-off
without a closing line) and stamps
`conversations.ai_handoff_reason` (`keyword` / `no_knowledge` / `model`
/ `error` / `cap`) — the reply cap hands off rather than going silent
(054). Every gate is off by default.

The knowledge base is hybrid retrieval: `chunk.ts` splits documents,
`embeddings.ts` embeds with OpenAI `text-embedding-3-small`, directly or
through OpenRouter's `openai/text-embedding-3-small` (1536 dims,
matching the `vector(1536)` column in migration 030 — changing the model
means a migration), and `knowledge.ts` retrieves semantically when an
embeddings key exists, topped up with Postgres full-text. With no
embeddings key it degrades to lexical-only rather than failing. A search that
errors (the count, or the semantic half with a key set) comes back `failed`:
with a floor or strict grounding the bot hands off (`error`), except on a
short turn. Gap questions are masked before they are stored or embedded.

**AI agent v2 (migration 077, `docs/ai-agent.md`).**

- _Tiers._ `ai_configs.model` is the standard tier; `model_small` / `model_large` are the others. `router.ts` picks one per message: a TypeSafe route judgment (`lib/typesafe/checks/route.ts`, `qs-route-v1`), run in parallel with triage, else a heuristic. The route judgment is not a safety check: it is not in `ts_account_settings`, never written to `ts_decision_log`, and has its own breaker key.
- _Escalation._ At most one extra generation per dispatch, plus one guardrail rewrite on the large model.
- _Held drafts._ A guardrail **hold** is queued in `conversations.ai_pending_draft` for Send / Edit / Discard (`/api/ai/pending-draft`, claim-then-send). It is written by the hand-off's own conditional update, so a chat a person took meanwhile gets neither. A **block** is never queued.
- _Pauses._ `ai_paused_reason` records why the bot is paused. The `agent_reply` pause is set by a `messages` trigger, never by app code, and only that pause auto-resumes.
- _Cut-off answers._ The adapters set `truncated` (the output cap, the context window, a refusal, a content filter) and every caller of an adapter runs `assertComplete`, which throws `AiError` `truncated`: half an answer, or a lost `[[HANDOFF]]`, never goes out. OpenAI reasoning models (by id) get `OPENAI_REASONING_TOKENS` on top of the cap.
- _One provider call._ Only `provider-call.ts` imports the adapters (scanned by its test): it masks every turn and calls `assertAiTransfer`. Text that is sent on (Translate into Arabic) carries `⟦n⟧` placeholders, restored only if each comes back exactly once (`translate_unsafe` otherwise).
- _Outcomes._ Every dispatch records one outcome (`outcomes.ts`) on the conversation and in `ai_reply_events`. That record is how "why didn't the AI reply" gets answered, so an exit path without one is a bug.
- _Sales chats only._ The bot stands down (`skipped_number`) for a personal chat, an `inbox_department` other than sales, a chat with an `hr_conversations` row (closed too) and a message on an HR line; a check that cannot be read records `error` and sends nothing. `hr_lines` has no service-role grant: the line is asked of `hr_is_line` (279), before it of `hr_auto_open_recruiter`, which answers `off` while auto-open is off.
- _Time budget._ The dispatch runs on a deadline inside the 60 s `after()`. A step that cannot fit is skipped in favour of a hand-off, never left to be killed.
- _Partner banks (078)._ `ts_account_settings.partner_banks` (`{codes, custom}`) is the account's own list for the guardrail; NULL means the built-in `PARTNER_BANK_CODES` (`lib/typesafe/banks.ts`). Parsed tolerantly by `parsePartnerBanks`.
- _Important pin (078)._ `conversations.ai_attention_at` is stamped at hand-off; the inbox pins those chats with a red "Important" label (`lib/inbox/attention.ts`). A person's reply clears it via 077's messages trigger (`ai_pause_on_agent_reply()`), whatever the AI config now says; Take over / Resume / acting on a held draft clear it too.
- _Every number (079, 467)._ `ai_configs.reply_on_all_numbers` (default true since 467: the product owner's rule of 2026-12-22, whichever number the customer writes to) answers on the number the customer wrote to instead of only the `ai_reply` route; a chat pinned with `send_channel_id` is left alone.
- _Late messages (467)._ A message that reaches us over an hour after it was written (`isLateMessage`, `lib/whatsapp/late-message.ts`; the pipeline passes `messageAt`) gets no answer: `skipped_late`. A number that was blocked or not linked hands over its backlog in one go, and answering all of it at once is what gets it blocked again. The banner asks a person to answer. Flows, journeys and automations' message steps keep out of it as well (`withLate`, `flows-automations.md`); assignment, tags, priority and pins do not.

**Reply proof checklist (migration 439, `reply-proof.ts`).** A pure,
model-free check of a written auto-reply, after the guardrail passed it:
language matches the customer's script (at least 30% Arabic letters for
an Arabic customer; a turn too short to tell is judged by the customer's
earlier messages; Urdu, Persian and Arabizi not judged, nor a thread in
which the customer named a language, "reply in Arabic please"),
`reply_proof_max_words`, `reply_proof_max_questions` (NULL = no rule),
and every currency amount or percentage, compared by value and kind,
present in the knowledge excerpts, the AI instructions or the customer's
own messages (earlier bot or staff replies are no source); in those a bare
number of 100 or more vouches for money, never for a percentage, unless it
looks like a phone number or an id (`PHONE_OR_ID`). A failure gets one rewrite on
the large model (`proofFeedback`), which is screened by the guardrail and
checked again; a second failure is a `guardrail` hand-off with outcome
`held_for_review` and the draft queued, its sentence from `proofDetail`.
A hand-off closing line and an opt-out's last line are checked for money only and dropped when they state an unknown amount; approved text is not checked.
`ai_configs.reply_proof*` CHECKs ↔ `PROOF_LIMITS` (`validate.ts`) ↔
`proofLimit` (`config.ts`).

**Approved answers (migration 081, `lib/kb/*`, `docs/ai-agent.md`).**
`ai_configs.answer_mode = 'approved'` is a bot that **never writes
text**: it sends one admin-approved `kb_entries` row verbatim or hands
off. Pipeline: the usual gates and triage (no router) →
`kb_shortlist()` (SQL, ≤ 8 rows; `KB_SELECT_MAX_CANDIDATES` in
`lib/typesafe/checks/kb-select.ts` — change one, change both) → a
TypeSafe `kb_select` judgment → `lib/kb/select-policy.ts` (a pricing,
legal or angry signal ≥ 0.5 → reason `kb`; best score below
`approved_min_score` → `no_knowledge`). No TypeSafe means every message
is handed off, never sent unjudged; the guardrail does not run on
approved text. Invariants held in SQL: `internal_staff` rows are
hard-coded out of `kb_shortlist`; an `approved` row cannot be blank or
carry a `[TO CONFIRM …]` placeholder (CHECK); a trigger bumps `version`
on any change an approval depends on, and `PATCH /api/ai/kb/[id]`
updates only the version it displayed. Import is `kb_import()` from the
review spreadsheet (`lib/kb/import.ts`), as the calling admin, by
`(account_id, ref)`; a file with no Status column cannot publish an
edit. `sensitive_data_reply` (`lib/kb/sensitive.ts` — Emirates ID,
Luhn-checked card, checksummed IBAN) applies in **both** modes and
short-circuits model and TypeSafe.

**Translate (migration 154, `lib/translate/*`, `lib/ai/translate.ts`).**
`POST /api/ai/translate/message` (viewer and up) turns a message into
English and `POST /api/ai/translate` (agent and up) turns a composer
draft into Arabic. Both use the draft route's key and switch
(`loadAiConfig`, default `requireActive`), but a saved translation is
served before the switch is read. English uses `model_small`,
else `model`; Arabic, which the customer reads, uses `model`. Drafts are
never stored. The message route checks visibility through the caller's
RLS client, then reads and writes `message_translations` on the service
role. That table is service-role only (RLS, no policy, no grants). A
trigger derives its account and conversation from the message. It is
re-translated when `source_hash` (sha256 of the text) differs.
`verify-message-translations.sql`. `ai_usage_log.mode` (154),
`LogAiUsageArgs.mode` and the usage route's `byMode` change together:
the route indexes `byMode[r.mode]`, so an unlisted mode crashes the
panel. The list, as 420 last restated it: `auto_reply`, `draft`,
`translate`, `hr_agent`, `kb_learn`, `chat_assist`, `meeting_notes`,
`call_transcribe` (call transcripts sent to OpenAI, priced per audio
minute into `cost_usd` by `TRANSCRIBE_PRICES` in `lib/pbx/transcribe.ts`),
`brain_test`, `call_review` (automatic call reviews), `staff_assist`
(the staff assistant in the command bar, its own switch
`inbox_assistant_settings.staff_assistant_enabled`); 429 appends
`case_withdrawal` (the withdrawal interview's questions, with no
conversation id). The bubble text never gets `dir="auto"`, because the time overlay
reserves room at the end of the last line; the composer textarea does
get it. Anything under a bubble goes after the reactions chip, which
overlaps the bubble (`-mt-1.5`).

**Learn from team answers (migration 290, `lib/kb/learn*.ts`,
`docs/ai-agent.md`).** Off by default (`kb_learn_settings`, set only via
`kb_learn_set_enabled`, admin+ of the active account). The automations
cron runs `runKbLearning` hourly; `kb_learn_claim_run` marks a due
account `running` and due again in 50 minutes (3 attempts per 24 h), so
only `kb_learn_finish_run` without an error starts the 7-day wait; its
codes are `KB_LEARN_RUN_ERRORS` ↔ 290's CHECK. The ledger's last 7 days
(`kb_learn_asked_this_week`) count toward the ten topics, so an asked
topic that cannot be noted stops the run. A team answer is the first non-holding person reply (bubbles
joined, `pickTeamAnswer`); a topic needs `MIN_ANSWERS_PER_TOPIC` (2). Drafts are written only by
`kb_learn_record_draft` (service role), always status `draft`, source
`learned`, ref `LRN-…`; it refuses while the switch is off and when the
topic has a live draft (`kb_learned_drafts`: same gaps ≥ half, or same
`topic_key`, an HMAC of the label with `ENCRYPTION_KEY`, so only the app
makes it; a deleted or `remove` draft frees the topic). A deleted gap
leaves the ledger and takes a thin unapproved draft with it (trigger
`kb_learn_gaps_deleted`). A discarded
one (`kb_learn_record_discard`) holds it for 28 days, as does a declined, malformed or cut-off answer;
`kb_learn_open_topics` leaves all of these out by gaps (the run checks
the key), puts topics looked at longest ago first (`kb_learn_looks`,
`noteLook`) and orders each topic's gaps newest first. `loadConfig` requires the AI master switch on. The label is a
customer's message: never sent or stored. Chats pass `notSalesChat`
(`lib/ai/not-sales-chat.ts`, shared with auto-reply; `readOnly` here) for
the chat and every message's number; every read throws. Evidence is
masked with `maskIdentifiers` (`brainRedact`, case numbers, 5+ digit runs)
and `buildNameMatcher` over the account's whole list (`knownNames`, once
per run; `kb_learn_case_names` for tables the service role may not read) before `generateReply`
(purpose `kb_learn`, so `assertAiTransfer` runs), fail closed; the
model's question and both answers are screened with the same
(`screenText`). Usage mode
`kb_learn`: 290 adds it to the CHECK list it finds in the catalog, only
while it is missing. Every file that restates the list (154, 202, 343,
359, 369, 384, 413, 420) does so only while its own mode is missing, so
a re-run never narrows or reorders it (`usage-mode-migrations.test.ts`). A failed call that was
billed is logged too (`AiError.usage`).
The bot's reply path and `kb_shortlist` are unchanged.

**The learner's skill library (migration 318, `lib/kb/skills.ts`,
`evolveSkills` in `learn-run.ts`).** Short general rules distilled from
how admins reviewed earlier drafts. `kb_learn_add_skills` (service role)
is the only writer: at most 3 per cycle, 24 active, never a title the
library already has for that kind, so never one an admin retired. One model call at
most, with the switch on and at most once a week
(`distillState.lastDistilledAt`, `EVOLVE_INTERVAL_MS`); purpose and usage
mode `kb_learn`. Examples (the entry's question, the draft, the approved
text) are masked with the run's known names; proposed and stored rules
are screened with them (`isSafeSkill` ↔ 318's CHECK
`kb_learn_skills_no_identifiers`), stored ones again at every use
(`safeSkills`). Rules go into the draft prompt only (the distil prompt
lists their titles), never into a reply or `kb_shortlist`; the topic's
label picks them in the app and is never sent. A draft erased with its
chats is not a review. 318 restates `kb_learn_record_draft` and
`kb_learn_gaps_deleted`: **re-run 318 after 290**. `lib/kb/learn-eval`
(test-only) is the gate for every change here: 0 leaks and 100% on every
score; don't loosen `EVAL_THRESHOLDS` or drop a case, and a new failure
becomes a case in `corpus.ts`.

- The bot's sales-chat check is the pipeline's `salesChat` decision
  (`salesChatOnce`), shared with Flows, journeys and automations; a caller
  without one (an older caller, a test) has the dispatch read its own.
- **A superseded question is never nobody's** (`lib/ai/stranded.ts`): when
  the newest message of a burst is consumed elsewhere (`skipConsumed`, or
  `consumedBy` from the pipeline), the chat is flagged. Both sides write
  their outcome row before they look, so neither order misses the other.
  A `consumedBy` message looks first and writes its row only when a
  question stood down for it or may still (`pending`): an ordinary Flow,
  journey or rating answer records nothing. One the Flow's own AI fallback
  took (`ai_outcome` on the flow result) is not looked at again.
- **An opt-out word is the CRM's rule, not the prompt's**
  (`lib/ai/opt-out-word.ts`): a customer turn that is only STOP or
  unsubscribe (one line of a burst is enough) ends in a hand-over at
  every exit past "the bot answers this chat". `optOutWord` is read once
  from `customerTurn`, and `handOff` itself keeps the two promises for
  every gate: no farewell but the model's own closing line
  (`optOutClosing`, set only at the model exit), and the contact stamped
  AFTER that line went out (stamped earlier, `contactBlock` drops it).
  That includes `handOffBlocked`: a do-not-contact contact who writes
  the word is stamped opted-out too, on purpose.
  The two exits that are not hand-overs for other turns are for this
  one, in silence and with no model: the sensitive-data warning and the
  account rate limit. A new exit that sends or skips needs the same
  look. Nothing is retrieved for such a turn, on the first generation
  or the retry. `simulateBotReply` makes the same decision without the
  stamp; change both. `OPT_OUT_WORDS` is the one list:
  `deal-rooms/webhook.ts` reads it. Known and left: when Jev routes such
  a turn to a small model of its own and that model does write the
  marker, the account's model is still asked once more (rule b of
  `generateOnRoute`); the hand-over holds either way.

#### Owner drafts (432)

`lib/ai/owner-drafts.ts`, run every minute by the automations cron
(`scheduleOwnerDrafts`). In an owned chat whose customer has waited
`ai_configs.owner_draft_minutes` it writes a draft through
`simulateBotReply` (purpose `owner_draft`).

- **Never sends.** It only stores `ai_pending_draft` with source
  `owner_wait`; the auto-reply still never answers an owned chat.
- **One `ai_reply_events` row per candidate, on every path** (written
  directly, not via `recordOutcome`, which would overwrite the chat's
  `ai_last_outcome`). `ai_owner_draft_candidates` skips a chat with an
  `owner_draft%` row since its waiting began: drop the row on a path and
  the job pays for the same waiting period every minute. The detail is a
  reason code, a store answer or an error: never customer text.
- **`ai_owner_draft_store` is the only atomic check** that the chat is
  still unanswered and still the same person's; only `'stored'` rings.
- Usage mode `owner_draft` (↔ `LogAiUsageArgs` ↔ `byMode`); bell type
  `ai_owner_draft`. The guardrail hold sets source `'hold'`
  (NULL reads as `'hold'`).
- Members may update `ai_pending_draft_source`, like the other draft
  columns. When a send certainly fails, the draft route puts back the
  label of the draft it claimed, so a restored owner draft is still
  cleared by the next reply.
- A staff or bot message counts as the answer when it is written, even if
  its send later fails: the reply trigger and `ai_owner_draft_store` look
  at the sender type only.
- Each run stops starting new chats after 4 minutes (`RUN_BUDGET_MS`) and
  leaves the rest, with no event row, for the next minute.
- Owner-draft events are kept out of the AI activity screen's bot counts
  (`isOwnerDraftOutcome`, in `summarizeAiActivity` and the route's
  query). Their number is on the AI usage screen ("Drafts for chat
  owners").
