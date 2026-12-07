> Module rules for engineers and agents. Read this file before changing this area. Operator guide: `docs/wa-history.md`.

### WhatsApp history import (`lib/wa-history/*`, `scripts/wa-extractor`, migrations 400, 401)

An owner or admin imports the full WhatsApp history of one customer's
number from a phone backup. A sidecar extracts it, the app stores it
attached to the contact (text, captions, replies, reactions, media and the
exporter's own record), and it shows on the customer page, can be shared
to Team chat as a card and can be exported without loss.

**The feature never writes to `messages` and never sends anything.** The
inbound pipeline and its idempotency boundary are untouched. Nothing here
reaches the customer or a WhatsApp chat. No AI is called, so
`assertAiTransfer` does not apply.

#### Files

- `scripts/wa-extractor/` — the sidecar (FastAPI): `server.py` (HTTP, auth,
  limits, job lifecycle), `worker.py` (runs upstream as a library in a
  child process), `netguard.py`, `procguard.py`, `safety.py` (zip and path safety),
  `Dockerfile`, `requirements.txt`, `upstream.sha256`. Its README is the
  lock table and the API; keep it and this file in step.
- `src/lib/wa-history/extractor-client.ts` — the app's client
  (`WA_EXTRACTOR_URL` / `WA_EXTRACTOR_TOKEN`, read at call time).
- `run-import.ts` — the background half: one import at a time per app
  process (a second ends `busy` before it touches the extractor), a
  `wa_history_import_heartbeat` every 60 s while alive (an answer of
  exactly `false` stops the run `stale`; `null` from an older function
  means running), a stop after `RUN_MAX_MS` (6 h, `timeout`), checked
  before every media entry, insert batch and the final finish and passed
  to `extractHistory` as `signal`, and a deadline on every RPC and Storage
  call (60 s, one upload 120 s; past it the run ends `timeout`);
  `parse.ts` — `chat.json` into rows (pure); `zip.ts` — reads
  the sidecar's answer zip (`chat.json` at most 64 MiB, else
  `chat_too_large`; its text is handed over once and dropped after the
  parse); `housekeeping.ts`
  — the hourly sweep; `ui.ts` — pure logic for the dialog (limits, error
  line per code, polling); `http.ts`, `test-db.ts`, `test-zip.ts` — shared
  helpers.
- Routes under `src/app/api/contacts/[id]/wa-history/` (`imports`,
  `imports/[importId]/start`, `imports/[importId]/cancel`,
  `imports/[importId]/upload-token`, list,
  `messages`, `export`); UI in
  `src/components/wa-history/` (card, import dialog, viewer) and
  `src/components/chat/shared-wa-history-card.tsx`.
- Role predicate `canImportWhatsAppHistory` in `lib/auth/roles.ts`
  (owner, admin). Never compare role strings inline.
- Migrations: `400_wa_history.sql` (tables, RPCs, buckets, privacy),
  `401_chat_wa_history_cards.sql` (Team chat card) and
  `404_wa_history_upload_heartbeat.sql` (`touched_at`,
  `wa_history_import_touch`, the queued stale rule; restates 400's
  `wa_history_import_fail_stale`: apply in order, once, and re-apply 404
  after any re-apply of 400; verify file
  `supabase/ci/verify-wa-history-heartbeat.sql`). Verify files:
  `supabase/ci/verify-wa-history.sql`,
  `supabase/ci/verify-chat-wa-history-cards.sql`.

#### Extraction happens only in the sidecar

- Pinned upstream: KnugiHK/WhatsApp-Chat-Exporter commit `66e0161`
  (v0.13.1, MIT), every file hashed in `upstream.sha256` and checked in the
  Dockerfile; dependencies hash-locked (`--require-hashes`). Bumping the pin
  is a security review (README, "Bumping the pin").
