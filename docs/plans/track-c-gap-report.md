# Track C gap report (read of the whole session, 2026-11-29)

Sources: the nine-item Track C brief, the coordinator's CSAT wording, the
owner's decisions in chat, the "system prompt v2" Case Desk spec, and the
release/036 redesign list. Every open question is decided below by taking the
recommended option (the owner said to).

## A. Track C brief (nine items)

| Item | State |
|---|---|
| 1 desk card spacing | Done |
| 2 case Overview | Done |
| 3 case numbers, copy, search | Done |
| 4 filters on one row | Done |
| 5 desk tabs, Settings → Case desk | Done |
| 6 file preview | Done (browser check of the PDF iframe still open) |
| 7 desk forms | Done in the old layout; superseded by section C |
| 8 Open chat button | Done |
| 9 CSAT | Done; approved wording changed by the owner |

Open leftovers from the brief:
- A1 Tray card shows two "open file" links (old `mediaUrl` link plus the preview's). **Build:** remove the old one.
- A2 `DeskPreview` namespace sits before `DeskForms` (alphabetical order). **Build:** reorder.
- A3 CSAT and the shared daily cap of 3. **Built (migration 251):** CSAT's own claim counts HR messages, desk digests and its own requests (one-way, the desk digest's precedent); HR's and the digests' claims are not restated.
- A4 No settings-search entry for CSAT / Case desk. **Build.**
- A5 PDF iframe and 375 px layout never viewed in a browser. **Decision:** cannot be done here (no backend); an iframe failure still has "Open in new tab". Listed in the handover.
- A6 `NATIVE_FIELD` export unused in `tag-fields.tsx`. **Build:** remove.
- A7 `scan.pdf` / liteparse OCR request. **Decision:** blocked (file absent, `huggingface.co` unreachable). Not buildable.

## B. Spec v2 sections 5-8 (intake, objects, flows)

| Spec item | State | Plan |
|---|---|---|
| customers, applications, numbers, caption + check char | Built | none |
| intake items, idempotency, duplicates, tags at source | Built | none |
| R2 composite foreign keys | Built as a trigger | **Decision:** keep the trigger (cannot add FKs without a migration number beyond 247, and the trigger blocks the same cases; test 1 covers it) |
| bank desks, cover, queue-age alerts | Built (other tables) | none |
| vault, consents, links | Built | none |
| application view data (233) | Built (data + UI to be checked) | check UI |
| Ready for submission = files passed + checks + coordinator sign-off | `case_file_ready` exists (181); sign-off and "Ready check" button not found | **Build:** UI "Ready check" using `case_file_ready`; sign-off recorded as a case note (no migration) |
| Staff upload screen as specified (8.1) | Partial | **Build** (section C) |
| My uploads as specified (8.2) | Partial | **Build** |
| Coordinator desk strip: counts, oldest unsorted, live feed (8.3) | Partial (worklist counts, tabs) | **Build:** oldest-unsorted strip |
| Sorting queue as specified (8.4) | Partial | **Build** |
| Document board flags (8.5), application view (8.6) | Data exists, UI unverified | **Check and build gaps** |
| Team-lead overview (8.7) | Exists (`OverviewTab`); Jev line missing | **Build** Jev line after Jev layer |

## C. release/036 redesign list

Upload: one-line explanation per choice; "Step 2 of 3" one step at a time;
"Found: TC-… - Company - Bank" line; drag-and-drop or camera with a row per
file; document type as chips; named button and "why off" line; result with next
step and "Copy code". **All missing except the why-off line and the live
lookup.**

My uploads: summary line, counts on filters, search, grouping by day, one
action per row ("Add tag", "Upload a new file" with the case filled).
**Missing.**

Sorting queue: list left / item right with "Item 2 of 4"; reason in a plain
sentence; chips and buttons instead of dropdowns; case search with company and
bank; quick reject reasons; "All sorted". **Missing.** Also spec 8.4: batch
confirm for one uploader's items with the same Strong case, "Ask uploader".

Unchanged rules to keep tested: nothing pre-selected; File off until case and
kind chosen; mismatch needs the number typed; reject needs a reason.

## D. Jev layers (spec section 7)

| Item | State |
|---|---|
| J4-style case suggestion (tray, on demand) | Built (`qs-desk-case-v1`) |
| J1 kind, J2 bank, J3 document type | Missing |
| J5 same legal entity, J6 right document, J7 legible/complete | Missing |
| J8 value spans (licence no, expiry, legal name) | Missing |
| J9 re-scan duplicate hint, J10 info urgency | Missing |
| `JudgePort` + fake port | Missing (existing client is the TypeSafe selection-caller layer) |
| `jev_judgments` table (question, version, state hash, answer, band, human decision, latency) | Missing |
| Masking of passport / Emirates ID / IBAN / date of birth | Not verified for desk text; **Build** |
| Per-workspace switch, off by default; shadow mode | Missing |
| Bands Strong / Possible, thresholds, weekly precision, auto-demotion | Missing |
| UI: reads-as line, STRONG/POSSIBLE badges, flags on board, team-lead precision line | Missing |
| Tests 13, 15, 16 | Missing / partial |

**Decisions taken (recommended option):**
- Jev runs through the existing TypeSafe client as new selection callers behind `JudgePort`; wire formats the live docs would confirm are marked UNVERIFIED in `src/lib/judge/jev.ts` only.
- Switch off by default; first mode on is shadow; thresholds start at conservative defaults (Strong ≥ 0.90, Possible ≥ 0.60, 0.10 margin between the top two) until the two-week evaluation sets them; the weekly check demotes a band whose precision falls below 98%.
- One migration only: **247** (`jev_judgments`, per-workspace settings, band state). If other tracks already took 247, renumber at merge.
- Jev never files, links, rejects, changes a stage or messages anyone (R1).

## E. Build order

1. Leftovers A1, A2, A4, A6 (small).
2. Upload redesign, My uploads, Sorting queue redesign (three screens, new files, parallel).
3. Jev layers: port, questions, masking, table, shadow, bands, weekly job (parallel).
4. Integration: Jev suggestions, flags, badges into the screens; team-lead precision line; tests 13, 15, 16.
5. Ready check UI, desk strip, document board/application view gaps.
6. Gates: lint, typecheck, full tests, build, migration replay; notes updated; push.
