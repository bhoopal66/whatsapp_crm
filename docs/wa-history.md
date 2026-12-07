# WhatsApp history import

An owner or admin can bring the full WhatsApp history of one customer's
number into the CRM from a phone backup: text, captions, replies,
reactions, media and the original record of every message. It is
attached to that customer and shows on the customer page.

Nothing is ever sent to the customer, and the inbox, flows, automations
and the AI behave exactly as before. The imported history is a separate
archive; it never becomes part of the live chat.

**Migration required:** `supabase/migrations/400_wa_history.sql` once,
after 262 (it restates 262's `privacy_objects_unreferenced`; if you
re-apply 262 later, re-apply 400 afterwards). Then
`401_chat_wa_history_cards.sql` for the Team chat card (needs 087, 157,
276 and 400).

## Who can use it

| Action                                | Who                                                   |
| ------------------------------------- | ----------------------------------------------------- |
| Import a history                      | Owner, admin                                          |
| Export (JSON, CSV)                    | Owner, admin                                          |
| View the history on the customer page | Anyone who can see that customer, except a bank guest |
| Share it to a Team chat channel       | Anyone who can see that customer                      |

A card in Team chat is checked again each time it is read: someone who
cannot see the customer sees only that a card is there.

## Setting up the extractor

The backup's key opens every chat on the customer's phone, so reading it
is done by a separate locked-down container, `wa-extractor`, with no
route to the internet. The import feature answers "not configured"
until it runs.

1. Make a long random token: `openssl rand -hex 32`.
2. Put both values in `.env.local`. The URL depends on where the app
   runs:

   - **The app runs on the host** (systemd, `node .next/standalone/server.js`,
     as on the production server). It cannot resolve compose names or join
     a compose network, so it calls the extractor's fixed address on the
     `wa-extract` network:

     ```
     WA_EXTRACTOR_URL=http://172.31.91.2:8091
     WA_EXTRACTOR_TOKEN=<paste the output of the command above>
     ```

   - **The app runs as a compose service** on the `wa-extract` network
     (the `app` service in `docker-compose.yml` is):

     ```
     WA_EXTRACTOR_URL=http://wa-extractor:8091
     WA_EXTRACTOR_TOKEN=<paste the output of the command above>
     ```

   The network is `172.31.91.0/29`, the extractor `172.31.91.2`, and
   other containers on the network take their addresses from
   `172.31.91.4/30`, so none can take the extractor's first. If that
   network is taken on the host, pick a free private range and override
   all three together: `WA_EXTRACTOR_SUBNET`, `WA_EXTRACTOR_IP` (inside
   the subnet, outside the range) and `WA_EXTRACTOR_IP_RANGE` (inside the
   subnet); change the URL to match. The app accepts plain `http` only to
   a private address.

3. Start it: `docker compose --env-file .env.local --profile wa-extractor up -d wa-extractor`.

Always name the service: without `wa-extractor` at the end, compose also
builds and starts the `app` service, a second CRM beside the one on the
host. `docker compose --profile wa-extractor up -d wa-extractor` starts it
too when the variables are already in the environment. Check it at `GET /healthz`
(from the host: `curl http://172.31.91.2:8091/healthz`).

What protects the port. The extractor never publishes a port (no
`ports:` in `docker-compose.yml`; keep it that way). The `wa-extract`
network is `internal`: it has no route out, and it is not routed from
other machines, so only this host and containers on that network reach
the address; other containers sit on other networks. Every extract also
needs the bearer token. In the host case that means any process on the
host can reach the port, so the token is the lock there: keep it out of
logs and shared files.

What cannot be guaranteed. While a job runs, the key and the decrypted
chats are in the extractor's memory (and its `/work` tmpfs), and Python
cannot reliably wipe a key from memory. The protections are: no swap
(`memswap_limit` equals `mem_limit`), no core dumps (`ulimits: core: 0`),
nothing written to disk, one job at a time, and every job's files wiped
when it ends. Restarting the container clears whatever is left in
memory. When the image is built for production, pin its base image
(`python:3.12-slim` in `scripts/wa-extractor/Dockerfile`) to a digest.

## Supported backups

| Source                          | You provide                                                  |
| ------------------------------- | ------------------------------------------------------------ |
| crypt15 (`msgstore.db.crypt15`) | the 64-character hex key, or the `encrypted_backup.key` file |
| crypt14 / crypt12               | the `key` file from the phone                                |
| Plain `msgstore.db`             | nothing more                                                 |

Optional for any of them: `wa.db` (so contact names show) and a zip of
the phone's `WhatsApp/Media` folder (so media shows). Without the zip the
messages import and each media file is marked missing. Android backups
only.

## Importing

Customer page, WhatsApp history, **Import**. Pick the source, the files
and (crypt15) the key, then start. The files go straight to private
storage, the extractor reads them, and the page shows progress. The
customer's number is taken from the customer, so only that number's 1:1
chat is kept. Groups and other numbers on the phone are discarded.

The key is held only in memory for the run. It is not stored, logged or
put on a command line. The uploaded backup, key file and zip are deleted
when the import ends, and any left behind are swept hourly.

Importing the same backup again adds nothing twice: it reports the
messages as duplicates. A newer backup adds only the new messages.

If an upload fails or the import window is closed before the import
starts, the import is cancelled at once, so you can try again straight
away; its uploaded files are deleted like any other ended import. An
import that has started runs to the end.

