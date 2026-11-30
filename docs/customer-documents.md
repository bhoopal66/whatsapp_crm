# Customer documents

Every document and photo a customer sends on WhatsApp is filed under
that customer's own reference number (for example `TC-000123`), and a
separate worker copies the file into a folder of that name on the
company NAS. Staff see the reference and the list of files on the
customer page and in the inbox contact panel.

Nothing is ever sent to the customer, and no workflow changes: flows,
automations, the AI and the inbox behave exactly as before. The NAS copy
is an archive beside the message, which keeps its own media link.

**Migration required:** `supabase/migrations/178_customer_documents.sql`,
applied by a superuser or BYPASSRLS role (its `customer_documents_record`
function reads the RLS-forced submission group tables). It refuses to
run as anyone else. The worker below is installed once, by hand.

## What is filed, and what is not

Filed:

- A **document** (any file type) or a **photo** (image) a customer sends
  in a 1:1 WhatsApp chat, on any provider: Whapi, Meta Cloud API or
  OpenWA.
- The same, sent by the customer in their case's **submission group**
  (Whapi). The file is first copied into the CRM's `chat-media` storage,
  like 1:1 media, even when the number's media mirror is switched off,
  because the worker has no other way to fetch it. Messages from
  coordinators or staff in the group are not filed.

Not filed:

- A document or photo sent to a staff member's **personal number**
  (that chat is private, the customer folder is not).
- Stickers, voice notes, other audio, video and text. The decision uses
  the message's normalised type, not the stored `content_type`: a
  sticker is stored as an image but is never filed.
- Anything that arrived before migration 178 was applied. Nothing is
  back-filled.
- A message with no stored media link.

Recording happens after the inbound message is stored and its duplicate
check has passed, so a webhook redelivery files nothing twice. It never
blocks or fails a message: if recording errors, the app logs
`[customer-docs] record failed for message <id>` and carries on. That
document is then not filed.

A group document whose media could not be copied into `chat-media` is
not filed; the app logs `[customer-docs] group media not mirrored for
group message <id>`.

## Reference numbers and folders

- A customer gets one folder (`customer_doc_folders`, one per contact)
  with the first document filed for them, and keeps it.
- The reference is `TC-` plus a six-digit zero-padded number from one
  global sequence (seven or more digits after 999999). It is never
  reused. Gaps are possible (two first documents of one customer racing
  can burn a number).
- If the contact is deleted, the folder row and the NAS files stay. The
  folder's documents then become visible to owners and admins only.

On the NAS, the layout is:

```
<CUSTOMER_DOCS_NAS_ROOT>/
  .wacrm-customer-docs          readiness marker
  .incoming/                    scratch for writes in progress
  TC-000123/
    2026-11-10 1432 Passport.pdf
    2026-11-10 1433 photo.jpg
```

File names are `YYYY-MM-DD HHmm <name>.<ext>`:

- the date and time are when the message arrived, in
  `CUSTOMER_DOCS_TIME_ZONE` (default UTC);
- for a document `<name>` is the original file name; for a photo it is
  the first line of the caption, or `photo`;
