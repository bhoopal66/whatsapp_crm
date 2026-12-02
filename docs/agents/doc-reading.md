> Module rules for customer document reading. Read this file before changing this area.

### Document reading (`lib/doc-reading/*`, migration 386)

Reads the text of a customer document (178's `customer_documents`):
the PDF text layer or Tesseract, judged by Jev, then optionally AI vision
and a self-hosted enhanced copy. `docs/doc-reading.md` is the operator
contract.

- **Off until switched on.** `doc_reading_settings` (no row = all off)
  gates the enqueue; `ai_vision` and `enhance` are separate switches, both
  off, and `enhance` also needs `IMAGE_SR_URL` + `IMAGE_SR_TOKEN` (read at
  call time). Only `doc_reading_settings_set` writes the row (owner/admin,
  version-checked: STALE).
- **Enqueue never fails a filing.** The AFTER INSERT trigger on
  `customer_documents` (`doc_reading_enqueue`) swallows its own errors
  (WARNING only). `case_build` files and types other than PDF/picture are
  not queued. Owners/admins queue an older document with
  `doc_reading_retry`.
- **Writes are RPCs.** `doc_reading_claim` (service role, 5-minute lease,
  `claimed_at` is the token), `doc_reading_settle` (STALE_CLAIM otherwise),
  `doc_reading_confirm` (agent and up who can see the document; from
  read / needs_check / partly; keeps `read_text`, a correction goes to
  `corrected_text`), `doc_reading_retry` (owner/admin). No client role
  writes either table. `verify-doc-reading.sql`.
- **Visibility is the document's.** `customer_doc_readings_select` is an
  EXISTS on `customer_documents` under the caller's own policies.
  `doc_reading_doc_visible` restates 191's `customer_documents_select` and
  330's `customer_documents_case_only` for the definer confirm: change
  those policies, change it (the verify file compares it with RLS).
- **Jev decides; no Jev, no escalation.** `doc_read` is a selection caller
  (`checks/doc-read.ts`, `qs-doc-read-v1`): kind as ordinals `t1…tn` plus
  `none`, readability `readable | partly | unreadable`, accepted at
  `JEV_MIN_P` 0.6. Masked, clipped text (`redactClipped` plus
  `maskDateOfBirth`) and field NAMES only: `maskDocText` first turns MRZ
  lines into [MRZ] and every value any kind's rules found
  (`allFieldValues`), labelled names, dates and 4+ digit tokens into
  placeholders (`doc-read.test.ts` pins a passport and an Emirates ID). Unavailable, failed or
  mismatched = the reading settles `unjudged` and nothing more runs.
  Changing the wording means a new QS version.
- **Enhanced text is never trusted until a person confirms it.**
  `finalStatus` checks `kept.enhanced` first (even with a failed Jev
  pass): `needs_check`, or `unreadable` when Jev is sure or there is no
  text. `doc_reading_settle` enforces it too: enhanced text that is not
  `unreadable` is `needs_check`.
- **Leases end.** A claimed item the tick never started is handed back
  with settle's `release` (attempt returned); a lease that runs out with 5
  attempts spent is failed (`lease_expired`) by the claim, not reclaimed.
- **The enqueue and `fileKind` read types alike**: `application/octet-stream`
  by its extension (`DOC_FILE_EXTENSIONS`, pinned against 386 by a test)
  or as a picture when the kind is `image`.
- **The original is never changed.** The copy goes to
  `chat-media/account-<id>/doc-enhanced/<document id>.png` (service role,
  upsert); RESTRICTIVE storage policies refuse every signed-in read and
  write there, and `chat-media-scope.ts` lists `doc-enhanced` as a
  customer folder, so `/api/media` opens it only with the pass the
  readings route mints after RLS showed the reading. Settle keeps an
  earlier `enhanced_path` when a run stores none; the erase returns the
  fixed path `account-<id>/doc-enhanced/<document id>.png` for every erased
  document with a reading, whatever the column holds. The enhanced copy is
  read with larger input limits (up to 200 MP / 64 MB) and scaled down to
  the OCR size; a failure is recorded as `enhanced_ocr_*`.
- **Tesseract runs in the app server, one worker per picture.**
  `ensureLangData` puts `eng`/`ara` data in the cache BEFORE a worker
  starts: tesseract.js never settles a worker whose data fetch failed, and
  without `errorHandler` it rethrows outside any promise (process exit).
  sharp checks pixels (40 MP) before decoding. `serverExternalPackages`
  and `outputFileTracingIncludes` in `next.config.ts` keep it working in
  the standalone build.
- **AI vision is its own small client** (`vision.ts`): the chat adapters
  send text only. It calls `assertAiTransfer` (purpose `doc_read_vision`)
  with the real payload size (base64 picture plus prompt) and
  reserves/settles the daily AI spend cap, like `provider-call.ts`. It
  does not write `ai_usage_log` (its `mode` CHECK has no value for it).
- **Scanned PDFs** are `skipped` with reason `unreadable_scan`: there is no
  page renderer in the app.
- **Never logs document text.** Errors are codes (`[a-z0-9_]`, the SQL
  CHECK refuses anything else); the tick logs error names only.
- **PDPL.** Both tables are in `data-map.ts`; the readings register
  `privacy_doc_readings_export` / `_erase` in `privacy_extensions`. The
  erase follows 311's rule for documents (a document filed to a case keeps
  its reading) and returns the enhanced copies as `objects`.
