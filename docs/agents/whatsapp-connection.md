> Moved verbatim from `CLAUDE.md` (2026-11-22). Read this file before changing this area.

### WhatsApp connection (three providers, side by side)

An account can connect Whapi channels (any number of them since
migration 060) and one Meta Cloud API number (migration 046), and an
admin routes each surface to one of them.
They are necessarily different phone numbers: a Whapi channel pairs to a
number that still lives in the WhatsApp app, and registering a number on
the Cloud API removes it from the app. Operator-facing docs are
`docs/whapi.md` and `docs/meta-cloud-api.md`.

Three modules make the rest of the codebase provider-blind. Nothing
outside them should import a gateway client or call `decrypt` on a token:

- **`channels.ts`** answers *which number sends this*. `resolveSendChannel`
  is the single entry point and encodes the one rule worth knowing: the
  human surfaces (`inbox`, `api`) **follow the customer** — replying on
  whichever number they last wrote to, which on Meta is also the only way
  to stay inside the 24-hour window — while the bot surfaces
  (`broadcast`, `automation`, `flow`, `ai_reply`) **obey the admin's
  route**, because routing marketing to Meta has to hold even when the
  trigger arrived on the other number. It returns decrypted credentials.
- **`provider.ts`** is the send layer: one shape over `whapi-api.ts` and
  `meta-api.ts`. Also `getMediaUrl`/`downloadMedia`/`fetchInboundMessage`, and
  `describeSendFailure`, which names failures that are otherwise bare
  numeric codes — above all Meta's closed service window.
- **`inbound-pipeline.ts`** is everything that happens *after* an inbound
  message is authenticated, shared byte-for-byte by both webhook routes.

`ROUTING_SURFACES` mirrors the `whatsapp_routes.surface` CHECK constraint —
change one, change both. A surface with no row inherits the account's
primary channel, so a single-channel install behaves exactly as it did
before 046.

**`whatsapp_config` is one row per connected number** — many Whapi rows,
at most one Meta row (partial unique index, migration 060) — and the
column names mean different things per provider, which is the biggest
source of confusion in this area (migrations 040 and 046):

| column | `provider='whapi'` | `provider='meta'` |
|---|---|---|
| `phone_number_id` | channel id | Meta phone number id |
| `access_token` | channel token | permanent access token |
| `verify_token` | callback URL shared secret | `hub.challenge` token |
| `waba_id` | connected phone number (display) | real WABA id |
| `app_secret` | unused | App Secret for webhook HMAC |

`phone_number_id` stays UNIQUE across both — each inbound route matches on
it. `is_primary` is the account fallback, held to one row by a partial
unique index, so promoting a channel means **demote then promote** or the
constraint trips.

`phone-utils.ts` is Meta-named and still load-bearing: `phoneVariants`
retries a rejected send with a trunk `0` inserted/removed after 1-, 2-, and
3-digit country codes.

Connecting the Whapi channel (`POST /api/whatsapp/config`, admin-only) is one action:
verify the token with `GET /health` → mint a 64-hex secret → `registerWebhook`
→ store both encrypted. `registerWebhook` **merges** into the channel's
existing webhook list so a third party's callback survives, and matches "ours"
by origin **or path** — path matters because a quick Cloudflare tunnel gets a
new hostname on every restart, and origin-only matching leaves dead URLs that
Whapi keeps retrying (`090a2d5`). It also force-enables `auto_download` for
every media kind: without it an inbound attachment is an id whose bytes were
never pulled off the phone. Whapi delivers to HTTPS only, so
`NEXT_PUBLIC_SITE_URL` must be https — and it is inlined at build time.

Connecting the Meta number (`POST /api/whatsapp/config/meta`) is a separate
route rather than one polymorphic endpoint, because almost nothing is
shared: it takes a (phone number id, WABA id, access token) triple,
subscribes the WABA to the app, and cannot write its own callback URL —
Meta's webhook is configured by hand, once per *app*, in the dashboard.
`PUT /api/whatsapp/routes` backs the selector and also moves `is_primary`.

Both error classes carry `status`/`code` and capability getters so callers
branch without knowing the provider. Two are worth memorising:
`WhapiError.isUnknownChannel` — a wrong Whapi token answers **404 "Service
not found"**, not 401, because the token selects the channel — and
`MetaError.isOutsideServiceWindow` (131047/131051), the closed 24-hour
window, which is *the* Meta-specific failure and has no Whapi equivalent.
A Whapi 401/403 is ambiguous (a logged-out phone, a channel starting up,
or a revoked token), so `explainSendFailure` probes `/health` with
`wakeup:false` before wording it; `isChannelLevelFailure` is what stops a
broadcast loop on a number-wide failure.

**Channel health (migration 065).** `whatsapp_config.status` for Whapi
rows is kept current by `channel-health.ts` (`runChannelHealthCheck`,
every ≤5 min from the automation cron and `GET
/api/whatsapp/health/cron`). `nextHealth` flips only on AUTH (connected)
or QR/ERROR/401/403/404/402 (disconnected); LAUNCH/INIT/NOT_INIT,
unknown states, 5xx and timeouts change nothing, so a Whapi blip pages
nobody. OpenWA `disconnected` is down only once consecutive probes at
least ~5 minutes apart agree (`confirmDisconnected`, in-process): the
gateway resets every session to it on each boot. A transition notifies
owners and admins (`channel_disconnected` / `channel_reconnected`), or for
a personal number (190) its active holder alone, and Compass answers `whapi_not_connected`
while the number is disconnected. The probe must never wake a stopped
channel. A status route whose gateway says a number stored as down is
linked again calls `recheckNumber` at once (Whapi: `GET
/api/whatsapp/config`; OpenWA: `answerOpenWAStatus`), so new work does not
pass it by until the next sweep.

