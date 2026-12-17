# Edge security

What the app does at its edge before a request reaches the CRM: the
WhatsApp webhooks are screened, sign-in has a lockout, and the public
API locks out an IP that presents bad keys (module 017a). Every claim,
counter and lock lives in Postgres (migration 084), so every app
instance shares one window and one clock. The tables and functions are
service-role only.

## Before you put it on the internet

The app checks what it can. These are the operator's part; skipping
one undoes a protection below.

1. **Only the proxy reaches the app.** `docker-compose.yml` publishes
   the app on 127.0.0.1 (`HOST_BIND`, docs/docker.md). Do not open
   port 3000, Postgres (5432), Kong (8000/8443) or Supabase Studio to
   the internet; Studio has its own password, change it or keep it on
   a VPN.
2. **https everywhere**, with the proxy redirecting http. The session
   cookie is `Secure` whenever the public Supabase URL is https.
3. **`EDGE_CLIENT_IP_HEADER`** set to the header your proxy writes
   (`cf-connecting-ip` behind Cloudflare). Without it every per-IP
   lockout is one shared bucket; a production server says so in its log
   at the first request.
4. **Rate-limit Supabase Auth at the proxy.** The anon key is public,
   so `POST /auth/v1/token` can be called directly, past the app's own
   sign-in lockout. Limit that path per IP at nginx or Cloudflare (and
   set GoTrue's own limits with the real client-IP header). Keep
   `DISABLE_SIGNUP=true` and `ENABLE_ANONYMOUS_USERS=false`.
5. **The storage nginx headers** in "Stored file types" below. They are
   required, not optional: without them a stored HTML or SVG file runs
   as the app.
6. **One app instance**, or accept that the in-memory limits (admin
   actions, AI drafting and the other per-person budgets in
   `src/lib/rate-limit.ts`) count per instance. The sign-in, webhook and
   API-key lockouts, and the public API's per-key limit (scope `api.key`,
   2026-12-12), are in Postgres and shared.
7. **Secrets**: a fresh `ENCRYPTION_KEY`, `AUTOMATION_CRON_SECRET`,
   `PBX_GATEWAY_SECRET` and Supabase JWT secret per install; never the
   example values.
8. **Keep it current**: `npm audit` and the Supabase images. At
   2026-11-25, `npm audit` reports no known vulnerabilities.

## Code scanning

`.github/workflows/codeql.yml` runs GitHub's CodeQL on every pull request,
every push to `main` and weekly: the TypeScript/JavaScript (the app,
`mcp-server/`, `copilot/`) and the Python sidecars under `scripts/` (the
WhatsApp backup reader, the conversion scorer, the image enhancer) with
the `security-extended` queries, and the workflow files. Findings appear under Security → Code scanning and on the
pull request. Read the first scan's findings, fix or dismiss each with a
reason, then make "Analyze (javascript-typescript)" a required check in
branch protection. CI's `npm audit --omit=dev --audit-level=high` and
GitHub's secret scanning with push protection cover dependencies and
committed secrets.

A Graph API path takes a caller's id only as `encodeURIComponent(id)`
(`lib/whatsapp/meta-api.ts`, `meta-groups.ts`): one segment that cannot
bring a `/`, `?` or `#` of its own, in the form the request-forgery rule
recognises, whatever the caller checked. `meta-api.guard.test.ts` reads
both files for a path id written without it.

Three findings are not bugs. The scanner cannot be told so in code, so
each is for the repository's owner to dismiss in GitHub (Security → Code
scanning → the alert → Dismiss alert) with its reason:

- `js/insufficient-password-hash` on `hashApiKey`
  (`lib/api-keys/keys.ts`): an API key is 32 random bytes, so SHA-256 is
  the right hash to store it and look it up by. A slow password hash
  protects guessable secrets and would cost CPU on every API request.
  The rule matches the name "api key". False positive.
- The same rule on `openwaSendKey` (`lib/whatsapp/openwa-api.ts`): the
  hashed text is a send's idempotency key and its chat id, made into a
  fixed-length header value. No credential is involved: the rule reads
  the result of `requireApiKey()` as a password by its name. False
  positive.