A long upload on a slow line renews its upload link by itself before
the link's 2 hours run out, so it no longer fails partway.

Media thumbnails from the backup are kept, so a photo or video shows a
preview. A document from a backup downloads when clicked rather than
opening in the browser.

## Limits

- Backup up to 1 GiB, key file 1 KiB, `wa.db` 256 MiB, media zip 4 GiB.
- One import at a time for the whole server; a second answers "busy".
- One chat of up to 64 MiB of messages (about 150,000); a larger one fails
  as too large.
  One import per customer at a time.
- An import has up to 15 minutes for the upload to reach the extractor
  (`WA_EXTRACTOR_UPLOAD_SECONDS`), then 20 minutes to process it
  (`WA_EXTRACTOR_DEADLINE_SECONDS`). One that stops reporting progress for
  10 minutes (for example, the app restarted mid-run), runs for more than
  6 hours, or waits to start for 3 hours after the browser last asked for
  an upload link (uploads can run for up to about 24 hours) is marked
  failed, so the customer
  can be imported again. The app stops such a run at its next heartbeat
  (and any run after 6 hours), so it does not keep the next import waiting
  as "busy".
- Decrypting has 2 minutes of the processing time
  (`WA_EXTRACTOR_DECRYPT_SECONDS`). A wrong key fails at once; running out
  means the key matched but the backup's layout is one the reader does not
  know, or the file is damaged, and the import fails as not a valid
  backup. Raise the limit for a backup with an unusual layout.
- The extractor's scratch space (`/work`, 8 GiB, held in memory) must fit
  the inputs (up to about 5.25 GiB: 1 GiB backup + 256 MiB `wa.db` + 4 GiB
  media zip) plus the decrypted database, the unpacked media and the
  answer. A backup near every limit at once can run out of room and fail.

A failed import shows a line saying why (wrong key, not a valid backup,
no chat for that number, too large, timed out, extractor not reachable).
Fix it and import again.

### Disk space

The app saves the extractor's answer (a zip of the customer's chat and
its media) in a temporary folder under `WA_HISTORY_WORK_DIR` (default: the
system temp directory, usually `/tmp`), and nowhere else; the folder is
removed when the import ends.

Before it sends anything to the extractor, the app checks that folder's
volume against an estimate: free space must be at least the staged media
zip + 768 MiB + `WA_HISTORY_DISK_RESERVE_BYTES` (default 2 GiB).
Otherwise the import fails with `no_disk_space`, and it fails the same
way if `WA_HISTORY_WORK_DIR` is set but missing or not writable. The
answer can be larger than that estimate (the extractor stores media
uncompressed), so once the extractor answers, the answer's declared size
decides: before anything is written, free space must be at least that
size + the reserve (else `no_disk_space`), and an answer declared over
6 GiB fails the import. An answer longer than its declared size (or,
with no declared size, than the estimate) is cut off and the import
fails.

On a host whose root disk is small (`/tmp` there shares the disk with
Postgres and Storage), set `WA_HISTORY_WORK_DIR` to a folder on a volume
with room. Temporary folders left behind by a restart mid-import
(`wa-history-*`, older than 6 hours) are removed at the next import and
by the hourly housekeeping.

## Exports

- **JSON**: lossless. Every message with every column, including the
  exporter's original record (`raw`), plus the imports.
- **CSV**: one row per message, for spreadsheets.

Both are owner/admin only and are downloaded, not stored.

## Sharing to Team chat

On a finished import, **Share to Team chat** posts a card into a team or
private channel. It is refused in a direct message and in any channel with
a bank guest, and a repeated click posts once. The card holds no copy of
the chat.

## Privacy

Both tables are in the privacy register: a customer's data export includes
the imported history, and erasing the customer deletes it with its media.
A Team chat card of the history disappears with it; the chat message the
card was posted with stays, showing only the text the sharer typed (by
default "Shared a WhatsApp history.").
Deleting a contact removes its history, and the media is cleaned up by the
hourly sweep.

## Audit summary

The extraction uses KnugiHK/WhatsApp-Chat-Exporter, pinned at commit
`66e0161` (v0.13.1, MIT), every file hashed and the dependencies locked.

- No back door was found. Its only network calls are an update check
  (needs `--check-update`) and a stylesheet download (needs `--offline`),
  neither reachable here. Its HTML output loads third-party scripts, and we
  never produce HTML. Keys are used locally only.
- Two upstream bugs are patched in our wrapper: the first media row of a
  chat was dropped, and chats stored under a WhatsApp LID were not merged
  with the phone-number chat.
- `bhoopal66/whatsapp-chat-exporter` was reviewed and **not used**: it is
  lossy (500-character cap, 10 messages and 7 days by default) and drives an
  unofficial WhatsApp Web session.

Container locks (internal-only network, in-process network guard that
refuses a host name before any DNS lookup, a reader process that cannot
start another program, non-root, read-only) are listed in
`scripts/wa-extractor/README.md`, with what the in-process guards cannot
stop (native code, which the container's locks hold). The
module's engineering rules are in `docs/agents/wa-history.md`.

## Known limitations

- **Not yet tested against real encrypted backups.** The extractor is
  tested with generated fixtures; try a real crypt15 or crypt14 backup of a
  test number before relying on it.
- Android only; iPhone backups are not supported.
- Groups are never imported.
