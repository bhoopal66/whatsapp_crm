# Track C: Jev judgment layer for the case desk (notes)

Spec v2 section 7 (J1-J10) and gap report section D. Built on
`claude/track-c-cases`. This file holds what CLAUDE.md, CHANGELOG.md and
`docs/case-desk.md` should say; those files were not edited here.

## What exists

- `src/lib/judge/port.ts`: `JudgePort.ask(state, questions, { accountId })`
  with three primitives (choice, noul, score). Never throws.
- `src/lib/judge/jev.ts`: the only file with Jev wire details. Reuses the
  house TypeSafe client (`lib/typesafe/client.ts`) as a new selection
  caller `desk_judge` (own breaker, PII guard, size budget, pinned base
  URL, shape validation). UNVERIFIED points are listed in its header.
- `src/lib/judge/fake.ts`: scripted port for tests.
- `src/lib/judge/questions.ts`: every question, one version
  (`qs-desk-judge-v1`). `questions.test.ts` pins a sha256 of the wording to
  the version: changing a word fails the test until the version is bumped.
- `src/lib/judge/mask.ts`: dates of birth (labelled, English and Arabic),
  labelled passport numbers, then the house redactor (Emirates ID, IBAN AE
  and foreign, unlabelled passport/document numbers, phones, e-mail, cards,
  labelled licence numbers, any 9+ digit run).