- `js/http-to-file-access` on `ensureLangData`
  (`lib/doc-reading/ocr.ts`): the OCR language data is downloaded only
  when the operator points `TESSERACT_LANG_PATH` at a URL, or when no
  copy is shipped with the app (then from the library's CDN). It is
  capped in size and written under fixed names in a private directory.
  By design: won't fix.

Do not close one by renaming what it matches, by switching to a call the
scanner does not model, or by excluding the rule: that hides the next
real finding of the same kind.

## Stored credentials

Gateway tokens, webhook signing secrets, AI and PBX keys are stored
AES-256-GCM-encrypted (`src/lib/whatsapp/encryption.ts`, keyed by
`ENCRYPTION_KEY`), and neither `anon` nor `authenticated` may select
them: the server reads them on the service role. The migrations CI runs
`supabase/ci/verify-client-secret-grants.sql`, which fails when any
column named like a credential (`token`, `secret`, `password`, `api_key`,
`*_enc`, `*encrypted`) is readable by a client role, unless the file
lists it with a reason. A new credential column is encrypted by the code
that writes it and left out of the client grants.

## Cross-site requests (CSRF)

Every dashboard API call is authenticated by the session cookie, which a
browser sends with any request to this site, including one a hostile
page makes. `src/middleware.ts` refuses (403) a POST, PUT, PATCH or
DELETE to `/api/*` that the browser marks as coming from another site
or subdomain: `Sec-Fetch-Site` other than `same-origin`, or, from an
older browser, an `Origin` that is not this host (`Host` or
`X-Forwarded-Host`). Webhooks, crons and other servers send neither
header and are not affected; `/api/v1` (API keys) and `/api/public`
(the web form) are exempt (`lib/edge/same-origin.ts`).

## Session cookie

`sb-wacrm-auth-token` is `Secure` on an https site, `SameSite=Lax`, and
expires after **7 days without use** (it is rewritten at every token
refresh; @supabase/ssr's default is 400 days, and it ignores
`cookieOptions.maxAge`, so every `setAll` caps it:
`sessionCookiesToWrite`). It is not HttpOnly: the
browser's Supabase client reads it, which is why a strict CSP matters
(see "Content-Security-Policy" below).

## Content-Security-Policy

Every page gets a policy built in `src/lib/csp.ts` with a nonce made
per request by `src/middleware.ts`: a script runs only if it carries
that nonce or was loaded by one that does. A nonce that is not plain
base64 (`NONCE_SHAPE`) is never put in the policy; the policy then
has no nonce at all and nothing inline runs.

The policy is **enforced** by default. `CSP_MODE` (server env) is the
emergency lever if a deploy finds a page it breaks:

| `CSP_MODE` | Header |
| --- | --- |
| unset, `enforce` | `Content-Security-Policy` (enforced) |
| `report-only` | `Content-Security-Policy-Report-Only` (logged to `/api/csp-report`, nothing blocked) |
| anything else | enforced, as unset |

The policy text is the same in both modes; only the header name
changes. There is no "off". On the hosted web form (`/f/<token>`)
`frame-ancestors` stays enforced in report-only mode, in a header of
its own, so the switch never lets another site frame the form.

The middleware reads `CSP_MODE` on each request from the running
server's environment: it runs in Next's edge sandbox, which copies the
server process's environment, and a name without `NEXT_PUBLIC_` is
never inlined at build. So flipping it takes a **restart, not a
rebuild**: set it where the server's environment comes from (the
systemd unit, `docker compose` env, or the environment `node
server.js` starts in), restart, then remove it and restart again once
the page is fixed.

## Other headers

Besides HSTS, nosniff, `Referrer-Policy`, `Permissions-Policy` and the
frame headers: `Cross-Origin-Opener-Policy: same-origin-allow-popups`
(a page that opened the CRM cannot reach into it), and no
`X-Powered-By`. A group picture is passed through only as a raster
image (never SVG) and sandboxed.

