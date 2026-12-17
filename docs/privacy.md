# Privacy (UAE PDPL)

Migrations 221-224 and Settings → Privacy (owners and admins) cover what
the UAE Personal Data Protection Law (Federal Decree-Law 45/2021) asks of
a system holding customer data: knowing where it is, handing a customer
their data, erasing it, not keeping it longer than needed, and recording
the basis for sending it abroad. Port of the outside package's 033h-k,
fitted to this schema.

**Counsel must confirm** the legal points flagged below before you rely
on them: response timeframes, retention periods, which records KYC/AML
law requires you to keep, and the basis for each AI provider.

## The data map

`src/lib/privacy/data-map.ts` lists every table the migrations create,
as either personal (it holds data about a customer) or not. For each
personal table it records how a customer's rows are found, the kind of
data, what erase does (delete, blank or keep, with the reason) and
whether the export includes it. A test fails when a migration adds a
table that is in neither list, so the map cannot silently go stale.

Tables added from migration 229 on join the export and the erase by
registering their own functions in `privacy_extensions`: the export and
the erase call every registered one (inside the same transaction, so a
dry run rolls them back too). Only the migration owner writes that
registry. The same test checks the registered functions name every
table the map says they cover.

Unsent broadcast drafts (`broadcast_drafts`, migration 256) may hold an
uploaded CSV audience: the export lists the CSV rows with the customer's
number, and the erase deletes those drafts' saved state (the draft
itself stays, and can no longer be reopened). Since 368 a match on the
last nine digits counts only when no other contact of the workspace has
that number, as for calls.

Inbound webhook payloads waiting in `webhook_inbox` (migration 264, kept
up to 14 days) hold the customer's number and words: the export lists the
rows that name the customer's number, and the erase empties their payload
(the row stays, marked done, so a redelivery is still recognised and
never processed).

## A customer's request

Settings → Privacy → A customer's request. Pick the customer, then:

- **Export their data.** One JSON file with everything held about them:
  the contact, chats and messages, notes, tasks, deals, calls, documents
  (names and dates, not the files), cases, groups, memory, vault entries
  (by kind; values stay encrypted). Staff identities, storage locations
  and internal ids are left out. Each export is logged.
- **Legal hold.** With a reason. While a hold is on, erase and the
  retention sweep leave the customer alone. A call recording's own hold
  (Settings → Consent and retention) blocks erase too.
- **Erase.** Always previewed first: the preview runs the real erase and
  rolls it back, so its counts are exact and nothing changes. Erasing
  needs `ERASE <contact id>` typed exactly.

What erase does:

- **Deleted or blanked:** chats and messages (with their translations,
  events and AI records), notes, tags, custom fields, tasks, flow and
  journey runs, call notes and recordings, documents not filed to a case,
  deal-room and WhatsApp-group messages they sent, HR chat records and
  drafts, the texts of HR automated messages, CRM memory, second-brain
  items, vault entries, Compass and sales-app copies of their details,
  and the copy a Team chat card keeps of their chat (406: the card stays
  and says the details were erased; the copy is also emptied when the
  chat is deleted, and deleting the customer deletes the chat), and the
  AI summaries of the deal rooms they are in, in Team notes, with every
  copy someone forwarded (436; deleting a customer empties those of their
  own rooms).
- **Kept, by your decision (KYC/AML):** bank cases and everything filed
  to them (stage history, notes, documents, files, tasks), the case's
  WhatsApp group and its messages, desk uploads and company records.
  The owner set no end date for them (28 Nov 2026; `case-desk.md`,
  Legal decisions).
- **Kept as records:** consent and opt-out history, audit trails, the
  legal hold itself.