**Since when (migration 464).** `whatsapp_config.status_changed_at` is the
time `status` last changed. Only the trigger
`whatsapp_config_status_since` sets it: another time written by hand is put
back, and `updated_at` (which a rename moves too) never stands for it. A row
not saved since 464 has NULL; the trigger's fallback and `statusSince` in
`number-overview.ts` work out the same time for it: change both. Meta's
stored status is not kept by the sweep, so its page shows no such time.

**The numbers page (Settings → WhatsApp → Numbers).**
`components/settings/whatsapp/`, with every judgement in the pure
`lib/whatsapp/number-overview.ts`: `numberState` (the gateway's live answer
over the stored status; no answer is never "logged out"), `problemsOf` (one
problem per number, the one to solve first, with its fix), `checkLines` and
`takesOver` (the same rule as `stand-in.ts`, and nobody for `ai_reply`).
`readCheck` reads a gateway's word as `nextHealth` does; its test compares
the two. A Whapi number that is down is `stuck`, not `not_linked`, while its
channel shows no QR code (any word but `QR` and `NOT_INIT`, or no answer from
Whapi): the fix is Whapi's support (`supportMessage`), never a scan. `LAUNCH`
on a number stored as connected stays `reconnecting`, because every restart
passes through it; so does a scan, so it never turns the steps of an open
dialog into "ask support" (`fixAfterCheck`). `ERROR` because `banned`
is WhatsApp's own block: state `banned`, fix `appeal` (request a review on the
phone). In between Whapi answers `LAUNCH`, `INIT` or nothing about such a
number, so `whapi-ban.ts` keeps the last clear word (on `globalThis`, lost at
a restart until the next clear answer; `forgetBan` when a token is saved). Ask
`isBanned` wherever a text says what to do about a number that is down; the
status route passes it on as `problem`.

- The address is `?tab=whatsapp`, a number's own page `&channel=<id>`
  (`meta`: the official number, also before there is one). The old
  `tab=numbers` leads there. Choosing a section in the menu drops
  `channel` and `add` (`settingsParamsFor`).
- The rows come first; every gateway is asked on its own, and today's
  figures, the sending rules and the number for automatic messages are
  extras whose failed read never takes the page down (`use-number-hub.ts`).
- Personal numbers are listed apart: an admin sees whether each is linked
  and can remove it, only its person links it again. The number for
  automatic messages is one line that leads to Staff alerts.
- `whatsapp_config.note` (465) is the admins' note on a number, such as which
  phone it is on. No session may read the column (`verify-read-rules.sql`
  names it), so `GET /api/whatsapp/channels` reads it apart with the service
  role; the number for automatic messages has its note in
  `/api/staff-alerts/number`.
- Sending rules (`tab=routing`) saves only the kinds of message that were
  changed there; AI replies are shown and chosen in AI Agents.

**New work is shared (`spread.ts`, 466, the product owner's rule of
2026-12-22).** Whichever company phones are connected share new chats,
campaigns, automatic messages to somebody new, submission groups and
picture lookups evenly, because WhatsApp blocks the phone that starts the
most chats. An ongoing chat stays on its number.

