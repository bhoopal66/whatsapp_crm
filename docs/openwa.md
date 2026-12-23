# OpenWA numbers

OpenWA is a third way to connect a WhatsApp number, next to Whapi and the
Meta Cloud API. It is [OpenWA](https://github.com/rmyndharis/OpenWA), an
open-source, self-hosted gateway that you run on your own server.

Like Whapi it is a **linked device**: the number stays in the WhatsApp app
on a phone, and the gateway is one of its linked devices. So it behaves
like a Whapi number in the app (no 24-hour window, templates are rendered
and sent as ordinary messages) and it carries the same risk: WhatsApp can
restrict a number it believes is automated. Use a number you can afford to
lose, warm it up, and don't cold-message strangers in bulk.

## What works, and what doesn't (yet)

|                                                                           | OpenWA number                                                                                                                |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Inbox replies, automations, flows, AI replies, broadcasts, the public API | yes                                                                                                                          |
| Text, images, video, documents, audio and voice notes, reactions          | yes                                                                                                                          |
| Templates                                                                 | rendered locally and sent as an ordinary message                                                                             |
| Buttons and lists                                                         | sent as **numbered text**: the engine cannot send interactive messages, so a reply arrives as text ("1", "2", or the option) |
| Delivery and read receipts                                                | yes                                                                                                                          |
| Customer profile pictures                                                 | yes                                                                                                                          |
| Connection alerts (`channel_disconnected` / `channel_reconnected`)        | yes, from the health sweep                                                                                                   |
| Safety Meter                                                              | no (Whapi only)                                                                                                              |
| WhatsApp groups (`/groups`)                                               | company numbers (migration 208), see `whatsapp-groups.md`                                                                    |
| Submission groups                                                         | company numbers, in turn with the other phones (migration 476), see `submission-groups.md`                                   |
| Team activity limits and the composer warning                             | yes, counted like Whapi numbers (migration 145)                                                                              |

A flow waiting on a menu maps the typed answer back to its option: the
number (Arabic-Indic digits and "option 2" included) or the option's
exact title, whether or not Smart insights is on. Looser answers ("the
second one") still need the meaning switch in Settings → Smart
insights. A menu sent by an automation or the journey bot is not mapped
back: its replies arrive as plain text.

The gateway fetches a media link from this server, so the app refuses
to hand it one that is not https or resolves to a loopback, private,
link-local or CGNAT address (our own public storage links excepted);
the send fails like any rejected attachment. OpenWA's own media guard
(always on) remains the layer against DNS rebinding and redirects; it
skips the hosts listed in its `SSRF_ALLOWED_HOSTS`, so never add an
internal host there beyond what the gateway itself needs.

## Running OpenWA

Run it as its own service beside the app, never inside it, so a WhatsApp
breakage or an OpenWA restart cannot take the CRM down. The reference
setup (Docker):

- Image `ghcr.io/rmyndharis/openwa:<release>`, engine `whatsapp-web.js`
  (it drives a real browser, the lower-risk engine; about 300–500 MB of
  RAM per number).
- Bind it to `127.0.0.1` only. Nothing on the internet needs to reach it:
  the app calls it locally, and it calls the app locally.
- Disable upstream's Docker-socket proxy unless you use OpenWA's built-in
  datastore orchestration; it makes the container root-equivalent on the
  host.
- Set `RESOLVE_LID_TO_PHONE=true`. WhatsApp increasingly identifies
  senders by a privacy id (`…@lid`); with this the gateway adds the
  sender's phone number, which is what the CRM files a contact under. A
  message whose sender cannot be resolved to a phone is dropped, never
  guessed.
- Allow the app's host for webhooks: `SSRF_ALLOWED_HOSTS=host.docker.internal`
  with `extra_hosts: host.docker.internal:host-gateway` on the container.
- Optional: `SEND_PACING_ENABLED=true`, a per-number daily allowance that
  grows with the number's age in OpenWA, plus a cap on first messages to
  new chats. A refused send shows in the CRM as "OpenWA's sending limits
  for this number have been reached". The setting covers every number on
  the gateway, and the allowance counts from when the number was linked to
  OpenWA, not from the number's real age: a staff member's personal number
  (an old account, freshly scanned) gets 20 messages on its first day.
  With personal numbers, leave it off: company numbers stay protected by
  the CRM's own Team activity restrictions, which never apply to personal
  numbers. Otherwise give established numbers a more generous
  `SEND_PACING_WARMUP_SCHEDULE`.
- Keep OpenWA's built-in MCP server **off** (`MCP_ENABLED=false`, the
  default). It lets an AI agent act on the WhatsApp session directly,
  sending included, so anything that can reach it bypasses the CRM: no
  routing, consent, limits or `messages` row. Inbound WhatsApp text an
  agent reads there can prompt-inject it into sending.

**Keep at least 10 GB of disk free.** Each number on the gateway is a
Chrome profile, and WhatsApp Web keeps the phone's link (its keys) in
that profile's site storage. Chrome deletes a site's storage when the
disk that holds the profile has less than 2 GB free (10% of the disk when
it is smaller than 20 GB): its quota code calls the line
`should_remain_available`. A site is spared only once Chrome has granted
it persistent storage, which a newly linked number does not have for
days or weeks. Nothing is logged when it happens and the number keeps
working from memory, so the damage shows later: at WhatsApp Web's next
page reload (about once a day), or at the next gateway restart, the
session finds its keys gone, the gateway reports `LOGOUT`, and the phone
has to be scanned again.

On 4–7 December 2026 this logged a linked number out six times in four
days (five numbers, one of them twice), on a 39 GB disk that test builds
kept filling. Each time followed readings under 2 GB free: once an hour
after a single dip to 1.7 GB, three found logged out together at a
scheduled gateway restart after a day under the line, once after a single
dip to 1.4 GB, and once minutes after a reading of 1.7 GB. In the six
days before, with the disk above the line apart from five isolated
readings, no number was logged out. The seven numbers still linked on
8 December all had persistent storage (`durable_storage` in the
profile's `Preferences`). The cause was read from Chrome's source and
fits every case. It was then reproduced in a lab (8 December 2026): a
throwaway Chrome from the gateway's image, showing WhatsApp Web's
sign-in page from a 3 GB disk, lost all of that page's stored data
within two minutes of free space falling 5 MB under the line, in four
profiles of four. A fifth profile that carried the `durable_storage`
grant kept everything for the eleven minutes its disk stayed under the
line. It was not reproduced with a linked phone. So:

- Warn well above the line. The reference server warns under 10 GB free
  and removes re-creatable files then (a check every ten minutes).
- Whatever fills the disk on purpose (a build, a database copy for a
  rehearsal) stops itself at 6 GB free.
- Do not restart the gateway on a schedule. A restart does no harm to a
  number whose storage is whole, but it is the moment every damaged one
  is logged out at once, and it interrupts all numbers for a minute.
- An unlink that follows a low-disk warning is this, not WhatsApp
  banning the number: scan again once the disk has room.

**Terms of Service and ban risk.** WhatsApp's Terms of Service prohibit
unofficial automated access, and WhatsApp can ban a number used through
unofficial automation at any time and without notice. That applies to
every number on OpenWA, not only a new one: treat each as one you can
lose.

**Idempotency-Key.** Every send carries an `Idempotency-Key` header: the
public API's own `Idempotency-Key` (per API key) where the caller gave
one, otherwise one minted per send. A retry with the same key is answered
with the first send's result instead of reaching the customer again. A
409 `IDEMPOTENCY_KEY_IN_PROGRESS` / `IDEMPOTENCY_OUTCOME_UNKNOWN` is
treated like a timeout (it may have gone out, and is not offered for a
retry), and a 422 `IDEMPOTENCY_KEY_REUSED` as already sent.

### Updates

Follow OpenWA's **published releases**, not its main branch. A WhatsApp
update can break the gateway until upstream ships a fix (one in September
2026 stopped media sends for about six days), so keep a Whapi or Meta
number to route bot surfaces to while an OpenWA number is down.

The reference server runs **0.39.2** since 16 December 2026 (before:
0.32.1). Every call the CRM makes gives the same answers on both, errors
included. For any gateway that moves past 0.36:

- **Copy the data volume first** (the gateway stopped, or copied again
  after the stop). 0.37 and later change the saved logins and the database
  in ways an older version cannot read, so going back without that copy
  logs every number out. Chrome's `Cache`, `Code Cache` and
  `component_crx_cache` folders can be left out: a third of the data.
- **Give `/tmp` room.** Since 0.38.0 the compose file caps the
  container's `/tmp` at 512 MB, and every number's Chrome keeps its shared
  memory there. With more than a few numbers raise it in the override file
  (`tmpfs: !override` with `- /tmp:rw,noexec,nosuid,size=8g`).
- Every number reconnects when the new version starts. With most of the
  copy made while the old version still ran, ours answered again 68
  seconds after the stop, and all 13 numbers were back two and a half
  minutes after it, none with a new scan. The CRM warns about a number
  only once it has been down for more than four minutes.

## Connecting the app

Server environment (read at request time):

| Variable                  | Default                            |                                                                                                                                  |
| ------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `OPENWA_URL`              | `http://127.0.0.1:2785`            | where the app reaches OpenWA                                                                                                     |
| `OPENWA_API_KEY`          | —                                  | an OpenWA **admin** key; used only to add and remove numbers and their sessions. Unset: Settings says OpenWA is not set up and nothing else changes |
| `OPENWA_WEBHOOK_BASE_URL` | `http://host.docker.internal:3000` | the app's address as OpenWA sees it                                                                                              |

Then in **Settings → WhatsApp → Numbers**, an admin picks _Link a number_
→ _Scan a QR code_, names the number and scans the code with the phone
(WhatsApp → Linked devices → Link a device).

Adding a number:

1. creates an OpenWA session;
2. mints an **operator** key limited to that session, which is the only
   key the app sends with (the admin key never leaves the server's
   environment);
3. registers a webhook to `/api/whatsapp/openwa/webhook` with a fresh
   secret;
4. starts the session and shows its QR code until the phone is linked.

When no code comes within 15 seconds, the session is removed and steps 1
to 4 run again with a new one (see **When no code appears** below).

The dialog gives up after 5 minutes without a link. Closing it then (or
closing it while it is still waiting) asks OpenWA once more first: a
phone that linked late keeps its number, connected; otherwise the
unfinished session is removed.

The first link is not announced. A new number is stored as not
connected while its QR waits, and its first `ready` (seen by the dialog
or by the 5-minute health sweep, whichever comes first) only stamps it
connected. After that, status changes, and the `channel_disconnected` /
`channel_reconnected` alerts, come from the health sweep. A number that
was scanned again does not wait for it: when a status read (the
dialog's, or the Settings list's live check) finds a number ready that is
stored as not connected, the sweep's check of that one number runs at
once. No other live check writes the status.

**Scan again.** A phone can be logged out while the number stays in
the CRM: WhatsApp drops the linked device, or the gateway restarted a
session whose saved login was lost (a browser killed under memory
pressure, or Chrome deleting it on a nearly full disk: see **Keep at
least 10 GB of disk free** above). OpenWA then keeps the session waiting
with a fresh QR, and
Settings → WhatsApp → Numbers shows the number as not linked, since
when, with a **Scan the QR code** button (people with their own number get
a **Scan again** button in Settings → My WhatsApp; both do the same). It
shows that session's QR; whoever holds the phone scans
it from WhatsApp → Linked devices, and the number comes back with its
chats and access list unchanged. Scan again never creates or deletes a
number: closing it only stops showing the code. A status read that gets
no answer from the gateway is shown as unknown, never as logged out.

**A fresh code, and no browser left waiting.** After WhatsApp logs a
phone out, OpenWA starts the session again by itself and shows a new QR
about every 35 seconds for as long as nobody scans: in December 2026
three numbers did that for 54 hours, a browser each, until the gateway
was restarted. A code from a session that has waited is also likely to
fail: three scans of codes from sessions that had waited 13 minutes,
54 hours and 71 hours ended in an immediate logout, while ten scans of
codes from sessions under three minutes old all linked. So the CRM does
two things:

- **Scan again** stops a session that is already showing a code and
  holds no phone, unless the CRM itself started it in the last three
  minutes, and starts it again. The code on screen always comes from a
  browser just launched. Two people pressing at the same moment restart
  it once.
- Every five minutes the health sweep asks the gateway which sessions
  are waiting for a scan (no phone, and showing a code or starting).
  One that has waited ten minutes, belongs to a number that was linked
  before, and for which nobody pressed Scan again in those ten minutes
  is stopped (`POST /stop`): its browser closes and OpenWA stops
  retrying. That covers a number whose start keeps failing too. The
  number stays in the CRM as logged out, and Scan again starts it. The
  sweep reads the session once more just before it stops it, never stops
  one that holds a phone or is linking, and stops at most three in one
  run.

**When no code appears: WhatsApp's new login page.** WhatsApp sends part
of the browsers that have no phone linked to a new login page
(`web.whatsapp.com/login/`). OpenWA 0.33.0 and later read it: on 0.39.2
ten new sessions of ten showed their code at the first try, within 4
seconds (16 December 2026). The engine in OpenWA up to 0.32 cannot: the
start hangs for two minutes and ends with `auth timeout` in OpenWA's log.
The same day 10 of 36 new browsers got that page. Which page a browser
gets is settled on its first visit, by a cookie (`wa_ul`) in the
session's browser folder, so there a session that hung once hangs at
every start; stopping it or logging it out does not help. Only a new
session does, so that is what the CRM opens by itself, on any version,
whenever a start shows nothing:

- A start gets 15 seconds (one that works shows its code within 12).
  Then a new session takes its place, about five within 80 seconds, and
  the window says that it can take a while. The sessions that came to
  nothing are removed from the gateway; should it refuse, the window says
  that part of a try may be left there. Every step has a time limit, so
  the window has its answer within 95 seconds, also from a gateway that
  is slow or stuck (Cloudflare drops a request after 100).
- A start that OpenWA itself reports as failed (`Internal server error`:
  its browser could not open WhatsApp's page) gets a new session too, at
  most three times. If it goes on, the reason is in OpenWA's own log.
- **Scan again** does the same: the new session takes the old one's
  place under the same number, so its chats and its access list are
  untouched, and the old session is removed after that.
- A session that holds a phone is never replaced, because it also holds
  the login. Nor is the session of a number the CRM still shows as
  connected, or whose phone number it never learned: it may hold one.
  Should such a number show no code at all, and its phone no
  longer list the CRM under Linked devices: with the number not running,
  move its folder `sessions/session-<session id>` out of OpenWA's data
  volume and press Scan again. OpenWA then builds a new one.

If the window says that WhatsApp showed no code although the CRM tried
several times, and a later try ends the same way: on a gateway older than
0.33.0, WhatsApp is sending nearly every new browser to that page, and
the gateway needs its update (above; it restarts every number). On a
newer one the reason is in OpenWA's own log, and WhatsApp may have
changed its page again: look for a newer release.

Disconnecting logs the session out, deletes it and revokes its key. The
number is removed from the CRM even when OpenWA cannot be reached (or
`OPENWA_API_KEY` is unset), but then the session may still be running
with a working key: Settings says so, and it has to be removed from the
OpenWA dashboard by hand.

**Abandoned connects.** A connect left unlinked (a tab closed while the
QR was showing) would keep a headless browser running on the gateway.
The health sweep removes OpenWA numbers that were never connected and
were added more than 30 minutes ago: it logs the session out, deletes it
and revokes its keys with the admin key, and deletes the row only once
all of that succeeded, so nothing is left orphaned (otherwise the next
sweep retries). A number that was ever connected is never touched, and
the step is skipped while `OPENWA_API_KEY` is unset.

## How it is stored

One `whatsapp_config` row per number (migration 144 added the provider):

| column            | `provider='openwa'`                         |
| ----------------- | ------------------------------------------- |
| `phone_number_id` | OpenWA session id                           |
| `access_token`    | the session-scoped operator key (encrypted) |
| `verify_token`    | the webhook HMAC secret (encrypted)         |
| `waba_id`         | connected phone number (display)            |
| `app_secret`      | unused                                      |

## Inbound webhook

`POST /api/whatsapp/openwa/webhook` authenticates like the Meta webhook:
the body's `sessionId` selects the row (an indexed lookup), and the
`X-OpenWA-Signature: sha256=<hex>` HMAC over the **raw body**, keyed on
that row's secret, proves it. Verification fails closed. An unknown
session is answered 200 and logged (so OpenWA stops retrying a number
that was removed); a failed lookup is answered 503 so OpenWA redelivers.
OpenWA offers an event five times within 75 seconds and then drops it, so the
CRM should be back from a restart sooner than that. Numbers linked by an
earlier version had three attempts in 15 seconds; the CRM raises them itself
within five minutes of its first start.
After that it is the same edge screen, replay claim and inbound pipeline
as the other two providers.

One-to-one chats are processed, and the groups the CRM keeps
(`whatsapp-groups.md`, `submission-groups.md`). Status, channel and
broadcast traffic is dropped, and so are a company number's own sends to
somebody's chat.

What arrived while a number was not linked is not delivered to the webhook
later. The CRM reads it from the phone's chats once the number is back; see
"Messages that came while a number was down" in `docs/whapi.md`.

## The number for automatic messages (migration 443)

One more OpenWA number per workspace can be linked in Settings → AI &
automation → **Staff alerts**, for the automatic messages to staff and
nothing else (`docs/staff-alerts.md`). It is a row of its own with
`automation_only`; it never shows among the numbers above, and what
arrives on it is dropped. The connection sweep and the notifications to
admins work as for any company number.

## Personal numbers (migration 190)

An admin can let chosen staff connect their **own** WhatsApp through
OpenWA. The permission is granted per person in Settings -> Members
(the phone icon, "Allow own WhatsApp"); it covers live owners, admins,
team leaders and agents, never viewers or bank guests.

- **Connecting.** The person opens Settings, chooses Connect my
  WhatsApp and scans the QR code. One personal number per person per
  workspace.
- **Separate personal chats (migration 191).** Each person's own
  WhatsApp has its own chats, one per contact, apart from the company
  chat with the same contact. They are visible to that person, their
  team leader and admins; company chats with the same contact are
  untouched. Bots, flows, automations and the public API never see
  personal chats. "Message from my WhatsApp" on the contact page starts
  one (or continues it) from the person's own number. The customer page
  lists the personal chats you may see as small links.
- **History import.** On first link, all one-to-one chats are imported
  once, as far back as the phone allows. The text comes first; then, for
  the newest 100 messages of each chat, the photos, videos, documents and
  voice notes are fetched and stored like any received file. Older files
  stay as a label such as "[photo]": WhatsApp Web hands out the files of
  the newest messages only. A number that is disconnected gets its files
  once it is connected again.
- **Sent from the phone.** Messages the person types on their phone
  appear in the chat, and so do the files they send from it (photo,
  video, document, voice note, sticker, location). Only when the file
  cannot be fetched is a label such as "[voice note]" shown instead.
- **Who can send.** Only an admin, the owner of the number, or a team
  leader of the owner.
- **No bots.** A personal number runs no flows, automations, AI
  replies or journeys, and is never used for broadcasts.
- **Never shared.** It is never the primary number, never a route
  target and never allocated to anyone else.
- **Revoking.** Removing the permission is refused while the person
  still has a number connected: they, or an admin, disconnect it first.
- **Leaving.** A removed or deactivated person's number keeps running
  until an admin deletes it.