- Internal-only compose network (`wa-extract`, `internal: true`), no
  published port, and `netguard.py` blocks non-loopback sockets in process
  (server and worker): an audit hook (`sys.addaudithook`, cannot be
  removed) refuses `socket.connect`/`connect_ex`, `sendto`, `sendmsg` to
  anything but a loopback IP literal or an AF_UNIX path, and every lookup
  of a non-loopback host, so a raw `socket.socket().connect(...)` is
  refused too; bind/listen/accept are untouched. CPython resolves a name
  passed to `connect` before the hook runs, so `socket.socket`'s
  `connect`/`connect_ex`/`sendto`/`sendmsg` are wrapped to refuse a name
  before any lookup. Tests: `test_netguard.py` (each case in its own
  `python -I`).
- The worker starts no program: `procguard.py` (installed by
  `worker.py:main` only, before upstream is imported; never in the server,
  which starts the worker) refuses `subprocess.Popen`, `os.system`,
  `os.exec*`, `os.posix_spawn`, `os.spawn*`, `os.fork`, `os.forkpty`,
  `pty.spawn`, `os.startfile`, and the unaudited
  `_posixsubprocess.fork_exec`. Upstream's crypt14 process pool runs in
  process (`worker._InProcessPool`; re-check on a pin bump). Tests:
  `test_procguard.py`.
- What the in-process guards still cannot stop: native code (C extensions;
  ctypes, left alone because pycryptodome needs it and
  `ctypes.pythonapi` reaches libc's `system`/`execve` whatever a dlopen
  allow-list says), a send on the C `_socket.socket` (resolves a name
  before the hook refuses it), and Python written to rebuild
  `_posixsubprocess` from its spec. The container's locks (internal
  network, read-only root, `cap_drop: ALL`, `no-new-privileges`) hold
  there.
  Non-root (uid 10001), read-only root, `cap_drop: ALL`, tmpfs work dir.
- Upstream is a library, never a program: `worker.py` calls
  `android_crypt` / `android_handler` directly, so the update check and the
  HTML output cannot run. We never produce HTML.
- The app never imports upstream code and never decrypts a backup.
- The sidecar returns one 1:1 chat only. The phone filter is in two
  layers (worker and `server.py`); a group or another number is never
  returned.
