# Track C: Jev judgments for tray documents (notes)

Extends the 247 judgment layer (`docs/plans/track-c-jev-notes.md`) from
sorting-queue uploads to TRAY documents (230's `desk_tray`: customer
WhatsApp documents the router could not place). Built on
`claude/track-c-cases`. CHANGELOG.md, CLAUDE.md and `docs/case-desk.md`
were not edited; what they should say is below.

## Same hard limits as 247

- R1: suggestion only. `src/lib/judge` and `src/app/api/desk/judge` (the
  tray route included) call only 247/250 read, log, decision and
  precision functions; `judge.test.ts` checks it statically (new RPCs
  allow-listed; `@/lib/case-files/bytes` allowed as a read-only import,
  with its own static "writes nothing" check). The tray file and dismiss
  routes call the decision hook AFTER the filing / dismissal returned.
- Nothing pre-selected: the Tray tab shows badges next to the tray's own
  candidate list; no radio is checked (`tray-tab.test.tsx`). The model
  picks only ordinals / keys the code offered (same questions).
- Jev down never blocks: any failure or non-live answer renders nothing.
- Off by default and shadow: the same `desk_jev_settings` switch as the
  queue (one switch per workspace for both).
- No document text in `jev_judgments` (the same CHECKs; `desk_jev_tray_record`
  refuses free text, verified).
- Masking before text leaves: caption, file name and first-page text go
  through `maskClip` (run-tray.test.ts checks no PII reaches the port).
- Transfer gate R8: same port; refusal = no outbound request for a tray
  subject (run-tray.test.ts with the real `createJevPort` + simulator).
- One request per document; a second only for J4/J8/J9 when request 1
  answered (or the only request when request 1 has nothing to ask).

## What exists

- Migration **250** `supabase/migrations/250_desk_jev_tray.sql`:
  - `jev_judgments.tray_id` (nullable, no FK), `intake_item_id` nullable,
    CHECK `jev_judgments_one_subject` (exactly one), index
    `jev_judgments_tray_idx`. 247 had no unique/idempotency key on the
    table, so none was changed.
  - `desk_jev_tray_forget` AFTER DELETE trigger on `desk_tray`: a tray row
    leaving by any path (222's erase, contact / document cascade) takes
    its judgments.
  - `desk_jev_tray_input(actor, account, tray)`: OPEN items only, access
    = 230's `desk_tray_can_sort` (as 248's preview); else TRAY_NOT_FOUND.
    Returns the document (kind, mime, caption, file name, storage pair,
    media url), `candidate_banks` (bank codes of all the tray's
    candidates), banks, checklists, and the tray's candidates the actor
    may file to (`intake_scope_ok`) and read (`case_can_read`): case
    number, bank, product, company legal name, missing doc keys. No
    contact name or phone (verified).
  - `desk_jev_tray_versions` (J9), `desk_jev_tray_record`,
    `desk_jev_tray_decide` (filed: j4 case, j2 the case's bank, j3 the
    case file's doc key else the intake copy's filed_doc_key; dismissed:
    j4 = 'none'; open: 0; once).
  - PDPL: NEW registration `desk_jev_tray` (export key `tray_judgments`,
    erase count key `jev_judgments_tray`). Its name sorts before
    `desk_tray`, so 222 runs it while the tray rows still exist.
  - Weekly precision: 247's `desk_jev_precision_rows` reads every
    `jev_judgments` row without joining the intake, so tray rows are
    counted and demoted by the existing function/route/cron as they are
    (verified). No sibling function was needed. Tray rows carry their own
    question version, so the precision report shows them as separate
    rows (`qs-desk-tray-v1`).
- `supabase/ci/verify-desk-jev-tray.sql` (one DO, `djt-` fixtures, rolled
  back), wired before "Verify desk launch blockers" (still last).