## WhatsApp webhooks

Both inbound webhooks (Whapi and Meta) screen every authenticated
delivery. Finding which number a secret belongs to no longer reads and
decrypts every number's config per request: a per-process index of the
secrets' SHA-256 answers it, reloaded at most every 5 seconds on a miss
(`lib/whatsapp/secret-index.ts`), so a flood of wrong secrets costs the
database nothing. `docs/whapi.md` and `docs/meta-cloud-api.md` have the details
per provider.

- **Replay keys per number.** Each message and status transition is
  claimed once; a redelivery within 24 hours is skipped as a duplicate.
- **4 messages per second per sender.** A message over the limit is
  kept — saved to the inbox, unread count bumped — but nothing answers
  it: no Flow, automation, AI reply, campaign follow-up or outbound
  webhook.
- **IP sanity limit**, 600 requests per second per client IP; over it,
  the request is answered 200 and nothing in it is processed.
- **Never 429.** A provider would only retry sooner. The one non-200 is
  503, for an event another delivery is still processing, so the
  provider redelivers it. If the stores cannot be reached, screening
  fails open: a duplicate is cheaper than a lost message.

## Sign-in lockout

The login page posts to `POST /api/auth/login`, which checks the
lockout before the password goes to Supabase Auth (GoTrue):

- **5 failures** for one email from one client IP, or **60 failures**
  from one IP for any emails, **within 10 minutes** lock that pair (or
  the whole IP) for **15 minutes**. Emails are compared case-blind.
