> Module rules for conversion chance. Read this file before changing this area.

### Conversion chance (`lib/conversion/*`, `scripts/conversion-server`, migration 387)

A person asks for a chat's conversion chance; DeepMost's sales-conversion
model (`deepmost` 0.5.2, MIT, OpenAI backend) scores the chat in a
sidecar, and the Taamul layer adjusts the estimate.
`docs/conversion-chance.md` is the operator contract.

- **On demand only.** `POST /api/conversations/[id]/conversion` (agent+,
  `canCheckConversionChance`) is the only way a check runs. No cron, no
  trigger, no automation step. Off until `conversion_settings.enabled`
  (no row = off), written only by `conversion_settings_set` (owner/admin,
  version-checked: STALE). While off with no history the card renders
  nothing.
- **The model is not touched.** The PPO network takes a fixed input
  (embedding + its own metric vector) and is used as published. Every
  Taamul decision is outside it: what it is shown (`taamul.ts`:
  last `CONVERSION_MAX_TURNS` turns, media as placeholders, a document's
  file name never sent, Arabic translated, every turn through
  `redactForProvider`) and how its answer is moved (`blend`).
- **The adjustments table** lives in `constants.ts` (`ADJUSTMENTS`, bands,
  `QUIET_DAYS`, `UNANSWERED_DAYS`). Order: points, then the highest floor,
  then the lowest cap; a cap wins. `taamul.test.ts` pins the values and
  reads the table in `docs/conversion-chance.md`: change the three
  together. Every applied rule is stored as a factor (`code`, `kind`,
  `value`, `applied`); `FACTOR_CODES` are the card's i18n keys.
- **Reads.** The conversation and its messages go through the CALLER's
  RLS client (404 when hidden). The signals then follow ONE fixed rule,
  whoever asks, on the service role scoped to the chat's workspace
  (`loadSignals`): the contact's opt-out / do-not-contact, the documents
  with `source = 'chat'` of THIS conversation (seen by whoever sees the
  chat), and the contact's cases. So a check can know more than its
  asker about cases: a score whose floor or cap came from a case stores
  it in `case_ids`, and 387's SELECT policy requires
  `case_rls_can_read` (122's cases predicate) for each one, hiding the
  whole row (the percent encodes the cap). The POST re-reads the stored
  row through the caller and answers `{ score: null, hidden: true }`
  when it is hidden from them. The service role is also used for
  `ai_configs` (the key), `message_translations` (154's cache), the
  spend ledger, the HR-chat check and the insert.
- **What is sent.** Only text kinds keep words (`TEXT_KINDS`: text,
  image/video caption, template, interactive); every other kind is its
  placeholder in any language. Arabic without English (cap, failure,
  the 25 s `TRANSLATE_BUDGET_MS`) becomes `[message in Arabic]`, never
  raw. The transcript is capped at `CONVERSION_MAX_TOTAL_CHARS` (24,000,
  oldest dropped, last kept) for the embedding model's 8,191 tokens.
- **Never a personal chat.** The route refuses (409 `personal_chat`), and
  387's `conversion_scores_guard` trigger refuses any writer, the service
  role included (HINT `PERSONAL_CHAT`). HR or another department's chat:
  409 `not_sales_chat`; the card is hidden for HR by `showsSalesInsights`.
  The HR-line check runs per distinct message channel of the messages
  loaded (like the knowledge learner), before translation, spend or the
  sidecar; GET reports the same answer.
- **Privacy.** `assertAiTransfer` (purpose `conversion_score`) runs before
  the sidecar call, after translation (which asks under `translate`). A
  refused transfer during translation stops the check. The daily AI spend
  cap reserves `CHECK_SPEND_MICROS` (26 unpriced calls) and refunds it
  only when the sidecar answered before spending (`mayHaveSpent: false`).
- **Settings writes** are compare-and-set on the first save too: two
  saves that both read no row cannot both win (the second is STALE).
  The sidecar's own OpenAI calls are not in `ai_usage_log` (no tokens are
  reported; adding a mode needs 154's CHECK, `LogAiUsageArgs` and `byMode`
  changed together); fresh translations are logged as `translate`.
- **Scores** (`conversation_conversion_scores`) hold numbers and codes
  only: model probability, Taamul percent, band, per-turn probabilities
  (turn, speaker, probability), factors, model version. No text, no key.
  SELECT is an EXISTS on `conversations` under the caller's policies
  (061's pattern); INSERT is service role only; no UPDATE or DELETE grant;
  composite FK on `(conversation_id, account_id)` with ON DELETE CASCADE.
  Export and erase go through `privacy_extensions` (222/311 anonymise
  conversations rather than delete them). Both tables are in
  `data-map.ts`. `verify-conversion-scores.sql`.
- **The sidecar** (`scripts/conversion-server`): FastAPI, bearer token
  compared in constant time and refused when unset, 200 turns / 4,000
  characters / 200 KB caps, a per-request deadline, `CONVERSION_WORKERS`
  slots (one more is `busy`, never queued). The workspace key comes with
  each request and lives only in that request's bounded OpenAI client; no
  cache keyed by the key. `engine.py` assembles deepmost's own
  `SalesPredictor`/`Agent` on a PPO model loaded once, and scores at most
  12 prefixes with the package's own `predict` (non-incremental, so equal
  to its progression loop at those turns). A swallowed embedding failure
  fails the request. A newer deepmost needs `_provider`/`_assemble`
  re-checked against its `__init__`s.
- **Client** (`client.ts`): env read per call, 60 s timeout,
  `redirect: 'error'`, 64 KB answer cap, strict parse, never throws;
  plain `http:` only to `isPrivateHost` (loopback, RFC 1918, link-local,
  fc00::/7, single-label names), else https.
- **Weights.** `fetch_model.py` refuses a build without a 40-hex
  `MODEL_REVISION` and a 64-hex `MODEL_SHA256` and checks the file:
  `PPO.load` unpickles it in the process holding the keys. The prefix
  pool is joined before a request's slot is released (`on_abort` closes
  the client first).
