# WhatsApp via Whapi.Cloud

Taamul Connect talks to WhatsApp through a [Whapi.Cloud](https://whapi.cloud)
channel. A channel is a WhatsApp account paired to the gateway the same
way WhatsApp Web pairs to your phone — you scan a QR code once, and the
gateway exposes that number over a REST API.

## Why this instead of the Meta Cloud API

Earlier versions of Taamul Connect used Meta's official Cloud API. Both work; they
fail in very different places.

| | Meta Cloud API | Whapi.Cloud |
|---|---|---|
| Onboarding | Business Manager, app review, verified business | Scan a QR code |
| Credentials | phone number id + access token + WABA id + 2FA PIN | one channel token |
| Free-form replies | only inside a 24-hour service window | always |
| Templates | submitted to Meta, reviewed, approved/rejected | local, usable immediately |
| Webhook auth | HMAC-SHA256 over the body | shared secret in the callback URL |
| Number | a dedicated business number | any number, including one already on a phone |

The trade-off is real and worth stating plainly: a Whapi channel is an
ordinary WhatsApp account, so it is bound by ordinary WhatsApp
anti-spam enforcement. You do not get Meta's business-messaging
guarantees, and blasting unsolicited messages is what gets a number
banned. Meta's approval friction buys deliverability assurances; this
setup trades those for being able to start in five minutes.

> **You can have both.** Taamul Connect supports connecting a Meta Cloud API
> number *alongside* a Whapi channel, and choosing per task which one
> sends — typically campaigns and automations on the Cloud API number,
> conversations on Whapi. It has to be a second phone number, because
> registering a number on the Cloud API removes it from the WhatsApp
> app. See [meta-cloud-api.md](meta-cloud-api.md).

## Setup

### 1. Create a channel

Sign up at [panel.whapi.cloud](https://panel.whapi.cloud) and create a
channel. Open it and scan the QR code from your phone
(**WhatsApp → Linked devices → Link a device**). The channel's status
becomes `AUTH` once pairing succeeds.

### 2. Give the app a public HTTPS URL

**Whapi refuses to deliver webhooks to anything but HTTPS**, and it has
to be able to reach your deployment from the internet. Set
`NEXT_PUBLIC_SITE_URL` to that address:

```bash
NEXT_PUBLIC_SITE_URL=https://crm.example.com
```

If the machine isn't directly reachable, put a tunnel in front of it:

```bash
cloudflared tunnel --protocol http2 --url http://localhost:3000
ngrok http 3000
```

`--protocol http2` is worth defaulting to. cloudflared prefers QUIC over
UDP/7844, which many consumer and mobile networks drop; the symptom is a
tunnel that registers one connection, flaps with *"control stream
encountered a failure"*, and then stops resolving in DNS entirely once
Cloudflare deregisters the hostname. HTTP/2 rides ordinary TCP/443.
`cloudflared`'s startup precheck reports which transport it recommends.

`NEXT_PUBLIC_*` variables are inlined at build time, so **change this
before `npm run build`** — editing it afterwards has no effect until you
rebuild.

> A quick Cloudflare tunnel gets a new hostname every restart. When it
> changes, update `NEXT_PUBLIC_SITE_URL`, rebuild, and press **Save &
> connect** again in Settings to re-register the callback. A named
> tunnel (or your own domain) avoids this.

### 3. Paste the token

In the app: **Settings → WhatsApp → Numbers → Link a number → Through Whapi**.
Paste the channel token and click **Connect number**. That single action:

1. verifies the token against `GET /health`,
2. mints a webhook secret (64 random hex chars) and encrypts it,
3. registers `https://<your-host>/api/whatsapp/webhook?secret=…` on the
   channel via `PATCH /settings`, with auto-download enabled,
4. stores the encrypted channel token.

### 4. Confirm inbound delivery

Message the connected number **from a different phone** — Whapi does not
fire webhooks for a message you send to yourself. It should appear in
the Inbox within a few seconds.

## Several numbers

An account can connect more than one Whapi channel, and each channel is
its own WhatsApp number (migration 060). Admins manage them in
**Settings → WhatsApp → Numbers**. The page says first how many company
numbers work, then lists what is wrong with a button that puts it right
(link the phone again, renew the Whapi subscription, enter a token
again), then today's messages and new chats. Below that is every number,
whatever connects it; a click opens the number's own page:

- **Is it working?** Linked to WhatsApp and since when (migration 464),
  whether customers' messages arrive, and whether another app also gets
  them. **Check now** asks the gateway at once.
- **Today.** Messages in and out, and the new chats started against the
  number's daily limit (`docs/team-activity.md`).
- **What goes out from it.** Its jobs from **Sending rules**
  ([below](#choosing-what-each-number-sends)).
- **Connection settings** (Whapi and Meta). The token, the callback
  secret, where customers' messages are delivered, and copies of
  customers' files.
- **Link a number** (on the list). A channel created at panel.whapi.cloud
  gets its own callback secret and webhook, registered exactly as in step
  3. It can only be connected once, whether on this account or on any
  other.
- **Name.** Shown in the inbox, the sending rules and here.
- **Note.** Your own words on a number, such as which phone it is on (up to
  200 characters). It shows under the number in the list, on its own page
  and on the number for automatic messages, to superadmins and admins only.
- **Default number.** While the phones share new chats
  ([below](#new-chats-are-shared-evenly)) there is none. **Make default**
  ends the sharing: that number then sends every kind of message that has no
  number of its own.
- **Who can use it** (**Choose people**) allocates members to the number:
  - *Everyone*: the number is shared, which is the pre-060
    behaviour. Agents see only the chats they own or are assigned.
  - *People allocated*: they may send from that number, and a new chat
    they start goes out on it. Allocation grants no visibility
    (migration 072): they still see only the chats they own or are
    assigned (team leaders also their team's), on any number. Before
    072 an allocated person saw every chat on the number.
    Personal numbers (migration 190, `docs/openwa.md`) are the one exception:
    their chats are visible to the number's owner and their leader through
    the chat's `channel_id`, whoever owns the contact.
  - *Teams allocated* (Settings → Teams shows it read-only, migration
    071): everyone in the team and its leader get the
    number exactly as if ticked one by one. Joining the team grants it,
    and leaving removes it. Someone also ticked by name keeps the number
    after leaving the team or after the team is unticked; the two kinds
    of allocation add together. A number that was given to chosen people
    or teams stays limited when nobody is left on it: only superadmins and
    admins can use it then (migration 314), and the page says so.
  - Admins and owners see every chat on every number regardless.

Staff's own numbers and the one number for automatic messages are not
mixed with these. The first are in a closed part below the list (whether
each is linked, and Remove); the second is one line that leads to
**Settings → Staff alerts**, where it is managed.

### Choosing what each number sends

**Settings → WhatsApp → Sending rules** (until December 2026 called
Routing) says who sends everything without a number of its own (all linked
phones, or one default number) and, per kind of message, another number
if you want: new chats from the CRM, broadcasts, automations, flows and
the public API. Which number AI replies go out from is shown there and
chosen in AI Agents → Auto-reply. A chosen number that is down is marked,
with the number that takes over until it is back. **Number protection**
(`docs/meta-cloud-api.md`) is at the bottom of the same page.

### New chats are shared evenly

WhatsApp blocks the phone that starts the most chats, so since migration 466
the linked company phones share them (Sending rules → **All linked phones,
shared evenly**, the default):

- Each new chat goes out from the phone that started the fewest. The count
  is that of the day, and starts again when a phone comes back, so it is not
  given all the missed ones at once. A phone at its daily limit
  (`docs/team-activity.md`) is asked last, one that is down never.
- A person's new chats go out only from numbers that person may use: their
  own and those open to everyone, in turn.
- A number limited to certain people gets their new chats and nothing else. No
  campaign, automation or API message without a number of its own goes out
  from it, unless it is the default number. Open it to everyone to have it
  share all of the work.
- A campaign without a number of its own is divided over the phones. A
  customer who has a chat gets it from the number of that chat, unless the
  message would start that chat anew and the number may start no more that
  day: then from another one. On each phone a campaign uses at most half of
  the new chats of the day (while the daily limit is switched on), so that
  staff can still start chats. When one phone fails, the others finish it.
- The WhatsApp groups of submissions are made by the phones one after another,
  also by one limited to certain people, and all at the same pace
  (`docs/submission-groups.md`).
- Automations, flows and the public API share the phones in the same way for
  somebody who has no chat yet.
- Not in it: the official number, personal numbers, the number for automatic
  messages and the numbers of HR recruiters.
- A chat stays on its number, and a WhatsApp group too.
- A kind of message with a number of its own in Sending rules goes out from
  that number, as before.

A token that no longer decrypts (a rotated `ENCRYPTION_KEY`) is fixed by
pasting it again in the number's **Connection settings**. That keeps the
number's name, its people and its chat history. Removing the number and
linking it again would lose who can use it.

Which number a chat is "on" is `conversations.channel_id`: the number
the customer last wrote to, or for a chat an agent started, the number
it was started from. A chat without one, such as a chat an automation
started, is on the number its last message went out from. A customer who writes to a different number moves
the chat to that number's people. Conversations stay one per contact.

Which number sends:

| Send | Number |
|---|---|
| Agent reply, public API reply | the number the customer last wrote to |
| Agent's first message to a new contact | the one with the fewest new chats of the phones the agent may use; a number for new chats in Sending rules comes first, also in New chat and on the customer page |
| Flow, automation in a chat | the chat's own phone number (Whapi or OpenWA), unless the task is routed to Meta |
| AI reply in a chat | the number the customer wrote to; with *Reply on: Only on* that number and no other |
| Broadcast, scheduled automation | its own number in Sending rules, else the linked phones share it |

### Switching a chat's sending number

Every chat has a **Sending from** bar at the top, with the number it sends
from and a **Change number** button (migration 061):

- **Automatic** is the default for every chat, existing ones included.
  Replies go out on the number the customer last wrote to.
- **A number**: everything in this chat goes out from it (agent
  replies, API replies, and bots answering in the chat) until someone
  switches again. The picker offers only the numbers you may use: all
  of them for admins, otherwise your allocated numbers plus shared
  ones. The database refuses anything else.
- Every switch leaves a note in the thread saying who switched it and
  when. The note is never sent to the customer.
- While a chat is pinned, a customer answering on the new number does
  not move the chat to that number's team. The pinned number's people
  can see the chat too.
- Pinning to the **Meta** number follows Meta's rules: free-form
  replies only work within 24 hours of the customer's last message *to
  that number*. Outside that window, send a template.
- A reply quoting a message that another number carried is sent
  without the WhatsApp quote, because message ids belong to the gateway
  that carried them. The CRM thread still shows the quote.
- The Contact screen's *Send message* (a Whapi or OpenWA number) ignores
  a pin to a Meta number, unless no such number is connected at all.
  Compass notifications always go out on the Meta number.
- A reaction always goes out through the number that carried the
  message being reacted to.
- **AI auto-reply** answers on the number the customer wrote to, whichever
  it is (Settings → AI Agents → Auto-reply → *Reply on: Every number*, the
  default since migration 467), except in a chat a person pinned to another
  number. With *Only on* it answers on that number, and the chats on your
  other numbers are left to people.

Only admins can move a chat to another number. The database refuses
the change for everyone else (`conversations_channel_guard`), because
moving a chat shares it with that number's people. Disconnecting a
number keeps its chat history: `channel_id` becomes NULL, and those
chats fall back to owner/assignee visibility.

### While a number is disconnected

New work goes out from another number. A chat that has begun stays on its
number, and the CRM asks before it moves.

| What | While its number is disconnected |
|---|---|
| A new chat, from any screen | starts from another connected number the person may use, their own first |
| An automation, flow or the public API writing to somebody new; a campaign that is starting, or that you resume | goes out from another connected company number |
| A campaign that is running | stops, and goes on by itself when its number is back. *Resume* continues it from another number |
| Automatic messages to your staff | `docs/staff-alerts.md` |
| A submission group being created | is made by the next connected phone |
| A reply in an ongoing chat | is not sent. The CRM asks: *Switch and send* from one of the numbers you may use, or *Not now*. The message stays in the chat with *Retry* |
| The rating request and the HR messages in an ongoing chat | wait for the chat's own number |
| A WhatsApp group | nothing can be sent in it until its number is back: only a number that is in the group can write there. Compass updates for that customer go to them directly (`docs/compass.md`) |

- The other number is a Whapi or OpenWA company number. A personal number
  never stands in, and nothing stands in for the Meta number.
- Only people who are allocated to the other number, or a shared one, get
  it offered. Keep two numbers open to everyone who writes to customers.
- Messages customers write to a disconnected number arrive when it is
  linked again.

## How to read the two status banners

Settings shows two independent banners, because these fail
independently and the combination is the confusing case:

- **Channel connected** — the token is valid and the channel is paired
  (`GET /health` reports `AUTH`). Governs *outbound*.
- **Receiving inbound events** — our callback URL is registered on the
  channel. Governs *inbound*.

A healthy channel whose callback points at a dead tunnel URL sends
perfectly and receives nothing. That is what the second banner is for.

## Channel health monitor

A Whapi channel is a linked device, and the phone behind it can drop
the link — a logout, a reinstall, *Log out from all devices*, a phone
left offline too long — while the channel token stays valid. From then
on no messages arrive and every reply fails, and the banners above only
say so while someone has Settings open.

`GET /api/whatsapp/health/cron` (migration 065) closes that gap. Each
tick it probes every Whapi number's `GET /health` (with `wakeup=false`,
so a channel you stopped on purpose stays stopped, and a 5-second
timeout) and updates `whatsapp_config.status`:

| Probe says | Status |
|---|---|
| `AUTH` | `connected` |
| `QR` (logged out), `ERROR` | `disconnected` |
| `401`/`403`/`404` (token revoked, channel deleted), `402` (subscription lapsed) | `disconnected` |
| `LAUNCH`, `INIT`, `NOT_INIT`, anything else, a `5xx` or a timeout | unchanged |

The unchanged row matters: a channel passes through `LAUNCH`/`INIT`
while it starts or syncs after a re-pair, and a Whapi-side blip is not
the number's fault, so neither pages anyone. **Save & connect** writes
the status by the same table, so saving a token while the channel is
still starting keeps the status the number already had rather than
marking it down (and earning a false *connected again* alert later).

`ERROR`, or `LAUNCH` / `INIT` for more than a minute, means that Whapi
itself cannot get the channel running. It shows no QR code then, so a new
scan is not possible, and the phone may still be linked: only Whapi's
support can restart the channel. Settings → WhatsApp → Numbers shows such a
number as **Not starting**. **Ask Whapi support** there has the message to
send them, with the channel ID, the state, the reason Whapi names (for
example `bad proxy`) and since when. The same holds while Whapi gives no
state at all for a number that is down. The log has each answer once until
the number is back: `[channel-health] <id>: still down (ERROR (bad proxy))`.

`ERROR` with the reason `banned` is different: WhatsApp itself has blocked the
number. No scan and no support of Whapi lifts that. Settings → WhatsApp →
Numbers shows the number as **Blocked by WhatsApp**, and **Get it unblocked**
has the steps: open WhatsApp on the phone and tap **Request review** there.
WhatsApp answers most requests within 24 hours. A block with a waiting time
ends by itself; one with neither is final. If WhatsApp opens as usual on the
phone, Whapi is wrong: the same window has a message for its support. Whapi
goes on trying to start such a channel, so in between it answers `LAUNCH`,
`INIT` or nothing. The CRM keeps "blocked" until Whapi gives another clear
answer (`AUTH`, `QR`, or `ERROR` for another reason) or the number's token is
saved again. This is in memory only: after a restart of the app the number
may show as **Not starting** until Whapi says `banned` again, usually at the
next check, every five minutes.

On each change of status, every owner and admin of the account gets a
notification (**Notifications**) naming the number, what has to be done,
and who does it. A flapping session produces one *down* and one *back*
alert per flap, never one per tick. Meta numbers are not probed: a Cloud
API number has no session to lose.

The same probe also reports which phone is paired. When a channel is
re-paired to a different handset, the tick (and opening Settings →
WhatsApp → Numbers) stores the new number. The inbox number picker, the
conversation list and the alerts read that stored number, so they
follow the new phone within one tick and never keep showing the old
one. A name you typed for the number stays. A default
`WhatsApp <number>` label is renamed along with the number.

A *disconnected* change is only kept once its alert is saved. If the
alert cannot be stored — a database error, or a build running before
migration 065 is applied — the status is put back and the number is
counted as failed, so the next tick sees the same change and alerts
again; the server log says so (`[channel-health] … the alert was not
saved`) on every tick until it succeeds. A *connected again* change is
kept even when its notice cannot be saved, so a number that works is
never held at disconnected.

Schedule it like the other crons — every 5 minutes is plenty. Keep the
secret out of the crontab: cron copies each command line into the system
log, and the process list shows it. Put the header in a file only root can
read (`install -m 600 /dev/null /etc/wacrm-cron.header`, then one line,
`x-cron-secret: <AUTOMATION_CRON_SECRET>`), and let curl read it:

```bash
*/5 * * * * curl -sS -o /dev/null -H @/etc/wacrm-cron.header http://localhost:3000/api/whatsapp/health/cron
```

Until that line exists, `/api/automations/cron` runs the same sweep
itself, at most once every 5 minutes per server process, so an install
that already pings the automation cron is covered.

## Groups

The CRM can create and manage WhatsApp groups on a Whapi number
(`src/lib/whatsapp/groups.ts`, over the client in `whapi-api.ts`).
Groups are Whapi-only: a Meta number answers `GroupsUnsupportedError`.

**Endpoints used:** `GET/POST /groups`, `GET/PUT/PATCH/DELETE
/groups/{id}` (read with resync, edit name and description, change a
setting, leave), `GET/DELETE /groups/{id}/invite` (invite code, revoke),
`POST/DELETE /groups/{id}/participants`, `PATCH/DELETE
/groups/{id}/admins` (promote, demote), `GET/PUT/DELETE
/groups/{id}/icon`, `GET/POST/DELETE /groups/{id}/applications` (join
requests), `GET/POST /groups/invite/{code}` (preview, join by invite)
and `PUT /groups` (send an invite). Group messages go out through the
ordinary send endpoints with the group id as the recipient.

**Webhook events subscribed** (`REQUIRED_WEBHOOK_EVENTS`, written by
Connect and by every re-register): `groups.post` (the number joined or
created a group), `groups.put` (participant `add`, `remove`, `promote`,
`demote`, or a join `request`) and `groups.patch` (name, description or
setting changes). `whapi-group-events.ts` turns them into neutral
events and skips anything malformed or unknown. A member changing
phone number arrives as an `add`; Whapi cannot yet tell the two apart.
Numbers connected before this change pick the events up on the next
Reconnect, which re-registers the webhook.

**Pacing.** Whapi publishes no figures; WhatsApp's anti-spam rules
refuse some adds (a person's privacy setting) and mass-adding is what
restricts a number. `GROUP_ADD_POLICY` is this CRM's own conservative
choice: **5 people per call, a 3 second pause between calls, at most 50
per operation**. Anyone past the ceiling, or whom WhatsApp refuses to
add, is offered the group's invite link instead.

**Inbox.** Group traffic stays out of the inbox pipeline: the
normaliser still drops group chats, so a group never creates a contact
or conversation and never reaches flows, journeys, automations, the AI
or outbound webhooks.

**What the webhook stores** (`src/lib/groups/inbound.ts`, service role,
confined to the number the callback secret resolved):

- *Group messages* (`@g.us` chats) of a group this number already has
  a `whatsapp_groups` row for go into `whatsapp_group_messages`, once
  per (group, message id) — a redelivery inserts nothing. Text, type,
  sender digits (or `<id>@lid`), sender name and WhatsApp's timestamp
  are kept; `from_me` is stored as `out`. Media keeps the gateway's id,
  link, MIME type and filename in `media` — the bytes are not mirrored
  yet, so a link expires with the gateway's (~30 days). Reactions,
  edits and deletions are skipped. Messages of unknown groups are only
  counted in a log line. Each is edge-screened (`whapi:group:` keys).
- *Receipts* for our group sends move `status` forward only (pending →
  sent → delivered → read; `failed` only from pending or sent).
- *`groups` events*: `groups.post` refreshes a known group's snapshot
  and adds a group our own number created as unowned (admins see it);
  `groups.put` adds, removes, promotes or demotes participants and
  adjusts `participants_count` (our number removed → `our_role =
  'left'`); `groups.patch` updates name, description and settings. Join
  requests are not recorded and ring no bell.

A failure in any of these is logged and never fails the callback.

## Webhook authentication

Meta signed every webhook POST with `X-Hub-Signature-256`. Whapi signs
nothing and offers no way to attach a custom header, so the only part of
the request we control is the URL. The shared secret therefore travels
in the query string:

```
https://crm.example.com/api/whatsapp/webhook?secret=<64 hex chars>
```

The secret is generated per channel, stored AES-256-GCM encrypted in
`whatsapp_config.verify_token`, and compared in constant time.

What this buys: only a caller holding the secret can inject events —
without it, anyone who guessed the URL could forge inbound messages,
fire automations, and drive AI replies on your account.

What it does not buy: unlike an HMAC, a URL secret cannot prove the body
was not altered in transit. TLS covers that on the wire. Because URLs
land in logs more readily than headers do, treat the secret as a
rotatable credential — **Rotate secret** in Settings mints a new one and
re-registers the channel, invalidating the old URL immediately.

The secret also carries tenancy: the inbound route resolves the account
from the secret, never from the payload's `channel_id`, because the body
is attacker-controlled and the secret is not. A `channel_id` that
disagrees with the secret's channel is dropped rather than mis-filed.

## Edge security

Every callback that passes the secret check is screened before anything
in it is processed. Claims and counters live in Postgres (migration
084), so every app instance shares them.

- **Replay keys per number.** Each message, and each status transition,
  is claimed once under a key naming the channel's row here — not the
  payload's `channel_id`, which the sender controls, and not the phone
  number the first callback replaces with the real channel id. A
  redelivery within 24 hours is skipped as a duplicate, and one
  channel's callbacks can never claim another's events.
- **4 messages per second per sender** (the customer's number). A
  message over the limit is not lost: it is saved to the inbox (unread
  count, thread re-opened) but nothing answers it — no Flow, automation,
  AI reply or campaign follow-up, and no outbound message webhook.
  Duplicates never count against the limit.
- **IP sanity limit**, 600 requests per second per client IP. A request
  over it is answered 200 and nothing in it is processed.

The webhook **never answers 429**; Whapi would only retry sooner. The
one non-200 screening produces is **503**: another delivery holds a
live, unconfirmed claim on one of the request's events (it is still
being processed, or the process handling it died). Nothing in the
request is processed, and Whapi redelivers (`callback_persist`); by then
the claim was confirmed (a duplicate) or its 60-second lease has lapsed
(processed). A claim is confirmed only once its events were processed
without error. If the stores cannot be reached, screening fails open: a
duplicate is cheaper than a lost message, and the `messages` upsert
still drops a replayed message.

**Client IP.** The IP limit keys on the one header your own proxy sets,
named by `EDGE_CLIENT_IP_HEADER` — never guessed:

- Behind a Cloudflare tunnel or proxy: `EDGE_CLIENT_IP_HEADER=cf-connecting-ip`.
- Behind a proxy that sets it: `x-real-ip`.
- `x-forwarded-for`, with `EDGE_TRUSTED_PROXY_HOPS` set to the number
  of proxies you run in front of the app (default 1). The client is
  the entry that many places from the right. Never trust the left-most
  entry: the client wrote it.

Unset (or the header missing), every request shares one `unknown`
bucket, which is safe but coarser.

**Housekeeping.** `edge_purge()` deletes expired claims and counters.
`GET /api/automations/cron` runs it at most every 15 minutes per
process; an install that does not ping that cron can schedule
`SELECT public.edge_purge()` with pg_cron instead. Correctness does not
depend on it — an unpurged row is dead weight, never a wrong answer.

## Templates

Whapi has no template registry, so `message_templates` rows are purely
local: reusable message definitions that the app renders and sends as
ordinary messages.

- Saving a template makes it usable immediately — status goes straight
  to `APPROVED`, there is nothing to review.
- Body placeholders (`{{1}}`, `{{2}}`, …) still substitute per recipient.
- A media header is sent as a captioned attachment, by plain URL.
- Quick-reply buttons are sent through `/messages/interactive` (max 3,
  a WhatsApp limit, not a gateway one).
- URL and phone-number call-to-action buttons have no free-form
  equivalent and are dropped. Put the link in the body instead —
  WhatsApp makes it tappable.

Rows migrated from a Meta deployment that were `PENDING`, `REJECTED`, or
`PAUSED` are set to `APPROVED` by migration 040: they were judged by a
reviewer that no longer exists.

When a Meta Cloud API number is connected alongside the Whapi channel,
**Send template** on a contact goes out on the Meta number and **Send
message** on the Whapi one — see
[meta-cloud-api.md](meta-cloud-api.md#4-choose-what-each-number-sends).
On a Whapi-only install both use the Whapi channel.

## Media

`registerWebhook` enables Whapi's **auto-download**, without which an
inbound attachment arrives as an id whose bytes were never pulled off
the phone. With it on, each attachment carries a `link`.

That link expires in roughly 30 days, so **Keep a copy of every file
customers send** in the number's connection settings (on by default) copies every inbound attachment into the
account's `chat-media` Supabase Storage bucket as it arrives. The mirror
is best-effort: if it fails, the message still lands and falls back to
the gateway link.

**A file that comes late.** A message can reach the app before Whapi
holds its file (seen with forwarded documents: the file was there half an
hour later). The chat then shows *"Document did not come through. Ask the
customer to send it again."* The app keeps asking Whapi by itself: every
five minutes in the message's first hour, every half hour until it is six
hours old, every two hours until it is a day old. When the file turns up
it is stored, appears in the chat without a reload of the page and is
filed in the customer's documents. After a day the app stops asking. To
look for older ones, or to fetch one now:

```bash
# what is missing for one customer, and what Whapi holds now (writes nothing)
npx tsx scripts/repair-whapi-media.ts --phone <last 6+ digits> --hours 72
# the same for every customer (row ids and kinds only)
npx tsx scripts/repair-whapi-media.ts --all --hours 72
# store and file what Whapi holds now
npx tsx scripts/repair-whapi-media.ts --phone <last 6+ digits> --hours 72 --apply
```

With `--phone` the tool prints that customer's file names. It never
prints message text (a photo's caption is not read), a link or a token.
One run takes the oldest 200 such messages.

A file Whapi never gets cannot be fetched by anyone: the customer has to
send it again.

**Forwarding** an attachment from the inbox needs a URL the sending
gateway can fetch without our credentials. A mirrored attachment already
is one; a gateway link (mirroring off, or the mirror failed) is copied
into `chat-media` at forward time. If the gateway no longer holds the
bytes, the forward fails with *"The attachment could not be retrieved"*.
Forwarding is a re-send, so the recipient sees no "Forwarded" label.

The channel token is only ever presented to Whapi's media endpoint —
a `/media/…` path on the `WHAPI_BASE_URL` origin. Any other
media link (auto-download's public object-storage links, or a
`media_url` someone sent through the API) is fetched without
credentials, only if it resolves to a public address, with every
redirect re-checked. Outgoing `media_url` values must be `https://`
(or an object in your own public storage bucket).

## Profile pictures

The inbox shows each contact's WhatsApp profile picture in the chat
list, the thread header and the contact panel. It comes from the Whapi
number's contact profile (`GET /contacts/{phone}/profile`); the Meta
Cloud API has no such endpoint, so a contact who has only written to
the Meta number keeps the initial.

The picture's link is a WhatsApp CDN URL that expires, so the bytes are
copied into the `chat-media` bucket (`account-<id>/avatars/<contact>.jpg`)
and the contact's `avatar_url` points at that copy. The browser never
loads WhatsApp's CDN.

When the inbox loads a page of chats it asks
`POST /api/whatsapp/contacts/avatars` about those contacts. Each contact
is looked up at most once a week (`contacts.avatar_checked_at`,
migration 070), through the chat's own Whapi number when it is
connected, else the default Whapi number. A contact who hides their
picture (or has none) shows the initial, and a picture they remove is
cleared on the next weekly check. A failed lookup changes nothing and is
retried on a later load. Only connected numbers are asked: a wrong token
answers this endpoint with the same 404 as a hidden picture, so each
request first probes the number's `/health` (without waking it) and
skips its contacts unless it reports paired. A chat on the Meta number,
or on a Whapi number that is down, is never looked up through another
number. Only JPEG, PNG and WebP are stored. The weekly check updates
`contacts.updated_at` (visible on the v1 API).

## Keeping the number safe

WhatsApp restricts a Whapi number on what recipients do with its
messages, above all chats that are started and never answered. Team
activity (`docs/team-activity.md`, migration 068) shows each person's
and each number's record against daily new-chat limits, and it warns
employees in the composer. It sends bell alerts when someone goes over
a limit, and it can refuse a person's new chat past the limit (off by
default; replies always go out). Each number's card also shows Whapi's
own Safety Meter rating.

## Environment variables

There is **no global Whapi credential** — each account pastes its own
channel token in Settings, encrypted with `ENCRYPTION_KEY`.

| Variable | Required | Purpose |
|---|---|---|
| `ENCRYPTION_KEY` | yes | AES-256-GCM key (64 hex chars) for the channel token and webhook secret |
| `NEXT_PUBLIC_SITE_URL` | in practice | HTTPS origin written into the registered callback URL |
| `WHAPI_BASE_URL` | no | Override for a self-hosted Whapi (default `https://gate.whapi.cloud`) |
| `WHAPI_TIMEOUT_MS` | no | Per-request timeout, default `30000` |
| `WHAPI_TOOLS_URL` | no | Host of Whapi's Safety Meter, read by Team activity (default `https://tools.whapi.cloud`) |

Rotating `ENCRYPTION_KEY` orphans both the token and the webhook secret;
re-save the channel in Settings to recover.

## Messages that came while a number was down (migration 471)

A number that is blocked, logged out or not linked receives nothing. When it
is linked again, WhatsApp hands the phone's missed messages to the gateway bit
by bit, but the gateway does not pass them on by itself. So the CRM reads them
from it: a minute after the number is back, and again after 15 minutes, an
hour and 6 hours. The same goes for OpenWA numbers, staff's personal numbers
included. Nothing has to be switched on.

- One-to-one chats and the groups the CRM keeps come in, with their files.
  Each message stands at the time it was written, with "Came in late, on …"
  under it. Whatever the CRM has already is left alone, also when it came in on
  another number: a phone keeps its old chats when a different number is set up
  on it, and hands those over too (migration 475).
- Admins get one notification with the count, normally some 15 minutes after
  the number is back (for a personal number, its holder gets it). Only messages
  the CRM did not have yet are counted.
- The CRM sends nothing by itself for a message written more than an hour
  earlier. The chat is unread and waits for a person. The wait, and the answer
  times in the reports, start when the message came in. A STOP counts.
- **Another phone:** a blocked number is often replaced by linking another
  phone to the same entry. That phone's chats are its own and are not read.
  The notification says that the missed messages are on the earlier phone.
- **What stays on the phone:** whatever WhatsApp or the gateway does not hand
  over, reactions, and posts of WhatsApp channels. When the notification says
  that not everything could be read, look at the phone. On an OpenWA number a
  message whose file cannot be read comes in a quarter of an hour later, by
  then without its file if need be, and the notification counts those. A customer whom an admin deleted meanwhile comes
  back with what they wrote; somebody erased on request does not.
- The official (Meta) number has nothing to read back.
- **When 471 is applied**, numbers that came back within the 7 days before are
  read as well. Whose phone they were was not noted then. An OpenWA number
  shows it by a message from before; for a Whapi number somebody who knows has
  to say that it is still the same phone, with the statement in section 5 of
  the migration. Until then its log line says `not known to be the phone it
  was`, and after some 14 hours it gives up with a notification.

An outage is noted the moment the CRM sees it, within five minutes, and is
read from six hours before that. The log lines begin with
`[missed-messages]` and `[automations-cron] missed messages`.

## Troubleshooting

**"Document did not come through. Ask the customer to send it again."**
The message arrived and Whapi had no file for it. The app asks again for
a day (see *Media* above), so the file may still appear by itself, most
likely within the first hour. If it is needed now, ask the customer to
send it again. The log line is
`[inbound] could not resolve media …: specified media not found`.

**"Whapi did not recognise that channel token."**
The gateway answers an unknown token with `404 Service not found`, not
`401` — the token is what selects the channel, so a typo'd one addresses
a channel that doesn't exist. Re-copy it from the channel page.

**Outbound works, nothing arrives.**
The second banner will say so. Usual cause: `NEXT_PUBLIC_SITE_URL` is
`http://`, is stale after a tunnel restart, or was changed without a
rebuild. Fix it and press **Save & connect** again.

**"Waiting for QR scan", "is logged out of WhatsApp", or a *logged
out* notification.**
The phone behind the channel dropped its linked-device session. The
token is fine, so **do not re-save the token or disconnect and re-add
the number in Settings** — that fixes nothing, and re-adding loses the
number's name, people and chat history. Instead:

1. Someone with access to panel.whapi.cloud opens **this same channel**
   and shows its QR code. Do not create a new channel: its callbacks
   would be dropped as a channel mismatch until its token is saved.
2. Whoever holds the phone scans it from **WhatsApp → Linked devices →
   Link a device**.
3. The channel reports `AUTH` again within a minute or two, and the
   monitor sends a *connected again* notification.
4. The CRM fetches what customers wrote while it was down (see below).
   Re-send any replies that failed — failed replies are not saved.

If it keeps happening, check the channel's event log at
panel.whapi.cloud, and on the phone: keep it online and charged, exempt
WhatsApp from battery optimisation, and look for unknown entries under
Linked devices.

**A send fails with "WhatsApp does not let this number send right now".**
Whapi answered 401/403. The send path then probes the channel and
words the error for what it finds: *logged out* (re-scan as above),
*starting up* (retry shortly), *although the number is connected* (a
transient refusal — retry), or *no longer accepts the token* (the channel
was deleted or its token changed — paste the current one on the WhatsApp
screen). The person reads no status code; the server log line for each
failure carries Whapi's own status, code, message and details.

**Settings lists a webhook that isn't this CRM's.**
**Save & connect** only replaces this CRM's own entry and leaves every
other webhook on the channel alone, on purpose. But each of those
receives every message on the number, so remove any you don't
recognise (a request bin left over from testing, say) at
panel.whapi.cloud → the channel → Settings → Webhooks.

**Group messages don't appear.**
Deliberate. Every table below the inbox is keyed to a single contact,
and a group thread has no such identity — group chats and broadcast
lists are dropped by the normaliser. Supporting them is a schema change,
not a mapping change.

**Messages sent from the operator's own phone don't appear.**
Also deliberate. Whapi reports everything the number sends from
anywhere; persisting those would double-insert every message the CRM
itself sent and bump unread counts for your own replies.

## Code map

| File | Role |
|---|---|
| `src/lib/whatsapp/whapi-api.ts` | Gateway client: sends, media, health, settings |
| `src/lib/whatsapp/whapi-webhook.ts` | Whapi payload → provider-neutral CRM shape |
| `src/lib/whatsapp/groups.ts`, `whapi-group-events.ts` | Group operations and group webhook parsing |
| `src/lib/whatsapp/whapi-webhook-auth.ts` | Secret generation, comparison, callback URL |
| `src/app/api/whatsapp/webhook/route.ts` | Inbound: auth, normalise, dispatch |
| `src/app/api/whatsapp/config/route.ts` | Connect / verify / reset a channel |
| `src/lib/whatsapp/contact-avatars.ts` | Profile pictures: look up, copy into `chat-media`, weekly refresh |
| `src/lib/whatsapp/channel-health.ts` | Health monitor: probe → status → owner/admin alerts |
| `src/app/api/whatsapp/health/cron/route.ts` | The monitor's cron endpoint |
| `supabase/migrations/040_whapi_provider.sql` | Column remapping, documented on the table |