- A locked caller gets **423** with `retryAfterSeconds` ("Try again in
  N minutes") and GoTrue never sees the attempt. A success clears only
  that email's failures; they still count toward the IP's 20.
- Admin rate limits come first too: 10 attempts per second per IP and
  30 per second per email answer **429**.
- Every credential failure is the same **401**, so the answer never
  says whether an email exists. A deactivated member still gets "Your
  access has been deactivated" (403), and the attempt counts as a
  failure.
- The lockout **fails closed**: if its store cannot be read, or a
  failure cannot be recorded, sign-in answers **503** "Sign-in is
  temporarily unavailable". GoTrue being down or throttling is not
  counted against anyone.

Without a client IP (see below) the "IP" is the email itself
(`unknown:<email>`), so one attacker cannot lock everybody out of a
shared bucket; the 20-per-IP limit then only applies per email. Set
the client-IP header.

Sign-in now reaches GoTrue from the app server. If your GoTrue
rate-limits by IP (`GOTRUE_RATE_LIMIT_HEADER`), it sees one address
for everyone; the app's own limits above replace that one.

## API-key lockout

On the public API (`/api/v1`), an unknown, revoked or expired key
counts as a failure for the caller's IP; a good key clears the run.
5 bad keys in a row, or 60 in 10 minutes, lock the IP for 15 minutes.
A locked IP is refused before its key is looked up, with the ordinary
`429 rate_limited` answer and headers, so a lockout looks exactly like
rate limiting.

It **fails open**: keys are 256-bit random secrets, so the lockout is
defence in depth, and an unreachable store must not take every
integration down. Without a client IP it is off — one shared bucket
would let one bad caller lock out every integration.

## Client IP

Every IP limit and lockout keys on the one header your own proxy sets,
named by `EDGE_CLIENT_IP_HEADER` — never guessed:

- Behind a Cloudflare tunnel or proxy:
  `EDGE_CLIENT_IP_HEADER=cf-connecting-ip`.
- Behind a proxy that sets it: `x-real-ip`.
- `x-forwarded-for`, with `EDGE_TRUSTED_PROXY_HOPS` set to the number
  of proxies you run in front of the app (default 1). The client is the
  entry that many places from the right; the left-most entry was
  written by the client and is never trusted.

Unset (or the header missing), the webhooks share one `unknown`
bucket, sign-in keys on the email, and the API-key lockout is off.
IPv6 addresses are bucketed by their /64.

## Request id

Every response the middleware handles carries `X-Request-Id`. A
caller's own `X-Request-Id` is echoed only when it is 1–64 characters
of `A-Z a-z 0-9 . _ -`; anything else is replaced by a fresh UUID.

## API rate limit

The dashboard's internal API (`/api/*`, not page loads) is limited in
the middleware (`lib/edge/api-edge.ts`), per signed-in person and per
client IP, in fixed one-minute windows:

| Variable                  | Default | Meaning                              |
| ------------------------- | ------- | ------------------------------------ |
| `EDGE_API_LIMIT_PER_USER` | `600`   | requests a minute per person; 0: off |
| `EDGE_API_LIMIT_PER_IP`   | `1200`  | requests a minute per IP; 0: off     |

Over a limit the answer is `429 { "error": "Too many requests" }` with
`Retry-After`. The IP limit uses the client IP above (IPv6 by its /64)
and is off when no client IP is known.

Never limited here: every inbound webhook (they never answer 429; they
are screened per sender instead), the PBX gateway and Yeastar event
intake, `/api/v1/*` (its own per-key limit), the `x-cron-secret` cron
endpoints, `/api/healthz`, `/api/readyz` and `/api/metrics`.

The counters live in each app instance's memory, **not shared**: the
point is that no API request waits on a database round trip for them.
With several replicas, each counts on its own, so the effective limit
is the configured one times the replica count; a restart resets them.
The limits that must hold across instances (sign-in lockout, webhook
screening, API keys) stay in Postgres, above.

## Request log

`EDGE_REQUEST_LOG=1` writes one JSON line per `/api` request to stdout:
`time`, `request_id`, `method`, `path` (without the query string; a
token in the path, such as an invitation or Yeastar token, and any
other opaque segment over 32 characters becomes `:redacted`), `ip` (the
/24 or /48 prefix only) and `user_id` when signed in. Headers, cookies,
tokens and bodies are never logged. Off by default, so a host that
already writes access logs does not log every request twice.

## Stored file types

Storage is served on the app's own origin and returns each object with
the type it was stored with, so a file stored as HTML or SVG would run
as the app when its link is opened. The private buckets `chat-files`,
`deal-files` and `call-recordings` therefore store only the types in
`src/lib/storage/safe-mime.ts` (`safeStoredMime`: lower-cased,
parameters dropped; a comma, a control character or anything off the
list is stored as `application/octet-stream`, which browsers download).

Migration 164 enforces the same list in the database, for a client
that bypasses the app:

- Each bucket's `allowed_mime_types` is set to it (with `audio/*` and
  `video/*`). Storage checks that on upload only, and only up to the
  first `/`, so `audio/x, text/html` passes as `audio/*` and a browser
  then renders it as HTML (it takes the last of comma-separated types).
- The `storage_objects_safe_mime` trigger closes both gaps. Every
  Storage route writes the `storage.objects` row, whose metadata holds
  the stored type, and an object with no row is never served. For the
  three buckets the trigger refuses a row whose `metadata.mimetype` (the
  type the S3 backend serves) or `metadata.contentType` (the type the
  file backend's copy writes) has a comma or a control character, or
  whose type before any `;` is not on the list, `audio/<x>` or
  `video/<x>`. On the copy route (`POST /storage/v1/object/copy`),
  which never checks `allowed_mime_types` and merges the caller's
  `metadata` into the copy, that refuses a copy that sets a bad type.
  An update that keeps the bucket, version and type (Storage touching
  the owner or `last_accessed_at`) is not re-checked, so old objects
  stay readable.

What the database cannot see: on Storage's **file backend** (the
self-hosted default) the type a file is served with is kept on disk
with the file (the `user.supabase.content-type` extended attribute),
not taken from the row. A copy keeps the source file's attribute unless
the caller sets `contentType`, so a copy that sets only
`metadata.mimetype` to a safe type passes the trigger and is still
served with the source's type: an old HTML or SVG object, or a file
uploaded to a public bucket (`avatars`, `chat-media`, `flow-media`,
which 164 leaves alone) with a type list such as
`image/png/,application/xhtml+xml`, which Storage accepts as
`image/png`. **The nginx headers below are therefore required**, not
optional; they are what make every stored file safe, including those
stored before 164.