- `src/lib/judge/spans.ts`: J8 candidates found by regex; each value is
  replaced by a marker (`[[L1]]`, `[[E1]]`, `[[N1]]`) before masking, the
  model picks a marker, the code copies the value. So J8 needs no unmasked
  field at all (stricter than the spec's "unless J8 needs it").
- `src/lib/judge/bands.ts`: Strong / Possible / none; demotion lookup.
- `src/lib/judge/run.ts`: `judgeItem` orchestration and the
  `DeskSuggestions` payload.
- `src/lib/judge/store.ts`, `text.ts`, `decision.ts`, `precision.ts`,
  `http.ts`.
- Routes: `POST /api/desk/judge/items/[id]`,
  `GET /api/desk/judge/precision?days=7`,
  `GET|PUT /api/desk/judge/settings`.
- Settings card: `src/components/settings/jev-settings-card.tsx`, mounted
  in `case-desk-panel.tsx`; strings in the `DeskJev` namespace.
- Migration 247 and `supabase/ci/verify-desk-jev.sql` (wired before the
  last step of `migrations.yml`).

## Flow per item

1. No port (env not set): 501 `NOT_CONFIGURED`. Nothing read.
2. Workspace switch off (default): `{ status: 'off' }`. Nothing asked.
3. `desk_jev_item_input`: sorter in scope of an untagged queue item;
   banks, checklists (doc key + label, all products), up to six open
   candidate cases the actor reads and sorts (case by reference, the
   company's cases by licence or legal name, the contact's cases).
4. First page text of the stored PDF (text layer only; images and scans
   give none, and the questions that need text are not asked).
5. Request 1 (independent): J1 kind, J2 bank, J3 document type, J5 same
   legal entity (only when the candidates name exactly one legal name),
   J6 asked-for document (only when the uploader tagged a slot), J7
   legible + complete, J10 needs action + urgency (only with a note).
6. Request 2 (only if request 1 answered): J4 case over the candidates
   narrowed to J2's bank; J8 spans when J3 says a licence doc key; J9 one
   noul per earlier version (max 2) of the slot on the target case (the
   case named by reference, else the single candidate).
7. Every question is recorded in `jev_judgments` (also failures, with
   `error_code`). Shadow returns `{ status: 'shadow' }` only.

Decisions are taken: J9 sits in request 2 because it needs J3's slot; J3
uses the tagged bank's checklist, else the union of all banks'.

## Route JSON contract (for the screens)

`POST /api/desk/judge/items/{itemId}` (no body). Sorters only.

| HTTP | Body | Meaning |
|---|---|---|
| 501 | `{ "error": "...", "code": "NOT_CONFIGURED" }` | Jev not set up on the server. Hide the panel. |
| 404 | `{ "error": "Upload not found", "code": "ITEM_NOT_FOUND" }` | Not a sorter of the item, sorted already, or another workspace. |
| 200 | `{ "status": "off" }` | Workspace switch off. Show nothing. |
| 200 | `{ "status": "shadow" }` | Stored, nothing to show. Show nothing. |
| 200 | `{ "status": "unavailable" }` | Jev did not answer (timeout, transfer basis missing, outage). Show nothing or "Suggestions unavailable". |
| 200 | `{ "status": "live", "suggestions": DeskSuggestions }` | Render. |

```ts
type ShownBand = 'strong' | 'possible';
interface DeskSuggestions {
  itemId: string;
  questionVersion: string; // 'qs-desk-judge-v1'
  readsAs: { line: string; text: string; band: ShownBand } | null;
  //   line is ready to print: "Trade licence - STRONG"
  kind: { value: 'new_case' | 'pending_doc' | 'info' | 'not_case_related'; band: ShownBand } | null;
  bank: { code: string; name: string; band: ShownBand } | null;
  docType: { docKey: string; label: string; band: ShownBand } | null;
  companyInFile: { value: string; band: ShownBand } | null; // J8 legal name, copied from the file
  fields: {
    licenceNo: { value: string; band: ShownBand } | null;
    expiry: { value: string; band: ShownBand } | null;     // as written in the file
    legalName: { value: string; band: ShownBand } | null;
  };
  cases: {
    suggestedCaseId: string | null; // NEVER pre-select it in the UI
    close: boolean;                 // top two within the margin: list both, none suggested
    candidates: {
      caseId: string;
      caseNumber: string | null;
      bankCode: string;
      band: ShownBand | null;       // null: below Possible
      reason: string;               // plain English, built by code
    }[];
  };
  flags: {
    code: 'company_differs' | 'not_requested_doc' | 'illegible' | 'incomplete'
        | 'possible_rescan' | 'info_needs_action';
    band: ShownBand;
    level?: number; // info_needs_action only: 0 none ... 3 urgent within hours
  }[];
}
```

No probabilities are sent to the browser. A missing field means "no
suggestion", never "no". `reason` strings are English (not i18n); the
screens may map them by case: by reference / still needs this document /
same bank / same company.

`GET /api/desk/judge/precision?days=7` (team leaders and up):
`{ target: 0.98, rows: [{ questionId, questionVersion, bankCode ('*' all
banks, '-' no bank), strongTotal, strongCorrect, precision, demoted }] }`.
The team-lead overview's Jev line can be built from it.

`GET /api/desk/judge/settings` (staff): `{ settings: { enabled, mode,
strongMin, possibleMin, marginMin, targetPrecision, thresholds, updatedAt,
demoted: [{ questionId, questionVersion, bankCode }] }, configured }`.
`PUT` (owner/admin): `{ enabled, mode, strongMin, possibleMin, marginMin,
targetPrecision, thresholds?, resetDemotions?, expectedUpdatedAt }` ->
`{ settings }`; 409 `STALE`, 422 `INVALID`, 403 `NOT_ALLOWED`.

## Environment

- `JEV_ENABLED=true` turns the port on.
- `JEV_API_KEY` optional: when unset `TYPESAFE_API_KEY` is used (no second
  copy of the secret). The install's TypeSafe rules still apply: with
  `TYPESAFE_API_KEY` set, `TS_LOG_HASH_KEY` (32+) is required by
  `loadConfig`, else Jev counts as not configured.
- `JEV_BASE_URL` optional; must equal `https://api.typesafe.ai` (the
  client's pin). Anything else = not configured, by design.
- `JEV_TIMEOUT_MS` default 2000 (200-10000); one retry.
- `TYPESAFE_MODEL` (pinned) and `TS_ACCOUNT_IDS` (allowlist) keep their
  meaning.

## Transfer register (R8)

The gateway's `transferAllowed` hook calls `aiTransferAllowed` (224's
`ai_transfer_check`, destination `typesafe`, purpose `desk_judge`) after
the PII and size guards and BEFORE any request; refused = no outbound
request (`jev.test.ts`). `assertAiTransfer` itself returns early for any
provider other than openai/anthropic, so the register's check function is
called directly; same function, same log row.

## UNVERIFIED

(also in `src/lib/judge/jev.ts`; docs.typesafe.ai was unreachable)
- Choice answers carry `probabilities` for every label (SDK types say so;
  the client validates only choice + confidence; fallback used).
- A score's `confidence` is comparable to a choice probability for bands.
- ~14 mixed questions in one request are accepted (only the client's
  size budget is enforced).
- Jev reads backticked names in instructions as references to state keys.
- PDF text layer quality for UAE licences (no OCR; scans give no text).

## Merge needs

- **Migration number 247.** Renumber at merge if another track took it;
  the verify file, data-map comment and `questions.test.ts` read the
  file name `247_desk_jev_judgments.sql`.
- **Migration required** note for CHANGELOG.md: apply 247 as a superuser
  or BYPASSRLS role after 220, 229, 230, 233 and 235 (it reads their
  functions); re-runnable; restates no other migration's function.
- **CLAUDE.md**, Case desk section, a bullet: "Jev judgments (247,
  `lib/judge/*`). Off by default (`desk_jev_settings`), shadow first.
  `JudgePort` (port.ts); jev.ts is the only file naming Jev wire details
  (selection caller `desk_judge`). One request per item for independent
  questions, a second only for J4/J8/J9. Masking in mask.ts; J8 picks
  markers of code-found spans. `jev_judgments` holds keys, bands, hashes
  and the person's final decision (recorded after intake_file /
  intake_file_new_case by an additive hook), never text. Weekly
  precision (`desk_jev_precision`, automations cron, daily guard)
  demotes Strong below 98% per question version and bank and raises a
  `desk_jev:` task for the desk lead. Advice only: `judge.test.ts`
  statically forbids filing/sending calls. `questions.test.ts` pins the
  wording to `JUDGE_QS_VERSION`. `verify-desk-jev.sql`."
