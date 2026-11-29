# Track C leftovers: notes for the CLAUDE.md / CHANGELOG.md owner

Paragraphs to paste. No migration was added by this work.

## CLAUDE.md paragraph (under Cases, `lib/cases/*`)

- **Ready check and sign-off (`lib/cases/ready-check.ts`, no migration).**
  The Documents tab's "Ready check" button reads
  `GET /api/cases/[id]/ready`: 181's `case_file_ready`, `case_file_spec_rows`
  and the files, plus the newest sign-off. The verdict never second-guesses
  SQL: `not_ready` while `case_file_ready` is false; when it is true, a
  passed required file whose `expires_on` is past, or inside the spec's
  `min_valid_days`, makes it `attention`. The sign-off is an ordinary case
  note, `Ready for submission - signed off by <name>`, written by
  `POST /api/cases/[id]/ready` through `caseNotesStore().add` (so it feeds
  the brain sink like any note). Who: `canSignOffCase` = super_admin, admin,
  team_lead and the named coordinator (the case roles of 122); an agent is
  refused 403 `NOT_ALLOWED`, a not-file-ready case 409 `FILE_NOT_READY`, a
  closed one 409 `CASE_CLOSED`. The name comes from the caller's own
  profile, never the request. A sign-off is recognised by its prefix plus a
  person author (system notes never count), so the wording is the contract:
  change `SIGN_OFF_PREFIX` and old sign-offs stop being found. "Files changed
  since" counts files with `registered_at` after the note; a file that
  changed status without a new upload is not seen (no timestamp for it), but
  the panel also says when the case is no longer file ready. Nothing is sent,
  no stage moves, and the packet build stays separate.
- **Desk strip.** `DeskStrip` on the desk head shows the oldest unsorted
  upload in the viewer's bank queues from the worklist call the head already
  makes (`queue.oldestSeconds`); `lib/desk/strip.ts` words nothing, it returns
  a unit and a number. The planned live list of the last desk events is not
  built: `intake_item_events` is FORCE RLS with no grants and has no listing
  function, so it needs a new SQL function (owner/leader scope via
  `intake_scope_ok`).
- **Document board columns.** The case file rows now carry `registeredBy`
  (existing `case_document_files.registered_by`, now in `FILE_COLUMNS`) and
  the document's `source`.

## CHANGELOG.md entry (user-visible, no migration)

- Case Documents tab: a "Ready check" button lists, in plain words, what is
  missing before a case can go to the bank (missing, still checking, failed,
  expired or too-short-validity documents), and the case's coordinator, team
  lead or an admin can record a "Ready for submission" sign-off as a case
  note. Nothing is sent and the case does not move.
- Case Documents tab and company application view show each file's source,
  who uploaded it, its expiry date and a warning for expired or too-short
  documents.
- Case desk: "Oldest unsorted" strip at the top of the desk.
- Case desk tray: removed the duplicate "Open document" link; settings search
  now finds CSAT, desk codes, routing and the digest under Case desk.

## Spec 8.5 / 8.6 column audit

Case Documents tab (`case-files-section.tsx`, spec 8.5 document board):

| Column      | Before                                          | Now                                                                                                                                                                                              |
| ----------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| DOCUMENT    | yes (label, required/optional)                  | yes                                                                                                                                                                                              |
| STATUS      | yes (Missing / Checking / Passed / Failed chip) | yes                                                                                                                                                                                              |
| SOURCE      | no                                              | yes: customer on WhatsApp, case group, staff upload, other (`customer_documents.source`). "Shared vs case" is not on this page: the files list does not say whether a document is on other cases |
| UPLOADED BY | no                                              | yes: member name, "Filed automatically" for the system intake, or "someone no longer in the workspace"                                                                                           |
| EXPIRY      | only the input when uploading                   | yes: "Expires <date>"                                                                                                                                                                            |
| FLAGS       | failed-check lines only                         | plus expired / "only N days left, the bank needs M" (spec `min_valid_days`) with an icon and words                                                                                               |

Companies tab application view (`company-banks.tsx`, spec 8.6):

| Column      | State                                                                                                                                        |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| DOCUMENT    | yes (checklist rows, file rows)                                                                                                              |
| STATUS      | yes (checklist cell word, file badge)                                                                                                        |
| SOURCE      | yes, as "Shared" vs "This case only" (`shared` flag). The WhatsApp / staff source is not in `desk_company_overview`                          |
| UPLOADED BY | **missing**: `desk_company_overview` returns no uploader and the checklist cell carries only status and expiry. Needs a SQL change to add it |
| EXPIRY      | yes: now shown on file rows and in checklist cells (cells already had it)                                                                    |
| FLAGS       | expired on file rows; checklist cells say "check dates" when a passed document is expired or inside the strictest validity asked             |

## Not done / limits

- Live list of recent desk events (needs a new SQL function).
- Uploaded-by and source on the Companies application view (needs the
  overview SQL to return them).
- Ready check "changed since sign-off" sees new uploads only.
- ko strings for the new namespaces were written without a native review.