### Required nginx headers on storage

Give Storage its own location ahead of `location /supabase/`, with the
same proxy settings, and sandbox every response that is not one plain
media type or a PDF. A sandboxed document gets an opaque origin and no
script, so an HTML, SVG or XML file cannot act as the app; `<img>`,
`<audio>` and `<video>` embeds are unaffected. The whole Content-Type
must match, because a comma would let the browser pick a later type.

```nginx
# http level, next to the other map blocks
map $upstream_http_content_type $storage_csp {
    "~*^(image/(png|jpeg|gif|webp|heic|heif|bmp|tiff)|audio/[a-z0-9.+-]+|video/[a-z0-9.+-]+|application/pdf)\s*(;[^,]*)?$" "";
    default "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'";
}

# server block, before location /supabase/
location /supabase/storage/ {
    proxy_pass http://127.0.0.1:8000/storage/;
    proxy_http_version 1.1;
    proxy_set_header Host              $host;
    proxy_set_header X-Real-IP         $remote_addr;
    proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Cookie            "";
    proxy_read_timeout  3600s;
    proxy_send_timeout  3600s;
    proxy_buffering off;
    proxy_buffer_size       32k;
    proxy_buffers        8  32k;
    proxy_busy_buffers_size 64k;
    add_header Content-Security-Policy $storage_csp always;
    add_header X-Content-Type-Options  nosniff always;
}
```

An empty map value adds no header. `add_header` in a location drops
any inherited from the server block, so repeat those here if your
server block sets any. `verify-storage-safe-mime.sql` asserts the bucket
lists and the trigger's refusals; nothing in CI checks the nginx
headers.

## Colleagues (migration 449)

Staff see each other only as far as their work needs. An agent sees their
own team leader, the admins, HR and the coordinators; a team leader sees
those and their own team. Row-level security applies this to every table
that lists people (profiles, teams, presence, phone extensions, their own
WhatsApp numbers), so the browser is never sent anybody else, and a request
typed by hand gets no more than the screens do. Server code that reads with
the service role applies the same list before it names somebody. Where a
record was made by a colleague the viewer does not see, the screen says
"Colleague".

An admin can change who sees whom in Settings → Team chat → Who sees and
messages whom. The rules, the exceptions and what stays visible in a
shared room are in `docs/internal-chat.md`, _Who sees whom_.

## Chats and messages from a login (migration 284)

What a signed-in person's own database access may write, whatever the
client:

| Table | Allowed | Never |
| --- | --- | --- |
| `conversations` | open a company chat for a contact they can see; open a personal chat on their own personal number; update a chat they can see | change its contact or workspace; delete it (delete the contact: open work and the legal hold are checked there); take it off its number unless an admin |
| `messages` | add their own sent message to a chat they may write to | edit or delete any message; add one for the customer, the bot or a colleague, with another status, time or AI mark |

Webhooks, delivery statuses, automations, merges and erasure use the
service role or definer functions and are not affected. Refusals are
`42501`.

## WhatsApp media in Storage (migrations 283, 341)

`chat-media` (customer attachments, staff sends, contact pictures, voice
notes) is a **private** bucket since 341; `flow-media` (flow and template
media an admin uploads, no customer files) is still public. A row keeps
an object's public-style URL as its name (`src/lib/media/own-object.ts`),
never as something to open:

- A screen loads it through `/api/media/<bucket>/<path>`
  (`browserMediaUrl`), which checks the object is in the active
  workspace's folder and reads it with the service key. A customer's
  file (see **Per chat** below) also needs the per-chat check.
- A gateway is sent a link signed for 6 hours at the moment of sending
  (`gatewayMediaLink`, in `provider.ts` and `groups.ts`): media, template
  headers, group sends, forwards, broadcasts, flows.
- The public API answers with links signed for a day
  (`src/lib/api/v1/media-links.ts`).
- Server readers (case files, the desk, the NAS copier, template header
  samples) read the object with the service key (`fetchOwnObject`).