- **CLAUDE.md**, cron list: add "the Jev weekly precision check (24 h
  guard, 7-day window)" to the automations cron's carried jobs.
- **CLAUDE.md**, TypeSafe section: `SELECTION_CALLERS` gained
  `desk_judge`.
- **No notification type was added.** Demotion uses a system task
  (`source_ref desk_jev:<question>:<version>:<bank>:<isoweek>`), whose
  bell is 085's `task_assigned`; so `notifications_type_check`,
  `push_bell_url`, `hrefFor`, `PUSH_KINDS` and `kindGroup` need nothing.
- **`docs/case-desk.md`**: a "Jev suggestions" section with the flow and
  the route contract above; `docs/privacy.md`: `jev_judgments` is
  personal (content, erased, exported) via the `desk_jev` registration;
  `docs/typesafe.md`: the new selection caller and the JEV_* variables.
- **Shared files touched**: `src/lib/typesafe/client.ts` (one list entry),
  `src/app/api/automations/cron/route.ts` (one scheduled job),
  `src/app/api/desk/intake/[id]/file/route.ts` and `.../new-case/route.ts`
  (the decision hook, after the SQL call), `src/lib/privacy/data-map.ts`,
  `src/components/settings/case-desk-panel.tsx` (import + one line),
  `messages/en.json` / `ko.json` (`DeskJev`, after `DeskForms`),
  `.github/workflows/migrations.yml` (one step before the last).
- The screens (another agent) call the item route; they must not
  pre-select `suggestedCaseId` and must keep File off until a person has
  chosen the case and kind.
- Tray documents (230) are not judged yet: `jev_judgments.intake_item_id`
  is NOT NULL. The existing tray suggestion (`qs-desk-case-v1`) is
  unchanged.