- Upstream bugs patched in `worker.py`: `worker._media` is a copy of
  upstream `media()` without its stray `fetchone()` (it dropped the first
  media row, so the customer's first file was lost), and LID chats are
  merged under the phone jid (`merge_lid_chats`; `parse.ts` accepts only
  `<phone>@s.whatsapp.net`, never loosen it). If upstream fixes either,
  drop our copy.

#### The backup key

The key opens every chat on the customer's phone. It travels only in
memory: request body of the start route, then the extractor client's
multipart body, then the sidecar's child process stdin. It is never
logged, stored, put in argv or env, in an error, a returned value or an rpc
argument. `Job.key_hex` is `repr=False` and cleared after the run. A key
file is a staged object like the backup and is removed with it.

#### Writes and reads

- **Writes go only through service-role `wa_history_*` RPCs**:
  `_import_create`, `_import_start`, `_messages_add`, `_import_finish`,
  `_import_cancel`, `_import_heartbeat`, `_import_touch` (404), `_import_fail_stale`, plus `wa_history_orphan_media` and
  `wa_history_stale_staging` for the sweep. Clients hold no write grant.
  `account_id`, `contact_id` and the import come from the import row, never
  from the rows passed in. A message's identity is `(account_id,
contact_id, from_me, wa_key_id)` (unique), so a repeat import counts
  duplicates and never doubles.
- A media message's thumbnail is kept as `thumb_path`, beside
  `media_path`.
- **Media storage rules** (`run-import.ts` `storeMedia`, `zip.ts`): an
  object is stored with `safeStoredMime(media_mime)` as its Content-Type,
  never the backup's own claim (Storage serves it on the app's origin);
  the row's `media_mime` keeps what the backup said. A media upload that
  fails (error answer, throw, or its 120 s deadline) skips that file: the
  row stays `media_missing` with no path, a failed thumbnail leaves
  `thumb_path` null, the entry is not retried for another row, and the
  run's last log line counts `upload_failed` (a count only). Five failures
  in a row (a success resets it) mean Storage is down and end the import
  `storage_upload_failed`; a zip error reading an entry always fails it.
  The zip reader refuses a bundle whose `media/` entries declare more than
  2 GiB for one entry (`MEDIA_ENTRY_MAX_BYTES`) or 8 GiB in all
  (`MEDIA_TOTAL_MAX_BYTES`) with `too_large`.
- **Reads are RLS**: active account, staff only (not `bank_guest`), and
  `can_view_contact`. The service role reads nothing the caller could not.
  The two SELECT policies restate `can_view_contact` as set membership
  (`current_role_rank() >= 4 OR contact_id IN (SELECT contact_visibility_contact_ids())`,
  computed once per statement, as 177
  and 217 do; the rank test spares an admin hashing every contact of the
  workspace in each page and media check); never put a per-row
  `can_view_contact` back (with 5,000 contacts a history page took a
  second or more; migration 400's note has the numbers). Change one,
  change both:
  `verify-wa-history.sql` compares them per person and pins the policy text.
- **Routes re-check the contact through the caller's RLS client** (and the
  active account) before any service-role call. The start route calls
  `wa_history_import_start` before `after()`; `runImport` never throws.
- **`raw` jsonb is the exporter's message object, verbatim**, and `body` is
  never truncated, so the JSON export is lossless. A message that cannot be
  classified is `other`, never dropped. The exporter's `<br>` newlines
  become `\n` in `body` only.
- Staging bucket `wa-history-staging` has no client policy (signed upload
  URLs only); `wa-history-media` is read by a signed-in person only while a
  row they can see names the object. Staged objects are removed whatever the
  outcome of the run.

#### Team chat card (401)

`chat_share_wa_history` (authenticated): the sharer must pass
`can_view_contact` for the import's contact in the ACTIVE account, and the
import must be done. Refused into a DM and into any channel with a bank
guest (channel role guest, or `bank_guest` in the workspace). Posts once
per client id (276/307 pattern; a repeat answers the first message).
`chat_shared_wa_history_cards` re-checks `can_view_contact` at read time; a
reader who fails learns only that a card exists (`hidden`, every detail
NULL). `shared_wa_histories` holds ids only: no snapshot, so an erasure
leaves no history data behind (the card row cascades with the import).
The `internal_messages` row stays, with the sharer's own text (`p_body`,
default "Shared a WhatsApp history."), as a plain message without a card.
(087's conversation card is a different design: it stores a snapshot of
its own, which this card deliberately does not.) Nothing is granted to
the service role.

#### Privacy

Both tables are in `lib/privacy/data-map.ts` (personal). Subject export
includes them; subject erase deletes them and their media and staging
objects (`privacy_wa_history_export` / `_erase`, via 229's
`privacy_extensions`). **400 restates 262's `privacy_objects_unreferenced`**
with `wa_history_messages.media_path` in its `used` list: apply in order,
once. Re-applying 262 after 400 drops the bucket from that list; re-apply
400 afterwards. `docs/agents/privacy.md`.

#### Housekeeping

`housekeeping.ts` runs hourly from the automations cron
(`/api/automations/cron`; a new background job joins that cron, see
`flows-automations.md`): fail (`stale`) an import queued for 3 hours
without an upload-token call (`coalesce(touched_at, created_at)`, 404)
or queued for 24 hours in all (a hard ceiling, so a heartbeat cannot
hold the contact for ever), or running with no heartbeat for 10 minutes
(`heartbeat_at`, stamped by start, every `messages_add` batch and
`wa_history_import_heartbeat`, which the app calls every 60 seconds while
a run is alive and which answers `false` once the import is no longer
running, so the app stops that run; `started_at` stands in for none) or for 6 hours in all (a
hard ceiling for a run whose timer beats while its work is hung); remove
the staged files of an ended import (they carry every chat on the phone),
remove media no row names any more, past 24 hours, but never under the
folder of a contact with a queued or running import (a re-import counts an
existing upload as done without bumping its `updated_at`, then names it). Objects go through the storage API,
never by deleting the `storage.objects` row. Each step runs even if an
earlier one failed.

The extractor client writes only under `WA_HISTORY_WORK_DIR`, checks free
space against an estimate (staged media + 768 MiB +
`WA_HISTORY_DISK_RESERVE_BYTES`) before contacting the sidecar
(`no_disk_space`); the estimate is not a bound (the sidecar stores media
`ZIP_STORED`, from a media zip of up to 4 GiB uncompressed), so the
answer's `Content-Length` decides before the temp dir is made: over
`EXTRACTOR_RESPONSE_MAX_BYTES` is `bad_response`, no room for it plus the
reserve is `no_disk_space`, and the stream is cut off at it (at the
estimate when the header is absent or malformed). It sweeps its own stale
`wa-history-*` directories (over 6 hours, directories only, never through
a symlink) at every extraction and from housekeeping, which reports
counts only.

#### Error codes

Stored on a failed import in `error_code` (`^[a-z_]{1,40}$`, never free
text); the UI shows a translated line per code and a generic one for an
unknown code.

- From the sidecar: `unauthorized` (401), `too_large` (413), `busy` (503),
  `bad_request` (400), `bad_key` (422), `bad_backup` (422), `no_chat`
  (404), `timeout` (504), `internal` (500).
- From the app: `unreachable`, `bad_response`, `key_required`,
  `staged_size_mismatch`, `staging_download_failed`, `bad_chat_json`,
  `foreign_jid`, `bad_message`, `storage_upload_failed`, `insert_failed`,
  `stale`, `no_disk_space`.
- Route answers: 503 `extractor_not_configured`; start: 409
  `import_running` / `not_queued`. The start route's refusals that close
  the import (it ends failed with that code, so it never sits queued):
  `no_phone` (also refused at create), `backup_missing`, `too_large`,
  `key_required`, `bad_key`, `key_not_allowed`.
- Cancel: `POST …/imports/[importId]/cancel` (owner/admin) ends a
  QUEUED import with code `cancelled`; anything else answers 409
  `not_queued`. It goes through `wa_history_import_cancel`, whose one
  UPDATE ends only a still-queued import (else ZWH02): a cancel racing
  `/start` never ends a run under way. The start route closes an import it
  refuses through the same RPC; neither route calls
  `wa_history_import_finish` (which also fails a running import). The import dialog calls it when it gives up before
  `/start` (an upload failed, or the dialog closed mid-upload), so an
  abandoned import never blocks the contact until the stale sweep.
- Upload token: `POST …/imports/[importId]/upload-token` `{ part }`
  (owner/admin) → `{ path, token }`, a new `createSignedUploadUrl` token
  for one staged part, same guards and order as cancel (RLS contact
  first, import by id + account + contact, 409 `not_queued` unless
  queued, 400 `invalid_part`, also for a part the import's source cannot
  use: no `key_file` for `android_plain`). Then `wa_history_import_touch`
  (404) stamps `touched_at` before signing (ZWH02 → 409 `not_queued`):
  every token call is the upload's heartbeat. **The path is rebuilt from the import
  (`stagingPrefix`/<part>), never taken from the client**, and signed
  with the create route's options (no upsert). No rate limit beyond
  owner/admin + queued (a queued import lives 3 h after its last touch,
  24 h at most).
  `resumableUpload` calls it through `refreshToken` when an answer reads
  as a refused token (`isTokenRejected`: 401, 403, or 400 naming
  expiry/signature/JWT), then HEAD-resyncs; and ahead of a request when
  the token's unverified `exp` is under 5 min away. A HEAD resync renews ahead too, and a HEAD 400 (no body to read)
  renews once and asks again. At most 3 renewals
  per file, then it fails as before. Apart from those, an upload with no
  token call for `heartbeatMs` (60 min) makes one before its next
  request (the heartbeat; at most `TUS_MAX_HEARTBEATS`, 30, per file). The
  dialog's token request times out after 30 s. The token goes only to our Supabase
  endpoint and is never persisted.
- SQL refusals: `ZWH01` IMPORT_RUNNING, `ZWH02` NOT_QUEUED, `ZWH03`
  NOT_RUNNING, `ZWH04` ALREADY_FINISHED (400); 401 adds CLIENT_ID_REQUIRED,
  CLIENT_ID_REUSED, NOT_ALLOWED, IMPORT_NOT_DONE, DM_NOT_ALLOWED,
  GUEST_IN_CHANNEL.

A new code is added in the sidecar or `run-import.ts`, in `ui.ts`'s line
per code and in the messages catalogues together.
