# Reading customer documents

Taamul Connect can read the text of the documents and photos customers send
(the ones filed under **Documents** on the customer page, see
[customer-documents.md](customer-documents.md)), find the details each kind of
document needs, and show them to staff. It is **off** until an owner or admin
switches it on.

## What happens to a document

1. **Queued.** While reading is on, every new customer document that is a PDF
   or a picture gets a reading. A case file the CRM assembled is not read.
   Owners and admins can read an older document from its row (**Read text**)
   or read one again (**Read again**).
2. **Read on your server.** The automations cron (once a minute, up to five
   documents, 45 seconds at most) reads a PDF's own text, or reads a picture
   with Tesseract OCR (English and Arabic) inside the app server. Nothing
   leaves the server at this step.
3. **Judged by Jev.** Jev (the TypeSafe layer, see [jev-insights.md](jev-insights.md))
   is asked what kind of document it is and whether the text is readable,
   partly readable or unreadable. Jev sees the text with identifiers masked
   (Emirates ID, card and account numbers, phone numbers, dates of birth),
   cut to 3,000 characters, and the names of the details found, never their
   values. Its answer counts only at 60% certainty or more. **If Jev is not
   available for the workspace, the text is kept as "Read, not checked" and
   nothing more is tried.**
4. **AI vision** (optional, off). When Jev says the text is not readable, the
   picture is sent to the workspace's own AI provider (Settings → AI: OpenAI
   or Anthropic) to transcribe. The picture itself leaves your server. Each
   call is logged in the AI transfer register (purpose `doc_read_vision`;
   refused while the workspace requires a legal basis it has not recorded)
   and counts against the daily AI spend limit.
5. **Enhancement** (optional, off). When the text is still not readable, your
   own enhancement server (self-hosted Kandinsky ImageSR 2.0, see below) makes
   a sharper copy. The copy is stored beside the original in the workspace's
   private file store, read again (OCR, then AI vision if allowed) and judged
   again. **Text read from a sharper copy is never trusted as fact**: it is
   shown as **Needs checking** until an agent compares it with the original
   and confirms it, correcting it if needed.
6. If nothing reads it, the document shows **Unreadable: Ask the customer for
   a clearer copy**.

The original file is never changed or replaced.

## What staff see

On the customer page, each document has a status badge and a **Read text**
section:

| Badge                         | Meaning                                                           |
| ----------------------------- | ----------------------------------------------------------------- |
| Waiting to be read / Reading… | Queued or being read                                              |
| Text read                     | Jev judged the text readable                                      |
| Needs checking                | Read from a sharper copy; an agent must confirm it                |
| Checked                       | An agent confirmed it (a correction is kept beside what was read) |
| Partly read                   | Some of it could not be read; check it against the original       |
| Unreadable                    | Ask the customer for a clearer copy                               |
| Read, not checked             | Jev was not available or did not answer                           |
| Couldn't read                 | The file could not be opened                                      |
| Not read                      | Off when queued, not a PDF or picture, or a scanned PDF           |

The section shows the text, the kind of document, the details found (ID
number, name, nationality, expiry date; passport number and names from the
machine-readable lines; licence number and company; account or IBAN, period
and bank; visa file number) and the ones not found, how it was read, and the
sharper copy beside the original.

Agents and above confirm text. Owners and admins read a document again.
Viewers see it.

**Scanned PDFs** are not read yet: the app has no page renderer. They show
**Not read** with the reason.

## Settings

Settings → Cases → **Reading customer documents** (owners and admins change
it; every member can see it):

| Setting                                             | Default |
| --------------------------------------------------- | ------- |
| Read new customer documents                         | Off     |
| Use the workspace's AI for unclear documents        | Off     |
| Enhance unclear pictures                            | Off     |
| Enhancement creativity (0–8; lower keeps fine text) | 1       |
| Enlarge (same size, 2×, 4×)                         | 2×      |

The card also shows what the server can do: whether Jev is available, whether
an AI key is set, whether the enhancement server is configured, and where the
OCR language data comes from.

## Self-hosting

Apply `supabase/migrations/386_doc_reading.sql` (re-runnable). Nothing else is
required: OCR runs inside the app.

| Variable               | Meaning                                                                                                                                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `TESSERACT_LANG_PATH`  | A directory or http(s) URL holding `eng.traineddata.gz` and `ara.traineddata.gz`. Unset: downloaded once from the public jsDelivr CDN. Without the CDN, see below. |
| `TESSERACT_CACHE_PATH` | Where the unzipped data is kept. Default: the system temp directory.                                                                                               |
| `IMAGE_SR_URL`         | The enhancement server's base URL, e.g. `http://127.0.0.1:8000`.                                                                                                   |
| `IMAGE_SR_TOKEN`       | Its bearer token. Both or neither; without them enhancement is "not configured" and skipped.                                                                       |

All are read when used, so a restart is enough.

### OCR language data without the CDN

Tesseract needs English and Arabic language data. Unset, the app downloads
it once from `cdn.jsdelivr.net`, which a locked-down server may not reach (the
reader then reports "no language data" and retries later). The same files are
published on npm, so they can be fetched wherever `npm` works:

```bash
mkdir -p /opt/wacrm/tessdata && cd /tmp
npm pack @tesseract.js-data/eng @tesseract.js-data/ara
for f in tesseract.js-data-eng-*.tgz tesseract.js-data-ara-*.tgz; do
  tar -xzf "$f" && cp package/4.0.0_best_int/*.traineddata.gz /opt/wacrm/tessdata/ && rm -rf package
done
ls /opt/wacrm/tessdata   # ara.traineddata.gz  eng.traineddata.gz
```

Then set `TESSERACT_LANG_PATH=/opt/wacrm/tessdata` (the folder, not a file)
and restart. The data is unzipped once into `TESSERACT_CACHE_PATH`. In Docker,
mount the folder into the container and point the variable at the mount.

### The enhancement server

`scripts/image-sr-server/` is a small FastAPI service around
[Kandinsky ImageSR 2.0](https://github.com/kandinskylab/kandinsky-image-sr)
(MIT), weights pinned to revision `44f95143faaac940723baba66e82ad01e8f0cba7`
(about 10.5 GB). It needs an NVIDIA GPU (CUDA 12.8). It is **unverified**:
written against the model's README and not run where it was written. Its
README has the build and run steps; keep it on a private network.

The app sends it the picture with the workspace's creativity and factor, waits
at most 60 seconds, accepts only a PNG answer up to 64 MB, and never sends it
to anything but `IMAGE_SR_URL`. The browser never talks to it, so the
Content-Security-Policy is unchanged.

## Privacy

- The reading is as sensitive as the document: it is visible exactly to the
  people who can see the document, and only the server writes it.
- A subject's export lists their readings; erasing a customer deletes the
  readings of the documents it deletes (a document filed to a case keeps its
  reading, like the document) and the sharper copies.
- Logs never hold document text: only status codes.
- AI vision sends the picture to your AI provider; Jev receives masked text.
  Both are off or unavailable by default.