- **The contact** stays as "Erased customer" with no name, email or phone,
  so the kept records keep their reference. Their opt-out or
  do-not-contact stays on that row and, from migration 280, **follows the
  phone number**: see [Deleting a customer](#deleting-a-customer).
- **Stored files** are deleted after the database commit, and only files
  of this workspace that nothing kept still uses (a library voice note, a
  forwarded file, a template header, a case document). The list is stored
  with the request (262), so the daily job finishes what failed or was
  interrupted, checking again that the file is still unused. It holds each
  file's storage path and nothing else; a path can contain the file's own
  name, which is needed to finish the deletion. The request log is
  append-only, so the path stays in it, but a settled request is no longer
  listed for deletion.

Not erased by this request, and to handle outside the app:

- **Backups.** Database backups keep erased data until they age out. Do
  not restore an erased customer into production.
- **The NAS.** The customer-documents worker's copies on the NAS
  (docs/customer-documents.md) are not deleted. Remove the customer's
  folder (`TC-…`) there by hand.
- **Providers.** Messages already delivered on WhatsApp, and data held by
  the gateway, Meta or an AI provider, are outside this system.

Every request (export, preview, erase, hold placed or released) is one
row in `privacy_requests`. The row holds who made it, when, and counts.
The customer is identified only by a hash of the workspace and contact
id, never the id itself.

## Deleting a customer

Deleting (Contacts, or the customer's page; owners and admins) is not an
erase. The confirmation lists what it does (migration 280):

- **Deleted with the customer:** their chats and messages, tasks and
  deal rooms.
- **Kept, without the customer:** deals, customer documents and bank cases.
- **Refused:** a customer under an active legal hold, or with an open
  case, an open deal room or an active submission group. Close those
  first. When several are deleted at once, the refused ones are left out
  and named with their reason; the rest are deleted.

**An opt-out or do-not-contact is kept** when its customer is deleted,
erased or given another number, so a number added again (by hand, by an
import, or by writing in) is not messaged: the new contact gets the same
opt-out back, with a "restored" line in its consent history. The number
is kept only as a keyed hash, never a name and never the do-not-contact
reason. Lifting it on the new contact lifts it for good. A customer whose
number changed keeps it on both numbers, and lifting it lifts both;
putting back the number they had before (a mistyped one corrected) frees
the number in between.

## Retention

Settings → Privacy → Retention. Turn on a kind of data, give it a number
of days (30 at least) and choose delete or blank. The automations cron
sweeps once a day:

| Kind                                                              | Delete | Blank |
| ----------------------------------------------------------------- | ------ | ----- |
| Deal room messages                                                | yes    | yes   |
| WhatsApp group messages                                           | yes    | yes   |
| HR automated message texts (sent, failed or cancelled)            |        | yes   |
| Decided HR AI drafts                                              | yes    |       |
| Call records (numbers and notes; only once the recording is gone) |        | yes   |

- **Preview until applied.** Until you switch **Apply** on, the sweep
  only counts what it would remove and logs that.
- **Legal holds.** A customer under a legal hold is skipped: their calls
  (matched by number too), deal rooms that are theirs or that they are
  in, and every line of a WhatsApp group they are in. A contact under an
  active hold cannot be deleted; a released hold does not prevent it.
- **What can never be swept.** Bank cases, case files, the case's
  WhatsApp group, consent and audit tables are not on the list and
  cannot be added by a setting.
- **Files.** The stored files of the messages it deletes or blanks are
  deleted too (282), unless something else still points at them: another
  message, a customer's document, a case, or a deal's files, which keep
  a deal room's attachments. They are listed with the sweep's log entry
  and removed right after it; one that cannot be deleted is tried again
  daily.
- **Batches.** It works through old rows 500 of each kind at a time and
  continues every minute until nothing is left, so the first Apply on
  years of data finishes by itself.
- **When it fails** the owners get a notification (once a day), the log
  has an entry, and it is tried again every 15 minutes. Settings → Privacy
  shows the outcome of the last run.
- **Call recordings** have their own retention (Settings → Consent and
  retention).

## Sending customer text to AI providers

These features send customer text to providers outside the UAE:

- the AI reply bot, drafts and translation (OpenAI, Anthropic,
  DeepSeek or OpenRouter, your key). **DeepSeek processes and stores data
  in China** (its privacy policy); it is its own destination in the
  transfer register (`deepseek`, migration 390), never logged as OpenAI.
  **OpenRouter** (US, migration 418) passes the text on to the host of the
  model you name, which may be in another country; the CRM asks it to use
  only hosts that do not store or train on prompts, and logs these calls
  as `openrouter`. A self-hosted **Ollama** server (418) keeps the text on
  the machine at `OLLAMA_BASE_URL`; its calls are still logged, as
  `ollama`, since that may be a rented machine;
- HR AI drafts;
- semantic search of the knowledge base (OpenAI embeddings, directly or
  through OpenRouter, US, which passes texts to OpenAI or Azure; its own
  destination in the transfer register, `openrouter`, migration 395);
- the safety checks and insights (Jev / TypeSafe, US);
- call transcripts, only when `CALL_TRANSCRIBE_URL` points at OpenAI
  rather than your own service (see [call-transcripts.md](call-transcripts.md));
- automatic reviews of new agents' calls, once switched on: the text of up
  to three calls per new agent and day, numbers masked, to the same
  provider as the reply bot. The recordings stay on your own network (see
  [agent-reviews.md](agent-reviews.md));
- the call analysis trial (Together AI, US, migration 448), once an admin
  starts it: the **recordings** of the calls it takes, then their text with
  numbers masked. Logged as `together`; see [call-trial.md](call-trial.md);
- the Copilot (Anthropic; what it reads from the CRM, see
  [copilot.md](copilot.md)), and its memory (Supermemory) only if
  `COPILOT_MEMORY_CAPTURE` is switched on.

Settings → Privacy → Sending customer text to AI providers:

- **Record the legal basis:** consent, a contract with the provider, an
  adequacy decision, standard contractual clauses, or other, with
  details, who approved it and the providers' region.
- **Every call is logged** before it goes: destination, purpose, model
  and size. Never the text, never an id.
- **Require a recorded basis** is off by default. Switched on, every AI
  feature of the workspace is refused until the basis is complete. The
  bot hands the chat to a person, drafts and translation show an error,
  and the safety checks act as if unavailable (so the guardrail holds
  drafts rather than sending them unchecked).
- **If the check itself cannot run** (the database is down, or 224 is
  not applied), the call goes ahead and the failure is logged.

## Rules held in the database

- All the privacy tables force RLS with no grants. Every function is
  SECURITY DEFINER, service role only, and is called by the API with the
  caller's id and **active** workspace. Owners and admins only.
- `privacy_requests` and `ai_transfer_log` are append-only.
- `supabase/ci/verify-privacy.sql` asserts the export, erase, legal hold,
  retention and AI register rules.

## API

All under `/api/privacy`, owners and admins, every answer `no-store`.

| Route                                          | Does                                          |
| ---------------------------------------------- | --------------------------------------------- |
| `POST /export` `{ contactId }`                 | the customer's data, as a download            |
| `POST /erase` `{ contactId, dryRun, confirm }` | preview or erase                              |
| `GET/POST /legal-hold`                         | read, place (with a reason) or release a hold |
| `GET/PUT /retention`                           | the retention policy and Apply                |
| `GET/PUT /ai-transfer`                         | the AI transfer basis and Require             |
