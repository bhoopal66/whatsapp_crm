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
- **Reads.** The conversation, messages, contact (opt-out, do-not-contact),
  `customer_documents` and `cases` are read through the CALLER's RLS
  client: a check never knows more than its asker. The service role is
  used only for `ai_configs` (the key), `message_translations` (154's
  cache, service role only), the spend ledger, the HR-chat check
  (`notSalesChat`, `readOnly`) and the score insert, after the caller's
  client showed them the conversation.
- **Never a personal chat.** The route refuses (409 `personal_chat`), and
  387's `conversion_scores_guard` trigger refuses any writer, the service
  role included (HINT `PERSONAL_CHAT`). HR or another department's chat:
  409 `not_sales_chat`; the card is hidden for HR by `showsSalesInsights`.
- **Privacy.** `assertAiTransfer` (purpose `conversion_score`) runs before
  the sidecar call, after translation (which asks under `translate`). A
  refused transfer during translation stops the check. The daily AI spend
  cap reserves `CHECK_SPEND_MICROS` (26 unpriced calls) and refunds it
  only when the sidecar answered before spending (`mayHaveSpent: false`).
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
  `redirect: 'error'`, 64 KB answer cap, strict parse, never throws.
