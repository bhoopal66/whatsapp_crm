# WhatsApp history extractor

A small FastAPI sidecar that opens a customer's encrypted Android
WhatsApp backup with the key the customer supplies and returns **one 1:1
chat** (messages, that chat's media, vCards and calls) as a zip. It runs
[WhatsApp-Chat-Exporter](https://github.com/KnugiHK/WhatsApp-Chat-Exporter)
(KnugiHK, MIT) pinned at commit `66e0161d5388b20b12503598808cc51fa0280a59`
(v0.13.1) as a library. The app calls it for the WhatsApp history import;
nothing else should.

## Threat model

The decryption key opens **every** chat on the customer's phone, not just
the one we want. So the sidecar must:

- return only that one 1:1 chat, never a group or another number;
- never leak the key (not to a log, a process listing, a file or a reply);
- never reach the internet, whatever code it runs.

What cannot be guaranteed: for the length of a job the key is in the
sidecar's process memory (server and worker), and Python cannot reliably
zero it. The protections are no swap, no core dumps, nothing on disk
(`/work` is tmpfs), one job at a time, and a container restart clears it.

## The locks

| Lock | Where it lives |
| --- | --- |
| Upstream pinned to one commit, every file hashed; dependencies hash-locked | `Dockerfile` (`ADD ...#66e0161...`, then `sha256sum -c upstream.sha256`); `requirements.txt` installed with `--require-hashes --only-binary=:all:` |
| No network, in process | `netguard.py:install` adds an audit hook (`sys.addaudithook`, cannot be removed) that refuses `socket.connect`/`connect_ex`, `sendto` and `sendmsg` to anything but a loopback IP literal or an AF_UNIX path and every lookup of a non-loopback host (so a raw `socket.socket().connect(...)` is refused; bind/listen/accept are not), and replaces `socket.create_connection`, `urllib.request.urlopen` and `socket.getaddrinfo`; called by `server.py:build_from_env` and `worker.py:main`; `test_netguard.py`. CPython resolves a name passed to `connect` before the hook runs, so `socket.socket`'s `connect`, `connect_ex`, `sendto` and `sendmsg` are also wrapped to refuse a name before it is resolved (no DNS query leaves). Audit hooks are per interpreter, so importing a module that creates a sub-interpreter (`_xxsubinterpreters`, `_xxinterp*`, `_interp*`, `interpreters`) is refused and `install()` raises if one is already loaded. Still not stopped in process: a send on the C `_socket.socket` resolves a name before the hook refuses it, and native code (C extensions, ctypes) is below every hook; the internal network is the lock there |
| The worker starts no program | `procguard.py:install`, called by `worker.py:main` only (the server must start the worker), adds an audit hook refusing `subprocess.Popen`, `os.system`, `os.exec*`, `os.posix_spawn`, `os.spawn*`, `os.fork`, `os.forkpty`, `pty.spawn`, `os.startfile`, and replaces the unaudited `_posixsubprocess.fork_exec` (multiprocessing's spawn path) and refuses reloading it; `test_procguard.py`. Upstream's crypt14 process pool runs in process instead (`worker.py:_InProcessPool`). It also refuses importing a sub-interpreter module (a sub-interpreter has no audit hooks) and fails `install()` if one is already loaded. Not stopped: native code (a C extension, or ctypes calling libc's `system`/`execve` through `ctypes.pythonapi`, which pycryptodome itself uses, so ctypes is left alone) and Python written to rebuild `_posixsubprocess` from its spec; `read_only`, `cap_drop: ALL` and `no-new-privileges` are the lock there |
| No network, outside the process | `docker-compose.yml`: `wa-extractor` is only on `wa-extract`, an `internal: true` network (no route out, not routed from other machines), at a fixed address (`WA_EXTRACTOR_SUBNET`, default `172.31.91.0/29`; `WA_EXTRACTOR_IP`, default `172.31.91.2`) that no other container can take first (dynamic addresses come only from `WA_EXTRACTOR_IP_RANGE`, default `172.31.91.4/30`; override the three together), and publishes no port |
| Upstream is a library, never a program | `server.py:run_upstream` runs `worker.py` in a child `python -I`; `worker.py:run` calls `android_crypt` and `android_handler` directly, so upstream's `__main__` is never imported: the update check and HTML output cannot run |
| The key never touches argv, env or logs | `server.py:run_upstream` sends the job (key included) over the child's stdin; the child's env is a fixed short list and its stdout/stderr are `DEVNULL`; `server.py:create_app` clears `job.key_hex` after the run; `Job.key_hex` is `repr=False`; logs hold ids, sizes and codes only; uvicorn runs `--no-access-log` |
| Per-job work dir, wiped | `server.py:create_app` (`cleanup`, `sweep`, `release_stale`) and `safety.py:remove_tree`; the dir is a tmpfs, so nothing reaches disk |
| Phone filter in two layers | Worker: `worker.py:run` passes `([phone], None)` to upstream and refuses a phone that is not 6-15 digits (`PHONE_RE` in `server.py` too). Server: `server.py:filter_chats` / `want_jids` keep only `<phone>@s.whatsapp.net` and the LIDs `jid_map` maps to it (`worker.py:_lid_jids`); an unmapped `@lid` chat is dropped; upstream's own filter matches digits anywhere, so groups and longer numbers are dropped here. `server.py:merge_lid_chats` then files every kept `@lid` chat under `<phone>@s.whatsapp.net`, the only key the app's parser accepts (`parse.ts` `jidMatchesPhone`, never loosened): messages unioned, a colliding LID message id kept as `lid:<id>`, the phone chat's metadata kept (the LID chat's if there is no phone chat). No match is `no_chat` |
| vCards and calls filtered to the customer | `worker.py:run` (`process_vcard`, `process_call` wrap `_process_vcard_row` / `_process_call_record`; each vCard gets its own folder), then `server.py:filter_calls` checks each call's jid again |
| Zip safety | `safety.py:index_zip` (entry count, 4 GiB total, 200x ratio, refuses absolute paths, `..`, symlinks and devices), `safety.py:extract_one` (`O_EXCL`, `O_NOFOLLOW`, never past the declared size), `safety.py:regular_file_under` (no links, inside the root) |
| Auth and limits | `server.py:token_ok` (`hmac.compare_digest`; no token configured refuses everything); `FILE_LIMITS`, `TEXT_LIMIT`, `TOTAL_LIMIT` enforced while streaming in `server.py:receive_form`; one job at a time (`busy` lock, always released in `cleanup` and `ClosingStream`, and by the `release_stale` watchdog, which measures the phase the job is in); `WA_EXTRACTOR_UPLOAD_SECONDS` bounds receiving the body (`timeout`), `WA_EXTRACTOR_DEADLINE_SECONDS` starts when the body is complete and kills the child |
| Nothing a job started outlives it | `server.py:run_upstream` starts the worker in its own session and `kill_group` SIGKILLs the whole process group on the deadline, after every run, and from the watchdog; compose `init: true` reaps orphans |
| A crypt14 backup of unknown layout is `bad_backup`, not a 20-minute `timeout` | `worker.py:_within` bounds the decrypt step (`WA_EXTRACTOR_DECRYPT_SECONDS`, default 120, at most a day; `worker.py:_decrypt_seconds`) with SIGALRM. A wrong key fails upstream's signature check at once (`bad_key`). With a matching key, upstream's `_decrypt_crypt14` tries its known offsets, then brute-forces 200 x 200 IV/database offsets, each a full AES-GCM pass over the backup, in the worker's own process (`worker.py:_InProcessPool` replaces upstream's one-worker `ProcessPoolExecutor`, whose fork `procguard.py` refuses); running out of time answers `bad_backup` (an unknown layout or a damaged file; raise the limit for an unusual layout) |
| Container | `Dockerfile` (`USER wa`, uid 10001); `docker-compose.yml`: `read_only`, `cap_drop: ALL`, `no-new-privileges`, `pids_limit`, `init`, `mem_limit` with `memswap_limit` equal to it (no swap), `ulimits: core: 0` (no core dumps), tmpfs `/tmp` and `/work` |

## Audit summary

- Upstream `66e0161` (v0.13.1, MIT) was read in full and has no back door.
- Its only network calls are `check_update()` (`utility.py`, needs
  `--check-update`) and the `w3.css` fetch (`utility.py`, needs
  `--offline`). Neither is reachable here, and `netguard.py` would stop
  them anyway.
- Its HTML output loads `cdn.tailwindcss.com` and w3schools assets. We
  never produce HTML.

## Bumping the pin is a security review

Changing the commit is not a dependency bump. Re-read the upstream diff,
regenerate `upstream.sha256` (paths relative to the repo root, checked
with `/upstream` as the working directory), and re-check the three
internals `worker.py` patches: `android_handler._process_single_media`,
`_process_vcard_row` and `_process_call_record`. A signature change
there silently turns a filter off. Also re-check `worker._media`, a copy
of upstream `media()` without its stray `fetchone()` (at 66e0161,
`android_handler.py:604` drops the first media row before the loop, so
the customer's first file was lost); it calls `_get_media_cursor_legacy`,
`_get_media_cursor_new` and `_fetch_row_safely`. If upstream fixes the
bug, drop the copy and call `media()` again. Update `UPSTREAM` in `server.py` and
the tests with it.

## API

`POST /extract`, `Authorization: Bearer $WA_EXTRACTOR_TOKEN`,
`multipart/form-data`:

| Field | |
| --- | --- |
| `backup` | file, required, up to 1 GiB (`msgstore.db.crypt*`, or the plain db for `android_plain`) |
| `source` | `android_crypt15`, `android_crypt14`, `android_crypt12` or `android_plain` |
| `key` | 64 hex characters (crypt15 only), or |
| `key_file` | the key file, up to 1 KiB; one of the two for an encrypted source, neither for `android_plain` |
| `wa_db` | optional, `wa.db` (contact names), up to 256 MiB |
| `media` | optional zip of the phone's media, up to 4 GiB |
| `phone` | digits only, 6 to 15, the customer's number |

Each field at most once; text fields at most 128 bytes.

200 `application/zip` (`chat.json`, `calls.json`, `manifest.json`,
`media/...`). `chat.json` has exactly one key, `<phone>@s.whatsapp.net`
(any mapped LID chat merged into it); `calls.json` the customer's call
records, verbatim; `media/` holds only files the chat's messages name.
`manifest.json`: `upstream`, `jids`, `messages`, `media_found`,
`media_missing`, `calls`, `merged_lids` (how many LID chats were merged;
never the LIDs themselves).

Errors are `{ "error": "<code>" }` and nothing else:
`bad_request` 400, `unauthorized` 401, `no_chat` 404, `too_large` 413,
`bad_key` 422, `bad_backup` 422, `internal` 500, `busy` 503,
`timeout` 504. No error repeats anything from the request.

`GET /healthz` returns `{ ok, upstream }`, no token needed.

Realistic cap: inputs up to ~5.25 GiB (1 GiB backup + 256 MiB `wa.db` +
4 GiB media) plus the decrypted database, the extracted media and the
bundle must all fit in `/work` (8 GiB tmpfs, which counts against the
10 GiB `mem_limit`).

| Env | Default | |
| --- | --- | --- |
| `WA_EXTRACTOR_TOKEN` | (none) | required; unset refuses every extract |
| `WA_EXTRACTOR_WORK_DIR` | `/work` | per-job dirs; a tmpfs in compose |
| `WA_EXTRACTOR_UPLOAD_SECONDS` | 900 | receiving the request body; past it, `timeout` |
| `WA_EXTRACTOR_DEADLINE_SECONDS` | 1200 | processing, from the moment the body is complete; past it, `timeout` |
| `WA_EXTRACTOR_DECRYPT_SECONDS` | 120 | the decrypt step, inside the deadline, capped at a day; past it, `bad_backup` (a wrong key fails at once as `bad_key`; raise this for a backup with an unusual layout) |
| `WA_EXTRACTOR_UPSTREAM_DIR` | `/app/vendor` | the folder that contains `Whatsapp_Chat_Exporter/` |

## Supabase settings for uploads

The import dialog uploads the backup (up to 1 GiB) and the media zip (up
to 4 GiB) straight from the browser to the private `wa-history-staging`
bucket. Files from 6 MiB up go through Storage's resumable (TUS) endpoint,
`<NEXT_PUBLIC_SUPABASE_URL>/storage/v1/upload/resumable/sign`, in 6 MiB
chunks with retries; smaller ones use the standard signed upload
(`src/lib/wa-history/upload.ts`). Both are authorised only by the
per-object token the server issues (`createSignedUploadUrl`, sent as
`x-signature`). The bucket stays private with no client policy; do not add
one to make uploads work.

- **Global file-size limit.** Storage refuses any object over its global
  limit, TUS included. Self-hosted: set `FILE_SIZE_LIMIT` on the storage
  container to at least `4294967296` (4 GiB; the Supabase compose file
  ships `52428800`, 50 MB), or Studio → Storage → Settings. The bucket
  sets no per-bucket limit of its own.
- **Supabase Cloud.** The global limit is a plan setting (Dashboard →
  Storage → Settings): the Free plan caps it at 50 MB, so imports above
  that need a paid plan with the limit raised to 4 GiB or more.
- **Token lifetime.** storage-api re-checks the signed token on every
  chunk, so a whole file must finish uploading within
  `UPLOAD_SIGNED_URL_EXPIRATION_TIME` (seconds; storage-api's own default
  is 60, the Supabase compose file and Cloud use 7200). Self-hosted: keep
  it at 7200 or more.
- **Version.** Signed TUS uploads need storage-api v1.2.0 or later.
- **Proxy.** A reverse proxy in front of Storage must pass `PATCH`/`HEAD`,
  the `Tus-Resumable`, `Upload-*`, `x-signature` and `apikey` headers, and
  request bodies of at least 6 MiB.

## Build, run, test

Start it (see the comment in `docker-compose.yml`). Name the service:
without `wa-extractor` at the end, compose also builds and starts `app`,
a second CRM beside a host-run one.

```bash
docker compose --env-file .env.local --profile wa-extractor up -d wa-extractor
```

Then set `WA_EXTRACTOR_TOKEN` (`openssl rand -hex 32`) and
`WA_EXTRACTOR_URL` on the app. Without them the import answers 503.

- App on the host (systemd, `node .next/standalone/server.js`): it cannot
  resolve `wa-extractor` or join the network, but the host reaches the
  container's fixed address: `WA_EXTRACTOR_URL=http://172.31.91.2:8091`
  (`WA_EXTRACTOR_IP`). Any process on the host can reach that port, so
  the bearer token is what protects it; other machines cannot (an
  internal network is not routed) and other containers are on other
  networks.
- App as a compose service on `wa-extract` (the `app` service):
  `WA_EXTRACTOR_URL=http://wa-extractor:8091`.

The port is never published (`ports:` stays absent). The app accepts
plain `http` only to a private address, which both URLs are.

Pin the base image (`python:3.12-slim`) to a digest when the image is
built for production.

Tests (Python 3.12; the upstream library is not needed, the tests stub
the child):

```bash
cd scripts/wa-extractor
python3.12 -m venv .venv && .venv/bin/pip install --require-hashes --only-binary=:all: -r requirements.txt \
  && .venv/bin/pip install -r requirements-dev.txt && .venv/bin/python -m pytest -q
```

## What has been checked, and what has not

The image was built and run on 2026-12-06 (Docker 29.9, `python:3.12-slim`)
with the compose service's locks applied by hand (an `--internal`
network, `--read-only`, `--cap-drop ALL`, `no-new-privileges`, a pids and
memory limit, `/tmp` and `/work` as tmpfs): every upstream file passed
`upstream.sha256`, the hash-locked install passed, `/healthz` answered
200, `/extract` on the `e2e_fixture.py` backup returned only the
customer's chat, image and contact card, a wrong token got 401, the
process ran as uid 10001 on a read-only root, a connection to an outside
address failed (no route, no DNS), the log line held counts only, and
`/work` was empty after the job. `docker compose --profile wa-extractor`
itself was not run.

On 2026-12-11 the image was rebuilt with `procguard.py` and checked again
the same way, and this time also started through
`docker compose --env-file … --profile wa-extractor up -d wa-extractor`.
The container came up with every lock from `docker-compose.yml` on the
internal `wa-extract` network at 172.31.91.2, with no published port, and
`/extract` worked through it. Inside the image, with the worker's guards
installed, `os.system`, `subprocess`, `fork`, `exec`, a DNS lookup, an
outside connection and `import _xxsubinterpreters` were all refused. The
whole import was then run in Chromium against a local Supabase stack
(CLI 2.113.0, storage-api v1.68.10) and this container: sign-in, upload,
extraction, the history shown on the customer page, and, with 30-second
upload links and a throttled upload, two link renewals within one file.

Not yet checked: a real encrypted backup (crypt12, crypt14, crypt15), a
customer WhatsApp identifies by an `@lid` id, `wa.db` names, and old
backups without `jid_map`. Those need a test phone's backup and key.