- `wa_number_load(account)` says who takes part and what each started today
  (`team_activity_starts`, the limits of 204); `leastBusy` chooses: room
  under the day's limit, then the fewest `recent` starts (since the last
  connected number came back), then the one whose last is longest ago.
  `accounts.share_new_chats` off, a failed read (a campaign waits instead) or
  a number missing from the answer (Meta, personal, `automation_only`, an HR
  line) means the rules below as before 466. An HR line keeps work it was
  chosen for, by a rule or as the person's own number, not work that only came
  down to it as the next in line (`sharedStart`'s `chosen`).
- It replaces only the default number (`sharedStart`): a `whatsapp_routes`
  row for the surface and a chat's own number come first. The first run of
  466 removed the rows naming the default phone: they said what no row says,
  and would have held that work on one phone. Making a number the default
  (`PATCH channels/[id]`, Sending rules) turns the sharing off.
- A person's new chat goes only to a number they may use, their own and the
  open ones alike: with their own first, whoever was given the default number
  would start every chat from it.
- A number an admin limited to certain people (314) gets their new chats and
  nothing else (`openToAll`): no campaign, automation, flow or API send. The
  exception is a default number that is limited itself, which did all of that
  before it was shared.
- Submission groups go round the connected phones in turn, limited ones too
  (`groupTurn`, 476; `submission-groups.md`): the counts above do not choose.
- One rule for the server and the screens: `newChatNumber`, and
  `newChatPhone` for a message that belongs on a phone. The screen names the
  number first (`start_channel_id`, `shownId`), which holds while it can
  still start a chat, so what the person read is what happens
  (`useNewChatStart`: the loads and the rule for new chats).
- A campaign (`CampaignNumbers` in `broadcast-numbers.ts`) takes a number
  per recipient, that of the recipient's chat while it takes part, starts
  chats up to `campaign_limit` on each (null: the daily limit is not
  enforced), also with one phone left, and drops for the rest of the pass a
  phone that fails, or every phone of a gateway that does not answer. A phone
  at a limit starts nothing more (`startsNoMore`) but keeps the chats that go
  on (the customer wrote last, or something was said within 24 hours), so a
  shared pass reads to its end instead of stopping at the first refusal. No
  guesses: figures (`readNumberLoads`) or a customer's chat that cannot be
  read leave the rest pending.
- `ai_reply` is never shared: the AI answers a chat that exists.

**A number that is down (`stand-in.ts`, the product owner's rule of
2026-12-16).** New work goes out from another suitable number instead of
failing; an ongoing chat is never moved by the CRM, the person is asked.
Down is `status = 'disconnected'` and nothing else (`isNumberDown`).

- *New work*: `resolveSendTarget` (a new chat: the sender's own numbers,
  then those they may use), `resolveChannelForSurface` and
  `resolveBotChannel` pick `standInFor` the routed number: a connected
  company phone number (Whapi or OpenWA). Never a personal number, never
  for or instead of Meta. A new chat the gateway refuses as logged out is
  tried on up to three numbers (`send-message.ts`).
- *An ongoing chat*: `SendTarget.ongoing`. The send fails with
  `SendMessageError.downNumber`, the route answers 502 (a 503 on the wire,
  see `shell-and-reports.md`) with
  `down_channel_id` and `conversation_id`, and the screen asks
  (`lib/inbox/switch-offer.ts`, `switch-number-dialog.tsx`). Only that
  click writes the pin (061). `pickByProvider` is not status-aware on
  purpose: it would move an old chat silently.
- *Which number is the chat's?* One without a `channel_id` is on the
  number its last message went out from (`withLastSent`; in the browser
  `lastSentFrom` and `readSentFrom`, change all three): a bot's send
  leaves that column empty, and so does one by a person who may not use
  the number. Read as a new chat it would move by itself, so a failed read
  of the chat refuses the send (`channel_lookup_failed`).
- *A job that must stay on its number* passes `standIn: false` (a running
  campaign) or holds its message (`csat-send.ts`, HR's `isReady`).
- A refused send has the number's status checked at once
  (`recheckNumber`), not at the next sweep.
- A group belongs to the numbers in it: no stand-in, except while a
  submission group is being created (441).

**The number for automatic messages (443).** `automation_only` marks one
OpenWA row per workspace that sends only the messages to staff. No session
can read it and `loadChannels` leaves it out, so it is in no picker and no
resolver; `can_use_channel` refuses it to everybody, admins included, so
no chat is moved to it; `loadAutomationNumber` is its one way in
(`docs/agents/staff-alerts.md`). A new service-role read of
`whatsapp_config` must leave it out too.

**Two inbound hubs, one pipeline.** `POST /api/whatsapp/webhook` (Whapi)
and `POST /api/whatsapp/meta/webhook` (Meta) own only authentication and
tenancy; both then hand a resolved channel to `inbound-pipeline.ts`, which
resolves contact + conversation with dedup and fans out: **campaign
follow-up flow → Flows → automations → AI auto-reply → outbound webhook
delivery**, all inside `after()`. The first step is migration 054: the
*first* reply to a broadcast with a `follow_up_flow_id` starts that flow
ahead of the keyword / first-inbound entry triggers, seeding the reply
into the run's vars (`campaign_reply`, `campaign_reply_id`) so it can
branch on which template button was tapped. `docs/campaign-journeys.md`
is the operator-facing description of that whole loop. Both run on the service role (no `auth.uid()` on those paths —
hence the `supabaseAdmin()` clients in
`lib/{flows,automations,ai}/admin-client.ts`) with `maxDuration = 60`.

**Inbound is durable (migration 264).** Every 1:1 message (over-limit ones
included), receipt, personal-number own send and Whapi/OpenWA group message
is recorded in `webhook_inbox` (`recordInboundEvents`, one all-or-none call
per POST) **before the 200**; a failed record releases the replay claims and
answers 503. Inside `after()`, `runDeliveredEvents` (`inbound-delivery.ts`)
runs each event on its own: `processInboundEvent` → `settleInboundEvent` →
confirm its replay claim only when it settled `done`, else release it (a
confirmed key swallows redeliveries for 24 h). 1:1 events run before group
messages, which file documents inside their event. What is left is drained
by the automations cron (`inbound-drain.ts`), one row claimed at a time,
8 attempts, then a `inbound_message_failed` bell. The queue is shared, so 326
gives workspaces turns (`webhook_inbox_turns`; messages before receipts, every
tenth claim the reverse) and the drain waits 15 s for one event, leaves it
running and awaits it last. 326 restates 264's `webhook_inbox_claim`. A STOP on an HR chat or
HR line whose stamp failed (`owed.stop`, `recordHrStop`) is retried here too.
A new kind of event goes
through the queue, with its payload built in `inbound-events.ts`. **Not
queued**: Whapi `groups` / OpenWA `group.*` events and submission-group
membership, Meta deal rooms, message costs, template and health events.
While 264 is missing the routes run `processWithoutQueue`, the former path.
Removing a number cascades its rows away, so interactive removals (Whapi,
Meta, OpenWA, personal) first ask `waitingMessages` (`waiting-messages.ts`,
293's `webhook_inbox_waiting`) and answer 409 `messages_waiting` unless
`?force=1`; the abandoned-connect sweep skips such a number, offboarding
only logs the count; a failed count is 0, never a blocked removal.
**Missed messages (migration 471).** A gateway does not redeliver what
WhatsApp hands a phone that was down, so it is read back once the number is
linked again. A trigger on `whatsapp_config.status` keeps one
`whatsapp_outages` row per time a number was down, whoever writes the status;
the automations cron claims one number a minute (`whatsapp_outage_claim`) and
`missed-messages.ts` reads it (`missed-read.ts`: Whapi by time over all chats,
OpenWA chat by chat) at four moments, 45 s a run, resuming where it stopped.
Every run gets further, or the number would be read for ever: it reads at
least one chat or page, files what it read however long that took, and drops a
chat of which nothing goes through until the next reading.

- Everything goes through the queue above, under the webhook's own keys
  (`inboundKey`), so a message both hand in is worked once. What the CRM has
  is left out by WhatsApp's key (`knownKey`), because after a new scan a chat
  can go by another id.
- Only what was stored is counted (`known` in `InboundOutcome`), not what went
  through: `whatsapp_outage_known` left out messages the CRM had, and the queue
  forgets a finished event after 24 hours, so on 2026-12-23 they were counted
  as missed. How far a chat got goes by what went through.
- The number can be the same and its phone's chats another's: a phone keeps
  them when another number is set up on it. Two numbers linked again on
  2026-12-22 each listed what the other had received until the block. So for a
  company number `whatsapp_outage_known` holds what customers wrote on **any**
  number of the workspace (475), and only what customers wrote: a message
  between two of our own numbers belongs in the chats of both and stands under
  the other one as ours. A personal number is asked for itself only, because
  its reading files own sends too and the list does not say which is which.
- Never the chats of another phone than the one that went down
  (`whatsapp_outages.phone`, kept from that moment). Where nobody noted whose
  phone it was, the linked phone must hold a message from before
  (`holdsOneOf`).
- `messages.received_late_at` is when a message written over an hour before
  came in; `created_at` stays the time it was written. Whatever asks "how long
  has somebody waited" or "is it due a retry" uses
  `coalesce(received_late_at, created_at)`. A late message gets no automatic
  answer (`late-message.ts`), no question or reply in a group, and does not
  move the chat to its number when the customer has written since.
- What came back before 471 was applied has no phone noted. Whapi's message
  ids say nothing about the chat, so `holdsOneOf` cannot tell for such a
  number: an operator confirms the phone (section 5 of the migration).
- An OpenWA message whose file cannot be read is left out at the first reading
  only (`filesMayWait`); at the second it comes without it, and is counted
  (`without_file`), because no later reading looks at a message we have.
- A chat's history is read deeper until a message from before the outage
  shows: OpenWA leaves notices out after counting them, so a short answer does
  not mean the end.
- The OpenWA gateway takes 1,000 requests an hour on a route, for all numbers
  together, and then refuses every one for an hour. On the history route two
  numbers used them up in half an hour (2026-12-23). `OpenWAError.isThrottled`
  is no failure of the number or the chat: the run ends, the refused chat stays
  first, and it goes on when the gateway says so. The history imports read the
  same route and step aside the same way (`numberIsDown`), for a refused file
  too (`openMedia` hands on the gateway's own words); before, each chat or file
  they asked for in that hour would have been given up on.
- A chat behind a hidden id asks the gateway for its number once
  (`missedInChat`). Filed without it, every message the phone sent there asks
  by itself, and a refused question is an `unmatched` that is lost.
- 471 patches bodies of 226, 296, 302, 432 and 458: run it again after any of
  them, and 475, which restates its `whatsapp_outage_known`, after 471.

**A restart of the CRM** is an outage too, and nobody reads back what came
then. OpenWA offers an event `retryCount` times and then drops it for good;
its default of three ends after 15 s. The old process refuses new requests
while it finishes the running ones, which took 32 s on 2026-12-23: three
events were lost. So `createWebhook` asks for five attempts (75 s), and the
health check brings the numbers linked earlier up to what a new one gets, the
attempts and today's list of events, once per process (`ensureWebhook`). It
does so after every number has been looked at: a gateway that hangs there must
hold up no status and no bell.

That `after()` is load-bearing: work must be *awaited inside* it, never
detached as a floating promise, or the route returns and the runtime kills
the callback mid-flight (issue #301 — and #409 is the same failure
recurring one level down, in the automation dispatch loop).

The two authenticate in opposite directions, and it is not an
inconsistency:

- **Whapi** — a shared secret in the callback URL resolves the account;
  the payload's `channel_id` is only cross-checked, because the body is
  attacker-controlled and the secret is not. Secrets are stored
  encrypted, so the lookup decrypts every Whapi row and compares in
  constant time.
- **Meta** — the callback URL is per-app and carries nothing
  account-specific, so `metadata.phone_number_id` *selects* the account
  (an indexed single-row lookup) and the `X-Hub-Signature-256` HMAC over
  the **raw body** proves it. Parsing before verifying is deliberate and
  confined to choosing which key to verify with. Verification **fails
  closed**; a body altered after signing is rejected.

Each of these is a fixed bug, not a preference:

- The **secret** resolves the tenant, never the payload's `channel_id` — the
  body is attacker-controlled. Because secrets are stored encrypted, the
  lookup decrypts every row and compares in constant time; if installs ever
  outgrow that, store a SHA-256 in an indexed column.
- `/health` does not expose the channel id, so the save path writes the phone
  number as a placeholder and the first authenticated callback **adopts** the
  real id. Tightening the channel-mismatch guard without keeping adoption
  drops every inbound message while outbound still looks perfectly healthy.
- The idempotency boundary is the `messages` upsert on
  `(conversation_id, message_id)` with `ignoreDuplicates`; an empty `.select()`
  means replay, and the function returns **before** the unread bump and the
  whole fan-out (issue #367). Nothing side-effecting may move above it.
- Unread is bumped by the `bump_conversation_on_inbound` RPC, not a
  read-modify-write — two concurrent inbounds otherwise lose an increment
  (issue #369).
- `fromMe` and group chats are dropped in the Whapi normalizer, not in the
  route. The Meta normalizer needs neither filter: the Cloud API never
  echoes our own sends back as inbound and has no group messaging.
- Meta has **two** button-reply envelopes — `interactive.button_reply` for
  interactive messages and a separate `button` object (`payload`/`text`)
  for a *template's* quick-reply buttons. Handling only the first is issue
  #478, and it is invisible until someone taps a template button.
- Recipient status is a forward-only ladder (`pending → sent → delivered →
  read → replied`); `failed` is a side branch accepted only from `pending`/
  `sent`, and corrected only by `delivered`/`read` (never `sent`): the
  failure text goes and the campaign is re-settled. Same rule for
  `messages`, WhatsApp groups (`GROUP_STATUS_PREDECESSORS`), 291's
  `reconcile_broadcast_recipient_statuses` and `hr_automsg_delivery_apply`.
- A Flow that consumes the message suppresses the content-level automation
  triggers (`new_message_received`, `keyword_match`, `interactive_reply`) and
  AI auto-reply; relationship triggers (`new_contact_created`,
  `first_inbound_message`) still fire.

Gateway-hosted media links expire in ~30 days, so `mirror-inbound-media.ts`
copies the bytes into the `chat-media` bucket (`inbound/` beneath
`account-<id>`, with the service role: since migration 283 a signed-in
person reaches only the objects they uploaded themselves, and uploads only
to the top of `account-<id>`, `staged/` and `groups/`) and persists that
URL instead. It is best-effort **by contract**: it returns
`null` and never throws, because a webhook that throws makes Whapi redeliver
and re-run the entire fan-out. Per-account opt-out: `mirror_inbound_media`
(migration 039).

A Whapi message can arrive before the gateway holds its file: no `link`,
and `GET /media/{id}` answers 404 "specified media not found" (2026-12-07:
two forwarded PDFs, held half an hour later). Arrival stores the row with
its kind and no `media_url`, and `inbound-media-retry.ts` asks again from
the automations cron: Whapi rows of the last day (all of them, read a
page at a time), each tried at gaps that grow with its age (`retryGapMs`;
last-tried times live in process memory only), the one tried longest ago
first. A row is read again with `provider.fetchInboundMessage` (the row
does not keep the media id, and the read may still show no `link` when the
file is there), stored through `resolveInboundMediaUrl`, written
compare-and-set on `media_url IS NULL`, then filed by
`fileInboundAttachment`, the same function arrival calls: change the
filing rules there, once. Whapi only: Meta and OpenWA have no such read.
`whapi.getMediaUrl` reads headers only, because `GET /media/{id}` answers
with the file itself: the endpoint is the download URL (it takes the
channel token), and a file found by its id with no copy made is stored as
our proxy path (`/api/whatsapp/media/<id>`), as Meta's always was. A JSON
answer is followed only into Whapi's own file store
(`isWhapiFileStoreUrl`): the body can be a JSON file a customer sent, and
a link it names would be fetched and stored as that customer's document.
The retry reads no message text (`MISSING_MEDIA_COLUMNS`), so neither it
nor the by-hand tool can print a caption. Log
lines carry our row ids, never a message id (it spells a phone number).
`scripts/repair-whapi-media.ts` runs the same code by hand.

Outbound, the composer uploads an attachment when it is attached, into
`staged/` beneath `account-<id>` (`buildMediaPath(…, 'staged')`); the
message then stores that public URL as its `media_url`. One never sent
(tab closed, draft abandoned) is deleted after 30 days by the daily
automations-cron sweep (`runStagedMediaSweep`), which lists through migration 155's
`chat_media_staged_orphans` (service role): staged names that no
`messages.media_url` or template/broadcast `header_media_url` points at,
compared on the URL's path because the public origin changes with the
tunnel. Only `[A-Za-z0-9._-]` names are candidates, so a name that could
be percent-encoded in a stored URL is leaked, never deleted while sent.
A parked, staged or retried attachment lives only in the browser, so the
composer stops using one past 29 days (`isExpiredStagedMedia`,
`lib/storage/staged-media.ts`, one day under the sweep's age): it is
deleted and the agent told, never sent as a dead link.
`verify-chat-media-staged.sql`, `verify-chat-media-owner.sql`.

One `message_templates` row drives both providers, differently: Whapi has
no template registry, so the row is rendered locally (`template-body.ts`)
and sent as an ordinary message — always works. Meta addresses an
already-**approved** template in the WABA registry by (name, language), so
the same row is a hard rejection until it is submitted and approved. The
review lifecycle (`template-webhook.ts`, `template-send-builder.ts`,
`template-components.ts`) is live only for Meta sends; `status` is
advisory on Whapi. APPROVED without a `meta_template_id` is ours, not
Meta's: the picker decides with `lib/whatsapp/template-offer.ts` (only one
Meta refused is held back; an unsynced one is offered and Meta answers). An
edit never writes `status` over a verdict of Meta's.

**Message costs (migration 051)** are Meta-only: every raw `statuses[]`
object the Meta webhook receives is handed, after the pipeline and
fail-open, to the `record_whatsapp_message_cost` Postgres function via
`lib/whatsapp/message-costs.ts`. The costing rules (date-aware rate
card, longest-prefix market map, the 2026-10-01 free tier of 1,000
service messages per number per month, Meta's `pricing.billable`
override) live in SQL, next to the ledger they count over. Unknown
rates are `NULL`, never 0 — the settings panel surfaces them as *no
rate on file*. The reporting views are `security_invoker`, so the
ledger's admin-only RLS applies through them. `pricing` is deliberately
not lifted into `NormalizedStatus` (`collectMetaStatuses` is the
separate raw extraction) because the neutral shape is provider-blind.
Meta's failure reason is (`NormalizedStatus.error`), and
`describeMetaFailure` stores it on failed broadcast recipients and, since
292, on the message itself (`messages.failure_reason`, service role only;
the bubble shows it, a correcting delivery clears it).
Migration 066's `reconcile_broadcast_recipient_statuses` replays the
ledger onto recipients a receipt missed (a receipt that beat the wamid
stamp); `describe_meta_failure` (SQL, latest body in 292) mirrors
`lib/whatsapp/meta-failure.ts` and `meta-failure.test.ts` compares them —
change one, change both. Status writes are forward-only in SQL
(`handleStatusUpdate`), and an AI reply that comes back `failed` hands
the thread to a person (reason `error`).

On the Meta webhook, an unknown `phone_number_id` is answered 200 and
tallied (`meta-drop-tally.ts`, one line per id per hour); a template
callback for a WABA with no row is answered 200 *before* any signature
check (nothing is touched, and a 401 there could get the app-wide
subscription disabled). `config/meta` POST refuses a different
number while one is connected (409) and checks `/{waba}/phone_numbers`
before subscribing a WABA. The route checks the parsed body's shape
(`isMetaWebhookShape`) before anything reads it, verifies a mixed
template-plus-messages POST per half against the same raw body and
processes both, and answers 503 (never 200) when a WABA or phone-number
lookup fails, so Meta redelivers.

Conversations stay **one per contact** across all numbers — 046
deliberately did not split them, because contact dedup, the `flow_runs`
one-active-run index, and the 042/043/044 visibility rules all key on the
contact. Since two rows can share a provider, `provider` no longer names
a number. `messages.channel_id` records the exact row that carried each
message, and `resolveReplyChannel` reads it, falling back to `provider`
for older rows. `conversations.channel_id` is the number a thread is on.
Inbound moves it to the number the customer last wrote to. Anyone else
may only fill it in when it is NULL; moving a thread is admin-only
(`conversations_channel_guard`).

**A limited number stays limited (314).** `whatsapp_config.access_restricted`
is set by a trigger on any `whatsapp_channel_members` / `whatsapp_channel_teams`
row and cleared only by `set_channel_access` with BOTH lists empty; limited with
nobody allocated = owners and admins (`can_use_channel` ↔ `usableNumbers`,
`accessTo` in `spread.ts`, `chooseHostingNumber`). Replacing a number's lists or a team's
members sends what the screen showed (`p_expected_*` overloads, 409).

**Number allocation (migration 060).** `whatsapp_channel_members` lists
who works each number. With no rows the number is shared, which is the
pre-060 behaviour. With rows, those members may send from it and
their new chats start from it (`newChatNumber`, `can_use_channel`).
Allocation grants **no visibility** (migration 072 removed the 060 grant
that showed allocated members every chat on the number): admins and
owners see everything, others their own and assigned chats, leaders
their team's, whatever numbers they are on. `conversation-visibility.ts`
mirrors that and has no allocation flag. Bot sends use `resolveBotChannel`: the admin's route
picks the Cloud API or a phone, and a thread that is on a phone (Whapi or
OpenWA) stays on its own one, so a Support customer never hears from Sales.
Since 071 a number can also be allocated to a team
(`whatsapp_channel_teams`). Triggers derive the team's members and leader
into `whatsapp_channel_members` with `via_team`, and hand-ticked rows are
`direct`. So every predicate still reads that one table. Write only through the
RPCs: the routes use `set_channel_access` (a number's people and teams) and
`update_team` (a team's name, leader, members and numbers), each one
transaction, over `set_channel_members` / `set_channel_teams` /
`set_team_channels` / `set_team_members`. A raw DELETE drops team-derived
access until the next sync. Leaving an account drops the person's teams
and allocations there (a `profiles` trigger).
Admin UI: Settings → WhatsApp → Numbers (`/api/whatsapp/channels`), and
`/api/whatsapp/config` takes a `config_id`, plus `create: true` to add a
number.

**Per-chat sending number (migration 061).**
`conversations.send_channel_id` is a person's manual pin, and NULL
means automatic. It sits above every rule in `resolveSendChannel` and
`resolveBotChannel`, except a `preferredProvider` of the other kind
(Contact screen free-form, Compass). It is only changed through
`set_conversation_send_channel()` (`PUT
/api/whatsapp/conversations/[id]/channel`). That function is SECURITY
DEFINER with explicit checks. Running as the caller would let RLS
reject an agent's own switch away from the number that made the chat
visible to them. Since 062 the guard trigger refuses any other writer
of a pin. The function raises the transaction-local
`app.send_channel_switch` flag for its own UPDATE, and clients cannot
set it. `can_use_channel` means: an admin, the number is shared
(no allocation), or the caller is allocated to it.
`usableNumbers` is its TS mirror. A pin grants no visibility either
(072; the channel arguments of `can_view_conversation/5` are unused),
and inbound does not move `channel_id` while pinned. Switch notes live in `conversation_events`,
not `messages`, so they stay out of AI context, unread counts,
aggregates, webhooks and the public API.

**Migration 062 invariants.**
- *Same account:* `whatsapp_channel_members` and
  `conversations.channel_id` / `send_channel_id` have composite FKs to
  `whatsapp_config(id, account_id)`. A reference to another account's
  number is impossible, not merely filtered.
- *Stamping a number:* the channel and pin guards run on INSERT too. A
  non-admin may only stamp an empty `channel_id` with a number
  `can_use_channel` allows. That is why `pickChannelForUser` starts an
  unallocated agent's new chat from an open number: of the default's
  provider, else of its kind (another phone, not the Cloud API).
- *Customer messages:* only the service role may write
  `sender_type='customer'`, because
  "follow the customer" trusts them.
- *Atomic RPCs:* access lists and the default number change only
  through `set_channel_members` / `set_primary_channel`.
- *Helpers:* `loadChannels` skips an undecryptable row, and throws only
  when every row is unreadable. `resolveSendChannel` takes the
  conversation's numbers preloaded. The AI gate uses
  `resolveAiReplyChannel`, which takes an explicit `ai_reply` route
  literally, and compares exact channel ids.
- *Status callbacks:* `handleStatusUpdate(status, accountId)` confines
  every write to the authenticated account. The Meta route splits a
  batched callback per `phone_number_id`.

`encryption.ts` (`ENCRYPTION_KEY`) decrypts both AES-256-GCM (`iv:ct:tag`) and
legacy CBC (`iv:ct`); `isLegacyFormat` is how call sites decide to rewrite a
row in the current format after a successful decrypt.

`docs/whapi.md` and `docs/meta-cloud-api.md` are the operator-facing
contract for all of the above — a behaviour change here ships with a doc
change.

**OpenWA, a third provider (migration 144, `docs/openwa.md`).**
`provider = 'openwa'` is a self-hosted linked-device gateway run beside
the app (never inside it). An openwa row stores the OpenWA session id in
`phone_number_id`, a session-scoped operator key in `access_token`, the
webhook secret in `verify_token` and the phone in `waba_id`;
`OPENWA_API_KEY` (admin) is used only to add and remove numbers.
`isLinkedDeviceProvider` (whapi | openwa) is the test for "not the Cloud
API"; `=== 'whapi'` stays where code means Whapi's own API (Safety Meter,
groups, submission groups, Compass). Every provider switch is exhaustive
with a `never` default, because `=== 'meta'` else-Whapi silently sent
openwa through the Whapi client and typecheck did not notice. Its webhook
authenticates like Meta's: `sessionId` selects the row, the
`X-OpenWA-Signature` HMAC over the raw body proves it, fail closed. No
buttons or lists (numbered text instead): a flow maps a typed number or
exact title back to its option whatever the meaning switch
(`sendsMenusAsText`, `resolveTypedReply`'s `menuSentAsText`);
automations and the journey bot do not. Team activity counts it as a
phone number, like Whapi (migration 145); the Safety Meter stays
Whapi-only. "Scan again" POSTs `.../[configId]/start`
(`startOpenWANumber`), which starts a `disconnected`/`failed` session
with its scoped key and never touches a `ready` one: after a gateway
restart a logged-out number's session stays stopped, with no QR, until
someone starts it. A `qr_ready` one with no phone is stopped and started
again unless this process started it in the last 3 minutes
(`OPENWA_FRESH_QR_MS`): a code from a session that has waited fails at
the scan. A start without a phone that shows no code in 15 s never will:
WhatsApp gave that session's browser its new login page for good, which
OpenWA before 0.33.0 cannot read (`openwa-start.ts` has the evidence;
ours is 0.39.2 since 2026-12-16 and can, the retry stays for whatever
else keeps a start from showing a code).
`openFreshSession` then opens new sessions until one shows a code, at
most 80 s in all (also after a start the gateway answers with a 500, but
only `OPENWA_START_FAILURES` times: those can be over at once), both for
a new number and for "Scan again", where
`replaceSession` puts the new session, key and webhook secret under the
same row, only while the row still names the old session, and removes the
old one after that write. So `phone_number_id` of an OpenWA row can
change: key nothing on it, use the row's id, and where a row goes
(Disconnect, the abandoned-connect sweep) act on the session it names at
that moment. A session that may hold a login is never replaced
(`mayHoldLogin`): one with a phone, one whose row says `connected`, or
one that was linked without the phone ever being known. Every other call
in that request takes its limit from the `StartClock`, so also a stuck
gateway is answered within 95 s (Cloudflare drops a request after 100):
pass `callMs()` to any call you add there. `openwaRequest` counts its
waits for a throttled gateway into a limit it is given. What the gateway
would not remove is answered as `leftover: true`, and the dialog adds the
sentence to whatever else it says.
After a live logout OpenWA shows a QR for ever, so
`parkIdleOpenWASessions` (`openwa-cleanup.ts`, on the health tick) lists
the gateway's sessions once and stops a once-linked number's session
when the gateway holds no phone for it, it has waited 10 minutes
(`OPENWA_PARK_AFTER_MS`) and nobody pressed Scan again in that time.
Neither path ever stops a session that holds a phone, or one that is
`authenticating` or `ready`: a stop marks the session to stay down until
an explicit start, so a linked number stopped by mistake would not come
back by itself. The sweep reads the session again just before each stop,
three sessions a tick at most, and one sweep runs at a time. Its log
lines carry the gateway's status and code, not its error text, which
quotes the session id.

A personal number records nothing once its owner is deactivated or
removed: `mayRecordFor` (`personal-owner.ts`) runs before the webhook
screens or queues and again per event, and `personal-offboarding.ts`
disconnects the number when they go.
An import stopped by an error keeps its lease for `PAUSED_RETRY_MS` like a
paused one, and a chat the database refuses 3 times (`ChatDbError`) fails.
**Personal numbers (190, 191).** An admin allows a person
(`profiles.may_connect_personal_whatsapp`) to link their own OpenWA
number: a `whatsapp_config` row with `is_personal`, owner = `user_id`, one
per person per workspace, never primary, routed or allocated to others.
`loadOpenWARow` with `ownerId` matches only that person's own number (the
self-service routes); without it, shared numbers only, so the company
"Scan again" (`/api/whatsapp/config/openwa/[configId]/start`) never
restarts a personal number: only its owner links it again, from their
profile (2026-12-14). The admin's remove and status reads pass
`includePersonal` (an admin disconnects a leaver's number, or one whose
permission is being withdrawn), and status passes `withoutQr` for a
personal number, so its QR code never reaches an admin's screen; the
numbers screen shows such a row no Scan again.
191 gives their traffic its own chats: `conversations.personal_owner_id`
(NULL = company chat), two partial unique indexes replacing 036's
(company: per contact; personal: per contact and owner),
`conversations_personal_guard`, and `can_view_personal_chat` (owner,
owner's leader, admins) in the conversations/messages policies; the old
190 channel-based visibility exception is gone. Bots, flows, automations,
integrations and the public API filter `personal_owner_id IS NULL`.
`POST /api/whatsapp/send` with `personal: true` uses the caller's
personal chat (409 `no_personal_number`); `can_use_channel` has a
personal branch and only an admin, the owner or the owner's leader sends
(`maySendFromPersonal`). History import (first link) has its own tables
and RPCs: text first, then a media phase (378's `media_*` columns,
`personal-media-recovery.ts`) that swaps the placeholders of the newest
100 messages per chat for the real files (`includeMedia`, never with
`deep`; stickers are stored as `image`, 050's CHECK has no `sticker`).
Phone sends (`message.sent`) on a personal number fetch their file through
`resolveInboundMediaUrl`; the placeholder text is only the fallback. The customer page takes the company chat as its
conversation and links personal chats apart (`splitConversations`).
`verify-personal-numbers.sql`, `verify-personal-chats.sql`,
`verify-departments.sql`.

**Reconnect reminders (391).** Only a personal number's holder is
reminded, never a company number's admins: `reconnect-reminders.ts` on the
automations cron, at 10:00 and 15:00 workspace time (team activity zone,
else Asia/Dubai), sent within 2 hours of that time and only for a number
already down then (`whatsapp_config.updated_at` at or before the slot's
start) and down for at least 30 minutes; outside 10:00-12:00 and
15:00-17:00 nothing is sent. A
number never linked (`connected_at` NULL) or a deactivated holder is
skipped. The `whatsapp_reconnect_reminders` (config_id, slot_key) insert is
the once-per-slot claim; only the winner writes the
`whatsapp_reconnect_reminder` bell (which pushes). An unread one also opens
the dashboard pop-up (`lib/whatsapp/reconnect-popup.ts`: active workspace,
newest only, not on Settings → Profile, not during a call, and only on a
read of the number made after its last hold, never once it reads
`connected`); the My WhatsApp card marks them read once it sees the number
linked. A bell 'lost' on the network keeps its claim (only a refusal with a
code gives it back), and the push keeps 6 hours (`ttlFor`). Re-running 308 restores the old `push_bell_url`: re-run 391.

**Credentials (migration 285).** No session reads `access_token`,
`verify_token` or `app_secret`: the columns are not granted. Never
`select('*')` from `whatsapp_config` through a session. Read the visible
columns with the caller's client (RLS decides the rows), then
`withChannelSecrets()`; `loadChannels` and `loadOpenWARow` already do.

**`whatsapp_config` is written by the server only** (322): no session holds
INSERT/UPDATE/DELETE. A route checks `requireRole('admin')`, then writes with
`personalNumbersAdmin()` (or its own service-role client) and
`.eq('account_id', ctx.accountId)` on every statement, with the account of
that same check, never a second profile read. A personal number is renamed or
switched only by its person or the workspace owner; an admin may still remove
one (`DELETE config/openwa/[configId]`: revoking the permission and a leaver
need it). `set_channel_members`, `set_channel_teams`, `set_channel_access`
(3 arguments) and `set_primary_channel` are SECURITY DEFINER by `ALTER` in
322: a file that restates one puts it back, so re-run 322 after it. Another
workspace's row refuses a scan only while it is `connected` with a
`connected_at`.

**Send guard (188, 360).** `meta-health/check-send.ts` (`checkSend`) is the one entry
point for guarded sends (broadcasts, automation templates, HR, desk digests,
CSAT, call service details); rules live in `guard.ts`. Enforce is off by
default. It must never block an agent's inbox reply, and a log failure never
stops a session reply or a utility template. Runbook:
`docs/runbook-meta-restriction.md`. Retention (370): the automations cron
deletes `send_protection_decisions` older than 90 days daily through
`send_protection_decisions_purge`, the one DELETE the append-only trigger
lets through (a transaction-local setting only the purge sets).