- TS:
  - `questions.ts`: every question takes an optional subject; the item
    wording is byte-identical (247's pin unchanged). Tray wording speaks
    of "a file a customer sent ... on WhatsApp" and "the caption";
    version `qs-desk-tray-v1`, pinned by `trayWordingFingerprintSource`.
  - `run.ts`: `judgeItem` (unchanged behaviour; run.test.ts untouched)
    and `judgeTray` over one shared core. Tray: no J1, no J6, J2 only
    when no candidate names a bank, J3 on the single candidate bank's
    checklist (else the union), J5 when the candidates name one legal
    name, J7 with a text layer, J10 on the caption, J4 over the tray's
    own candidates, J8/J9 as for items. Rows carry `bank_code` = the
    candidates' bank when there is exactly one, else NULL.
  - `store.ts` (`trayInput`, `trayVersions`, `recordTray`,
    `decideFromTray`, refusal `TRAY_NOT_FOUND`), `http.ts` (404),
    `text.ts` (`readDocumentText`: case-files copy or this install's
    chat-media object via `case-files/bytes.ts`, PDF text layer only),
    `decision.ts` (`recordTrayJudgeDecision`, never throws).
  - Route `POST /api/desk/judge/tray/[id]`.
  - Hooks in `src/app/api/desk/tray/[id]/file/route.ts` (both the direct
    and the copy path, after `desk_tray_file` / `desk_tray_resolve`) and
    `.../dismiss/route.ts`.
  - UI: `use-judge-suggestions.ts` takes a kind (`'items'` default,
    `'tray'`); `tray-tab.tsx` asks once a card is near the viewport
    (`useNearViewport`), shows `JudgeHints` (Use buttons only when a
    handler is passed: the tray has no kind or document field, so none
    is shown there) and the queue's `DeskSorting.suggested.*` words and
    STRONG/POSSIBLE badges + reasons on banded candidates
    (`trayCaseBadges` in `judge-ui.ts`). The older "Suggest" button
    (`suggestTrayCase`, qs-desk-case-v1) is unchanged. No new i18n keys.

## Route contract

`POST /api/desk/judge/tray/{trayId}` (no body). People who may sort it.

| HTTP | Body | Meaning |
|---|---|---|
| 501 | `{ "error": "...", "code": "NOT_CONFIGURED" }` | Jev not set up. |
| 404 | `{ "error": "Document not found", "code": "TRAY_NOT_FOUND" }` | Not a sorter, sorted already, or another workspace. |
| 400 | `{ "error": "..." }` | id not a uuid. |
| 200 | `{ "status": "off" }` / `{ "status": "shadow" }` / `{ "status": "unavailable" }` | Show nothing. |
| 200 | `{ "status": "live", "suggestions": TraySuggestions }` | Render. |

`TraySuggestions` = 247's `DeskSuggestions` with `trayId` instead of
`itemId`, `questionVersion: 'qs-desk-tray-v1'`, `kind` always null.
Candidate `reason` strings: "This case still needs this document", "Open
case at the same bank", "One of the open cases found for this sender".

## Decisions taken here

- Closed tray items answer TRAY_NOT_FOUND (as 248's preview), not
  235's TRAY_NOT_OPEN.
- A team leader sorts every tray item but is offered only cases they
  read (`case_can_read`), exactly 247's rule; with none, J4 is not asked.
- Tray judgments use their own question version, so the item's Strong
  precision and demotions are not affected by tray traffic.
- Dismissal records J4 = 'none' (a Strong case suggestion on a dismissed
  document counts as wrong).

## UNVERIFIED

- Everything 247 lists for the Jev wire (unchanged).
- The tray wording (`qs-desk-tray-v1`) has never been asked of the real
  model; run shadow first.
- Text of chat-media documents is fetched from the internal Supabase URL
  (`case-files/bytes.ts`); not exercised against a live install here.

## Merge needs

- **Migration number 250.** Renumber at merge if taken; the verify file,
  its workflow step comment, `questions.test.ts` (reads
  `250_desk_jev_tray.sql`) and the `added_in` value '250' name it.
- **Migration required** (CHANGELOG): apply 250 as a superuser or
  BYPASSRLS role after 247 (and 230, 235, 248). Re-runnable; restates no
  other migration's function; alters `jev_judgments` additively.
- **CLAUDE.md**, Case desk Jev bullet: add "Tray documents too (250):
  `jev_judgments.tray_id` (no FK; a desk_tray delete trigger takes the
  rows), `desk_jev_tray_*` functions, `POST /api/desk/judge/tray/[id]`,
  own question version `qs-desk-tray-v1`, decision hook after
  desk_tray_file / _resolve / _dismiss, PDPL `desk_jev_tray`.
  `verify-desk-jev-tray.sql`."
- **docs/case-desk.md**: the tray route contract above;
  **docs/privacy.md**: `jev_judgments` tray rows via `desk_jev_tray`.
- **Shared files touched**: `.github/workflows/migrations.yml` (one step
  before the last), `src/lib/privacy/data-map.ts` (comment only),
  `src/app/api/desk/tray/[id]/file/route.ts` + its test (hook calls; the
  test's RPC-call lists now include `desk_jev_tray_decide`),
  `src/app/api/desk/tray/[id]/dismiss/route.ts` (hook),
  `src/components/desk/judge-hints.tsx` (handlers optional),
  `src/components/desk/use-judge-suggestions.ts` (kind parameter,
  default unchanged), `src/components/desk/tray-tab.tsx`
  (`TrayCard` exported, optional `judge` prop for tests),
  `src/lib/desk/judge-ui.ts` (`trayCaseBadges`).
