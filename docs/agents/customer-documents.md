> Moved verbatim from `CLAUDE.md` (2026-11-22). Read this file before changing this area.

### Customer documents (`lib/customer-docs/*`, migration 178)

Every document or photo a customer sends is filed under their own
reference (`TC-000123`, one `customer_doc_folders` row per contact) and
copied to the NAS by a worker. Archive only: nothing is sent or changed.
`docs/customer-documents.md` is the contract.

- **Recording** (`recordCustomerDocument`, via `customer_documents_record`)
  sits in `inbound-pipeline.ts` after the `messages` idempotency boundary
  and before the `fanOut: false` cut. It never throws. The kind comes
  from the normalised type (`customerDocumentKind`): a sticker is stored
  as `image` and must stay out; audio, voice and video are not filed.
  A customer's document in a submission group goes through
  `groupCustomerDocumentHook` (`group-documents.ts`), called from
  `recordSubmissionGroupInbound` once the message is recorded; it mirrors
  the media into `chat-media` first (ignoring 039's opt-out, since the
  worker has no other way to fetch it) and never throws.
- **The copier never runs in the app.** `scripts/customer-docs-worker.mjs`
  (logic in `nas-worker.ts`) is its own systemd service: the NAS is a
  `hard` CIFS mount and an outage would block the app. It claims nothing
  until the mount is live and the root holds `.wacrm-customer-docs`.
  Plain Node loads it: its imports, all the way down, are `node:`
  built-ins and src files with erasable TypeScript only, resolved by the
  script's hook (`worker-start.test.ts` starts it; its file list and the
  "What it reads and writes" section change together).
- **The copier's downloads**: the service key opens every account's
  files, so a `chat-media` link is read only when the object is in the
  ROW's account (`makeAccountOf`), by `fetchStorageObject`, never from
  the link's host. Every other link goes through `safeFetch`, hop by hop.
- **Writes are RPCs**: `_record`, `_claim`, `_existing`, `_settle`
  (service role) and `_retry` (owner/admin). RLS on both tables reuses the
  contacts policy; a deleted contact's rows are admin-only.
  `verify-customer-documents.sql`.
- **Document type in the NAS name** (`doc-text.ts`, `doc-detect.ts`): no AI, rules only. Detection never blocks or fails a save (no type = the old name). The tool children get the fixed three-variable env (`PATH`, `LANG`, `OMP_THREAD_LIMIT`), never the worker's, which holds the service key. The text is never logged or stored. Labels equal `BUILTIN_DOC_LABELS` in `src/lib/desk/doc-types.ts` for shared keys (a test asserts it). Both files are in `worker-start.test.ts`'s allowed list.
- **Reading the text** (migration 386) is its own module: `docs/agents/doc-reading.md`. Its enqueue is an AFTER INSERT trigger on `customer_documents` that never raises, so recording is unchanged; a `case_build` file is never queued.