A public link handed out before 341 stops opening; that is the point. 023
and 039 keep an existing bucket's flag when re-applied, so re-running
them cannot open chat-media again (`verify-chat-media-private.sql`).
A new reader of a stored chat-media URL must use one of the four routes
above: the public URL itself no longer opens since 341.

Everything else about an object goes through RLS on `storage.objects`:

- A signed-in person lists, reads, replaces, moves and removes only the
  objects they uploaded (`owner_id`, or `owner` on a row an older Storage
  wrote), and only in their active workspace's folder. This holds for
  owners and admins too: what a person may see of a customer's files is
  decided by the messages they may see, not by the bucket.
- A person uploads into `chat-media` at `account-<id>/<file>`,
  `account-<id>/staged/<file>` and `account-<id>/groups/<file>` only.
  `inbound/`, `avatars/`, `voice-library/` and any other folder are
  written by the server (service role). A new folder the browser uploads
  to needs a migration restating 283's list
  (`src/lib/storage/chat-media-owner-policy.test.ts`).
- Anything a screen must do with another person's object goes through a
  route with its own permission check and the service role, as the voice
  library does.

`verify-chat-media-owner.sql`.

### Per chat (migration 382)

A customer's file opens in the app only for someone who can see where it
was sent. The files in `inbound/` (what customers and group members
sent), `staged/` and `groups/` (what staff attached) and `avatars/`
(contact pictures) of `chat-media` are customer files
(`src/lib/media/chat-media-scope.ts`). For those, `/api/media` asks
`customer_media_visible(path)` under the caller's own row-level
security: is there a message, customer document, WhatsApp or submission
group message, contact picture, or template or broadcast header that
they can see and that names this file, or did they upload it
themselves? No: the same 404 as a missing file, and a
`[media] per-chat check refused a <folder>/ file` log line (the folder
only). The answer is kept 20 s per person and file. Template and
broadcast headers, the voice library and `flow-media` are staff content
and stay open to the workspace's staff.

- **The desk and case files decide for themselves.** The case desk tray
  and case-file downloads may show a staff member a document from a chat
  they are not in. Those routes add a pass to the link
  (`?g=`, `src/lib/media/media-grant.ts`): 15 minutes, for that person
  and that file only, signed with a key derived from `ENCRYPTION_KEY`.
  A new screen that shows customer files under its own rules mints a
  pass the same way, on the server (never import `media-grant.ts` into
  client code; `client-bundle.test.ts` refuses it).
- **The way back.** `CHAT_MEDIA_ACCESS=workspace` (runtime, restart
  only) returns to the earlier rule, any staff member of the workspace,
  should a screen turn out to need a file the check refuses. The log
  line names the folder to look at.
- **How it stays fast (migration 407).** The check first asks
  `private.customer_media_rows(path)` which rows name the file, then
  reads those rows, by primary key, under the caller's row-level
  security. The lookup decides nothing: each branch still checks that
  the row names the file, so a lookup that named every row would change
  no answer (`verify-chat-media-per-chat.sql` runs it that way, with a
  row in each of the seven tables). It runs
  past row-level security, so it lives in the schema `private`, which
  the API does not serve. **Never add `private` to the exposed schemas**
  (`PGRST_DB_SCHEMAS`): asked directly, the lookup would tell someone
  whether a path is in use. Without the lookup, or with one that does not
  fit the tables, the check refuses (SQLSTATE 55000) and customer files
  do not open; it never falls back to the workspace rule. One thing a
  signed-in person can still learn by timing the check: whether some row
  names a path they already know in full (the check is quicker when none
  does). Paths hold the workspace id and a random name, so there is
  nothing to guess with.
- **Not changed:** gateways and the public API still get signed links
  (an API key is workspace-wide by design), and server readers still use
  the service key.
- Lookups are index probes (`customer_media_key`, one index per table).
  `verify-chat-media-per-chat.sql` checks that the answer equals what
  the messages policy shows, for every person in its fixture.