- when the worker recognises the document's type (see
  [Document type in the file name](#document-type-in-the-file-name)),
  the name is `YYYY-MM-DD HHmm <Type>[ - <rest>].<ext>`, where `<rest>`
  is the name above (a photo's caption first line). It is dropped when
  it is a generic camera, scanner or app name (`IMG_...`, `WhatsApp
Image ...`, CamScanner, `scan0001`, `document`, `Doc1`, a long hex
  string or UUID), a leading repeat of the type is removed, and it is
  dropped when nothing meaningful is left (only digits or dates, or
  words such as copy, scan, final). Examples:
  `2026-11-30 1432 Trade licence.pdf`,
  `2026-11-30 1433 Passport - Ahmed passport.pdf`,
  `2026-11-30 1433 Emirates ID - front.jpg`,
  `2026-11-30 1436 Bank statement - Oct 2026.pdf`. Without a type the
  name is exactly as described above;
- names are cleaned for Windows/SMB (reserved characters and names) and
  cut to at most 200 bytes (the type is never cut);
- an existing file is never overwritten: a clash becomes `name (2).ext`,
  `name (3).ext`, and so on;
- bytes are written into `<root>/.incoming/` and then hard-linked into
  place, an operation that fails rather than replace a file someone put
  there meanwhile (the next free name is taken instead). Where the share
  refuses hard links it falls back to an exclusive copy, which also
  never overwrites but is visible while it copies;
- a retry whose earlier attempt already put the same bytes in the folder
  (as `name.ext` or `name (n).ext`) records that file instead of writing
  a second copy.

Files over 100 MB are failed ("too large").

## Document type in the file name

After the copier has downloaded a file and its duplicate check has
passed, it reads the file's text on the server and puts the document's
type in the NAS file name. Duplicates are not read.

How the text is read (no AI, nothing leaves the server):

- a PDF's text layer, pages 1 to 3, with `pdftotext`;
- a scanned PDF (a text layer of under 40 letters): page 1 is rendered
  with `pdftoppm` and read with `tesseract`. A PDF whose text layer is
  real but not recognised is also read this way, on page 1, once;
- JPEG and PNG photos are read with `tesseract` (English and Arabic).
  Images over 25 MB or 40 megapixels are not read;
- other kinds (zip, Word, Excel, WebP, TIFF and so on) get no type.

Rules recognise 11 types, with these labels: Trade licence, Emirates ID,
Passport, Residence visa, Bank statement, VAT certificate, Corporate tax
certificate, Memorandum of association, Power of attorney, Ejari
(tenancy contracts), No objection certificate. Passports, Emirates IDs
and UAE visas are also recognised by their machine-readable zone (the
`<<<` lines). When the rules are not sure (no clear title, or a bundle of
several documents) the file gets no type and keeps the name it would
have had before.

Privacy: the text is never stored or logged, and nothing is sent to an
AI model or any other service. The tools run as child processes with a
fixed environment of three variables (`PATH=/usr/local/bin:/usr/bin:/bin`,
`LANG=C.UTF-8`, `OMP_THREAD_LIMIT=1`), never the worker's own, which
holds the service key. The file's bytes go in through stdin and the text
comes out through stdout; no temporary files are written.

Detection never blocks, fails or delays a save beyond the tools'
timeouts (`pdftotext` 20 s, `pdftoppm` 30 s, `tesseract` 60 s). A tool
that is missing, fails or times out means no type, so the old name. On
this install's 613 existing files the median was 1.3 s per file and 90%
took under 7.3 s. One bad PDF can take about 200 s, so a batch reads
files for at most 10 minutes (`DETECT_BATCH_BUDGET_MS`); the rest of that
batch are saved under their old names, so no claim runs out.

Only files saved from now on are named this way. Files already on the NAS
are not renamed.

Install (Ubuntu 24.04), on the host that runs the worker, then restart
it:

```bash
sudo apt install poppler-utils tesseract-ocr tesseract-ocr-ara
sudo systemctl restart wacrm-customer-docs
```

Without the tools nothing breaks: names stay as before. The unit caps
the service's memory (`MemoryMax=2G`) because OCR of a large photo or
PDF page runs in child processes of the service. With `OOMPolicy=continue`
(also in the unit) an out-of-memory kill takes only the largest process,
the OCR child; the worker keeps running and that file is saved under its
old name, without a type. Without it systemd stops and restarts the whole
service mid-batch. After re-copying the unit, run
`sudo systemctl daemon-reload`.

## Document status

Each filed file is a `customer_documents` row. Its status moves
`pending` to one of:

| status      | shown as                | meaning                                                                 |
| ----------- | ----------------------- | ----------------------------------------------------------------------- |
| `pending`   | Saving...               | waiting for the worker, or being retried                                |
| `stored`    | Saved to NAS            | copied; the CRM also keeps an Open link to the stored copy              |
| `duplicate` | Same as an earlier file | identical bytes (SHA-256) already in that folder; nothing written again |
| `failed`    | Couldn't save           | gave up after the retries below                                         |

Owners and admins get a **Try again** button on a failed file
(`customer_documents_retry`), which puts it back in the queue with its
attempts reset.

## The worker

The copier is `scripts/customer-docs-worker.mjs` (logic in
`src/lib/customer-docs/nas-worker.ts`, loaded by plain Node 22 type
stripping). It runs as its own systemd service, **never inside the
app**: the NAS is a `hard` CIFS mount, so during an outage file I/O
blocks, and that must never freeze the web server.

### Install

```bash
sudo cp scripts/systemd/wacrm-customer-docs.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now wacrm-customer-docs
```

Edit the paths in the unit first if your checkout or mount differs
(`WorkingDirectory`, `ExecStart`, `EnvironmentFile`, the mount unit in
`After=` and the `Environment=` lines). `node scripts/customer-docs-worker.mjs
--once` runs one batch and exits (1 if anything failed, 2 on bad
configuration).

### What it reads and writes

For running it as its own user in a read-only sandbox:

- **Code**: `scripts/customer-docs-worker.mjs`, and from `src/lib` only
  `customer-docs/nas-worker.ts`, `customer-docs/doc-text.ts`,
  `customer-docs/doc-detect.ts`, `media/own-object.ts`,
  `media/capped-body.ts`, `webhooks/ssrf.ts` and
  `webhooks/safe-fetch.ts`, plus the root `package.json` (Node looks up
  the module type). No `node_modules`, and no env file: systemd reads
  `EnvironmentFile`, the worker only its environment.
  `worker-start.test.ts` starts it with just these readable. Grant
  `scripts`, `src/lib` and `package.json`, so that a new import does not
  stop the service.
- **System**: `/proc/self/mountinfo` (the readiness check), and what the
  C library reads to resolve names. For document types it also runs
  `pdftotext`, `pdftoppm` and `tesseract` (from `/usr/local/bin`,
  `/usr/bin` or `/bin`) as child processes. A `node --permission`
  sandbox would need `--allow-child-process` and read access to
  `/usr/bin` and `/usr/share/tesseract-ocr`; without them nothing
  breaks, files simply get no type.
- **Network**: the configured Supabase URL, DNS, and public https hosts.
- **Writes**: the NAS root only (creating it needs write access to the
  mount). Nothing else, no temporary or cache files: a file is written to
  `<root>/.incoming` first, then published from there.

### Configuration

The worker reads its environment, not the app's. The unit loads the
Supabase URL and service key from `.env.local` and sets the rest.

| variable                     | meaning                                                                                                                            |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `CUSTOMER_DOCS_NAS_MOUNT`    | the share's mount point (it must be a live mount)                                                                                  |
| `CUSTOMER_DOCS_NAS_ROOT`     | a folder inside the mount, e.g. `<mount>/Customer Documents`                                                                       |
| `CUSTOMER_DOCS_TIME_ZONE`    | time zone for the date and time in file names (default `UTC`)                                                                      |
| `CUSTOMER_DOCS_POLL_SECONDS` | seconds between batches, 1 to 3600 (default 20)                                                                                    |
| `CUSTOMER_DOCS_DETECT`       | document types in file names: on by default; `off`, `0` or `false` turns it off; any other value is a configuration error (exit 2) |
| `CUSTOMER_DOCS_OCR_LANGS`    | `tesseract` languages (default `eng+ara`): letters and underscore joined by `+`, else a configuration error                        |

### Readiness marker

The worker only works while the mount is live and the root holds the
marker file `.wacrm-customer-docs`. If the mount is present but the root
or marker is missing, the first run creates them. While not ready it
claims nothing, so a NAS outage (or an unmounted share) just queues
files; they are copied once it returns. Readiness is checked again
(creating nothing) before every file, and only the check at the start
of a batch ever creates the root: a customer's folder is created only inside an existing root,
so a share that drops mid-batch stops the batch instead of filling the
local disk under the mount point. The check knows only that something
is mounted at `CUSTOMER_DOCS_NAS_MOUNT`, not which share it is: a wrong
share mounted there gets the root and marker created on it at the
start of the next batch and is written into, so check the mount source
(`findmnt <mount>`) when you set it up.

### Failure behaviour

- A claim lasts 15 minutes; a worker that dies mid-file puts the row
  back in the queue when the claim expires.
- Settling hands back the claim's `claimed_at` as its token; a run whose
  claim expired and was re-claimed is refused (`STALE_CLAIM`), logs the
  row id and leaves the row to the run that holds it.
- A retryable failure backs off `2^attempts` minutes, at most 6 hours.
  After 10 attempts the file is `failed`.
- A stop signal finishes the current file only.
- A staff upload or case build (migration 180) has no media link: its
  bytes are in the private `case-files` bucket, and the worker fetches
  the object with the service key: only for bucket `case-files` and a
  path with no leading `/` and no `..` segment (else the row is
  `failed`, "unsupported storage location"). A row with neither a media
  link nor a storage object is `failed`.
- A media link that names an object of ours in the private `chat-media`
  bucket is read with the service key too, from the configured Supabase
  URL and never from the host in the link. The worker first reads the
  row's account: an object in any other account's folder is `failed`
  ("media of another account") and nothing is fetched; when the account
  cannot be read the row is retried. Any other Storage link is `failed`,
  "unsupported media URL". These two are the only requests that send the
  key to Storage, and neither follows a redirect.
- Any other link is a gateway's. It is fetched with no credentials, over
  https only, and through the app's SSRF guard
  (`src/lib/webhooks/ssrf.ts`): a name that resolves to a private
  address is refused when the connection is made, on every redirect
  (3 at most).

### Logs

```bash
journalctl -u wacrm-customer-docs -f
```

At start the worker logs one line about document types: `document types:
on`, `document types: on; missing pdftoppm, tesseract` (whichever tools
are absent from `/usr/local/bin`, `/usr/bin` and `/bin`) or `document
types: off`. The batch summary line has `typed N` after `stored N`.

Logs never contain media URLs, file names or keys.

## Who sees what

- Whoever can see a customer sees their reference and documents: both
  tables' RLS reuses the contacts policy (migration 177's set-based
  `contacts_select`). Owners and admins see the whole workspace.
- A folder whose contact was deleted is admin-only.
- No client role writes either table. Every write is a SECURITY DEFINER
  function: `customer_documents_record`, `_claim`, `_existing` and
  `_settle` for the service role (the webhook side and the worker), and
  `customer_documents_retry` for owners and admins.

In the CRM: a **Documents** card on the customer page (reference chip
with copy, the NAS folder path, the list with status, Open for stored
copies, Try again for owners/admins) and a **Documents** row in the
inbox contact panel, shown once a folder exists.

### Giving staff access to the NAS folder

The folder lives on the share the server mounts. Access for people is
granted in the NAS's own permissions, and only on the `Customer
Documents` folder: the same share may hold other server data, such as
database backups, that staff should not see.

## API

Internal routes (cookie session, `{ error: string }` on failure):

- `GET /api/contacts/[id]/documents` returns `{ folder, documents }`
  (newest first, at most 200). With `?summary=1` it returns
  `{ folder, count }`. A contact the caller cannot see is 404.
- `POST /api/contacts/[id]/documents/[docId]/retry` puts a failed
  document back in the queue (owner/admin; 409 if it is not failed).

Neither is part of the public `/api/v1` API.

## Tests

`supabase/ci/verify-customer-documents.sql` asserts the SQL invariants
and is a step in `.github/workflows/migrations.yml`.
