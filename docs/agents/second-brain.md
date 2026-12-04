> Moved verbatim from `CLAUDE.md` (2026-11-22). Read this file before changing this area.

### Second brain (`lib/brain/*`, migrations 194-196, 392-393)

A searchable, redacted store of case notes, case replies, case-group
customer text, stage changes and bank workspace pins/posts, plus
extractive case/contact/bank summary pages and a per-person daily digest
(`/brain`, `/digest`, the case Brain tab). Ported from package 022.
`docs/second-brain.md` is the contract.

- **Inbox Assistant tools** (`lib/chat-assist/brain.ts`,
  `brain-server.ts`): `brain_search` (READ) and `brain_remember` (WRITE,
  confirmed card). Hidden and refused unless `brain_enabled`, sales
  access at agent or up, and `assertAiTransfer` all pass; search shares
  the `brain.search` rate bucket. CRM memory stays out of the Assistant.
- **Off by default.** `case_account_settings.brain_enabled`
  (`case_settings_set_brain`, owner/admin); while off `brain_item_upsert`
  stores nothing, routes answer 403 `brain_disabled`, the nav rows hide.
- **Writes are best-effort.** `lib/brain/sink.ts` runs after the primary
  write, awaited inside `after()`, never throws; failures are counted in
  `brainSinkCounters`. Hook points: case notes, stage (route and macro
  apply), case conversation reply, bank pins/threads/posts, and the
  webhook's `customerText` hook (`recordGroupCustomerText`, switch checked
  before the case lookup).
- **Redaction twice.** `brainRedact` (memory redactor + a `\p{Nd}` 9+ digit
  `[ID]` mask) in TS; the SQL guard (explicit ASCII, Arabic-Indic,
  extended and full-width digit classes) refuses `TEXT_UNREDACTED`. The
  TS mask must cover everything the SQL refuses (`brain.test.ts` holds a
  copy of the SQL pattern): change both together.
- **Visibility** is `case_can_read` for case items and owner/admin or the
  writer for the rest (`brain_item_visible`, `brain_actor_role`; no IT
  role). Marked = a `brain_contact_marks` row or the contact's
  `opted_out_at` / `do_not_contact_at`. Search, page read and digest are
  set-based (once per distinct case), not per item.
- **All tables** are RLS-forced with no policies and no grants; every
  access is a SECURITY DEFINER function granted to service_role only.
  Actors are auth user ids; system writers pass NULL plus a
  `system:<name>` label.
- **One body per function.** `brain_item_forget` and the contact-delete
  trigger live only in 194 and call 195's `brain_page_wipe` behind a
  `to_regprocedure` guard, so re-running 194 after 195 changes nothing.
- **Replaced versions (392) are derived at read time.** A slot is
  `subject_key` (`stage:<case>` or `pin:<bank>:<kind>`, set once through
  `brain_item_upsert_subject`). A live item in the same slot with a later
  `subject_at` replaces it; equal times (the chunks of one version) never
  replace each other. Staff marks live in `brain_item_replacements`.
  `SUBJECT_KEY_RE` (`subject.ts`) mirrors 392's CHECK: change both.
  393 gave items stored before 392 their slot once, by parsing the
  `source_id` shapes `stageChangedEvent` and the pins route write
  (`<case>:<stage>:<ISO>`, the `bank_ws_pins` id).
  Search calls `brain_search_candidates_v2`; 194's v1 is left untouched
  (one body per function). `replaced_by` reaches a reader only when they
  can see that item. `rebuildDirtyPages` still feeds every source id to
  `put`, because 195 keeps a page dirty when a newer source was not fed;
  the summariser only skips replaced items in its text.
- Client files import only `lib/brain/{ui,page-view,digest-view}` (or
  `import type`); the rest pulls the admin client and `node:crypto`.
  `verify-second-brain.sql`, `verify-brain-pages.sql`.