Only agents and up write either bucket from a session (migration 342):
an upload, a change or a removal needs `is_account_member(<id>, 'agent')`
for the `account-<id>` folder it names, so a viewer, a deactivated
member, a bank guest, a member whose active workspace is another one and
a folder that is not `account-<uuid>` are all refused (`42501`). The
three policies are RESTRICTIVE, so they hold even if 020, 023 or 057,
which restate the older, wider permissive policies, is re-applied.
Reads and the service role are not affected.
`verify-media-upload-role.sql`.

## Housekeeping

`edge_purge()` deletes expired claims, counters, failures and locks.
`GET /api/automations/cron` runs it at most every 15 minutes per
process; an install that does not ping that cron can schedule
`SELECT public.edge_purge()` with pg_cron every 15 minutes instead.
Correctness does not depend on it: an unpurged row is dead weight,
never a wrong answer.

## Read rules (migration 285)

- `automation_logs`, `automation_steps`, `flow_nodes`: owners and admins.
- `whatsapp_config`: every member reads the rows, nobody signed in reads
  `access_token`, `verify_token` or `app_secret`. These columns are not
  granted to `authenticated`, so a session never selects `*` from this
  table; server code adds them with `withChannelSecrets()`
  (`src/lib/whatsapp/channel-secrets.ts`). A new column needs its own
  `GRANT SELECT`; `verify-read-rules.sql` fails until it has one.
- `contact_notes`: a note is inserted and changed by its writer only, on a
  customer the writer can see.
## Invitations and API keys (migration 287)

Both are made only in the name of the signed-in owner or admin who makes
them. An invitation is for an assignable role, lasts at most 365 days and
cannot be edited, only deleted. It opens with its token, which the database
hashes; the stored hash is not a link. The older calls that take the hash
(`redeem_invitation`, `peek_invitation`) stay callable only until the build
that uses the token is out; then revoke them from `anon` and
`authenticated`. An API key can be revoked but not otherwise changed by a
session, and a revoke is final: since migration 321 a trigger refuses any
session change to a `revoked_at` already set, and anyone clearing it, so
no admin can bring a revoked key back. Since 368 a session may likewise
only switch a webhook endpoint off (`UPDATE (is_active)`, off only);
switching one on, or changing its URL or events, goes through
`/api/v1/webhooks` with a live key. A key
keeps working after its maker leaves until someone revokes it
in Settings → API keys.
## A row belongs to its parent's account (migration 286)

- A table that carries its own `account_id` beside a parent id ties the
  two with a composite foreign key or a restrictive policy:
  `team_members`, `whatsapp_channel_members`, `whatsapp_channel_teams`,
  `whatsapp_routes`, `broadcast_recipients`, `broadcasts`,
  `contact_tags`, `contact_custom_values`, `ai_knowledge_chunks`.
- A function that reads `team_members` through a team joins on
  `account_id` too; `verify-team-and-row-rules.sql` reads every body.
- `team_members` has ONE foreign key to `teams`, the composite one: a
  second would make PostgREST's `teams(team_members(...))` ambiguous.
- A session writes only its own reaction, edits only its own customer
  note (an admin may delete one), and links a deal only to rows it can
  read (`deals_link_guard`).

## Access points (migration 289)

- Webhook endpoints and quick replies are inserted as `auth.uid()`, and a
  session updates only the columns the app writes, never the maker, the
  account or a webhook's secret.
- `recycle_excluded_among`, `team_activity_start_check`,
  `acknowledge_insight_attention` and `dismiss_tag_suggestion` answer only
  for a customer or chat the caller can see.
- The rate card tables need a live staff membership
  (`current_account_id()`); `filter_contacts_by_tags` is not executable by
  `anon`.

## Text patterns

One message must never hold the server: patterns that read outside text stay linear (`src/lib/text/linear.ts`).
`src/lib/text/linear.test.ts` times them at 65,536 characters in CI; text that is only analysed goes through `analysisText` (8,000).
Before merging a new regex run `node scripts/redos-check.mjs` (it fetches `recheck` with npx); an exception needs a reason in its list.
