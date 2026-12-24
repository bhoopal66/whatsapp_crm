# Public API (`/api/v1`)

The public API lets you drive your Taamul Connect instance from your own
scripts and automations — send messages, manage contacts, launch
broadcasts — without going through the dashboard UI.

> **Status:** stable. Authentication, scopes, rate limiting, the
> messages / contacts / conversations / broadcasts endpoints, and
> outbound event [webhooks](#webhooks) all ship now.

## Authentication

Every request authenticates with an **API key**, sent as a bearer
token:

```
Authorization: Bearer taamul_live_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

Keys are **account-scoped**: a key acts on exactly one account, the
one it was created in. There is no cross-account access.

Keys issued before the rename carry a `wacrm_live_` prefix. They
remain valid — only the prefix on **newly created** keys changed, and
the prefix is not a secret or a scope. Rotate at your convenience.

### Creating a key

In the dashboard: **Settings → Integrations → API keys → New API key**. Only
**admins and owners** can create keys.

1. Give the key a name (after the integration that will use it).
2. Grant the **scopes** it needs — nothing more (see below).
3. Copy the key. **The full key is shown exactly once.** Taamul Connect
   stores only a SHA-256 hash, so it can never be shown again. If you
   lose it, revoke it and create a new one.

### Revoking a key

**Settings → Integrations → API keys → Revoke.** Revocation is effective on the
key's next request. Revoked keys stay in the list as an audit trail.

## Scopes

A key can do only what its scopes allow — independent of who created
it. Grant the minimum.

| Scope                        | Allows                                                   |
| ---------------------------- | -------------------------------------------------------- |
| `messages:send`              | Send WhatsApp messages                                   |
| `messages:read`              | Read messages and delivery status                        |
| `contacts:read`              | List and read contacts                                   |
| `contacts:opt_out`           | Record that a customer asked not to be messaged (cannot undo it) |
| `contacts:write`             | Create and update contacts                               |
| `conversations:read`         | List and read conversations                              |
| `conversations:assign`       | Assign conversations to team members                     |
| `calls:read`                 | List and read phone calls (no recordings, no call notes) |
| `calls:coaching`             | With `calls:transcripts`: include our agent's coaching in call analyses |
| `calls:transcripts`          | Read call transcripts (each read is logged against the key's creator) |
| `conversations:tag`          | Set a conversation's chat tag (runs your chat tag automations) |
| `broadcasts:send`            | Launch broadcast campaigns                               |
| `broadcasts:read`            | List broadcast campaigns and their delivery counts       |
| `webhooks:manage`            | Register and manage outbound webhooks                    |
| `compass_contacts:read`      | Read customers synced from Taamul Compass                |
| `compass_contacts:write`     | Sync customers from Taamul Compass                       |
| `compass_notifications:send` | Send Compass status notifications (Whapi only)           |
| `submission_groups:read`     | Read a submission's WhatsApp group                       |
| `submission_groups:write`    | Open a submission's WhatsApp group and report its status |
| `deals:read`                 | List and read pipelines and deals                        |
| `deals:write`                | Change deals: stage, status, value, close date, owner    |
| `tasks:read`                 | List and read tasks                                      |
| `tasks:write`                | Create, complete and change follow-up tasks              |
| `templates:read`             | List message templates and whether they can be sent      |
| `members:read`               | List the team: names, roles and teams (no emails or phone numbers) |
| `cases:read`                 | Read bank application cases the key's creator can open: stage, outcome, missing documents (no notes or files) |
| `case_withdrawals:sync`      | Compass's key only: read submitted customer withdrawals and report whether Compass recorded them              |
| `activities:read`            | List and read logged calls, meetings and messages on deals and contacts |
| `activities:write`           | Log calls, meetings and messages on deals and contacts (and remove ones logged through the API) |

A key with **no scopes** still authenticates and can call
`GET /api/v1/me` — useful for verifying a key works.

## Response envelope

Every response uses one of two shapes:

```jsonc
// success
{ "data": { /* ... */ } }

// failure
{ "error": { "code": "forbidden", "message": "This API key is missing the 'messages:send' scope" } }
```

Branch on `error.code` (stable); `error.message` is for humans and
may be reworded.

| Status | `code`         | Meaning                                                                             |
| ------ | -------------- | ----------------------------------------------------------------------------------- |
| 401    | `unauthorized` | Missing / malformed / unknown / revoked / expired key, or its workspace is archived |
| 403    | `forbidden`    | Valid key, but missing the required scope                                           |
| 429    | `rate_limited` | Per-key rate limit exceeded                                                         |
| 429    | `number_daily_limit` | `POST /api/v1/messages` would start a new chat on a phone (Whapi or OpenWA) number that has reached its daily new-chat limit, with the workspace's hard restrictions on. Replies to existing chats still go out; new chats can start again tomorrow |
| 400    | `bad_request`  | Malformed input                                                                     |
| 404    | `not_found`    | No such resource                                                                    |
| 409    | `conflict`     | `POST /api/v1/conversations/{id}/assign`: the chat was reassigned since `expected_assigned_to`. `PATCH /api/v1/deals/{id}`: the deal changed since `if_updated_at` (or while the change was being written); read it again |
| 409    | `idempotency_key_reused`, `in_progress`, `delivery_unconfirmed` | `POST /api/v1/messages` or `/api/v1/broadcasts` with an idempotency key, below |
| 500    | `internal`     | Server error                                                                        |
| 503    | `unavailable`  | The key could not be checked (the database did not answer). Says nothing about the key and is not counted as a bad one; nothing was done. Retry after `Retry-After` seconds |

## Rate limits

Requests are limited **per key**: **120 requests per minute**. On a
`429`, these headers tell you when to retry:

- `Retry-After` — seconds until the window resets
- `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`

A client IP that presents 5 unknown, revoked or expired keys (or keys of
an archived workspace) in a row, or 20 in 10 minutes, gets the same
`429 rate_limited` for 15 minutes (`Retry-After` says when), whatever
key it sends. This needs the
deployment's client-IP header; see `docs/security.md`.

The per-key count is kept in the database (the edge store of migration
084, scope `api.key`), so every instance of the app spends the same 120 a
minute, however many run (Vercel, replicas). It is a sliding window: a
refused request's `Retry-After` says when the oldest request in the last
minute leaves it. If that store cannot be reached, each instance falls
back to counting on its own until it can.

## Endpoints

### `GET /api/v1/me`

Returns the account a key is bound to and the scopes it carries.
Requires only a valid key (no scope). Use it to verify a key works
and to discover its scopes.

```bash
curl https://your-crm.example.com/api/v1/me \
  -H "Authorization: Bearer taamul_live_xxx"
```

```json
{
  "data": {
    "account": { "id": "…", "name": "Acme Inc" },
    "key": { "id": "…", "scopes": ["messages:send"] }
  }
}
```

### `POST /api/v1/messages`

Send a WhatsApp message to a phone number. Scope: `messages:send`. You
pass an **E.164 number**, not an internal id — the endpoint
finds-or-creates the contact + conversation, then sends.

`to` is the recipient's number in international format with the country
code (`+971501234567`; spaces, dashes and brackets are fine, a leading
`00` is not). An existing contact is matched by number, whatever format
it was saved in; a trunk `0` typed after the country code is dropped
before matching. A number with no contact yet creates one, and it must
pass the same check as `phone` on `POST /api/v1/contacts`; otherwise the
request fails with `400 bad_request`, nothing is created or sent, and
the message names the problem (e.g. `'to' "501230043" is too short.
Include the country code, e.g. +971 50 123 4567`). Spreadsheet notation
(`9.71505E+11`), a `.0` decimal suffix and letters in the number (other
than a `tel:` prefix — so `whatsapp:+971…` is refused) are refused even
for an existing contact. The new contact's number is stored as digits
only, with a trunk `0` after the country code removed
(`+44 (0)7700 900123` → `447700900123`).

```bash
curl -X POST https://your-crm.example.com/api/v1/messages \
  -H "Authorization: Bearer taamul_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{ "to": "+14155550123", "type": "text", "text": "Hi 👋" }'
```

`type` is `text` (default), `template`, or a media kind (`image` /
`video` / `document` / `audio`). Media needs `media_url` (and optional
`filename`); `text` doubles as the caption. `media_url` must be an
absolute `https://` URL (at most 2048 characters, no embedded
credentials) — anything else is a `400`. The one exception is an object
in the install's own public Supabase Storage bucket, which a
self-hosted dev install may serve over plain `http://`. `template`
needs a `template` object:

```jsonc
{
  "to": "+14155550123",
  "type": "template",
  "template": {
    "name": "order_update",
    "language": "en_US",
    "params": ["A123"], // positional body vars, or a structured object
  },
  "reply_to_message_id": "<uuid>", // optional; must be in the same conversation
}
```

Every value in `params` must be a string or a number (a number is sent as
its text), as must `body`, `headerText` and `buttonParams` in the structured
object. Anything else (`null`, a boolean, an object) is `400 bad_request`
naming the value, and nothing is sent.

Response (201):

```json
{
  "data": {
    "message_id": "…",
    "whatsapp_message_id": "wamid.…",
    "conversation_id": "…",
    "contact_id": "…",
    "contact_created": true
  }
}
```

Domain error codes beyond the table above: `whatsapp_not_configured`
(400), `whatsapp_error` (502 — the request reached the WhatsApp gateway and it rejected the
send), `template_malformed` (500), `customer_opted_out` (422 — the
customer opted out of messages or is marked do-not-contact, on this
contact or another one with the same number; nothing was sent. Don't
retry).

**Sent but not saved.** When WhatsApp took the message and the CRM could
not save it, the answer is still `201`: `message_id` is `null`,
`whatsapp_message_id` is the sent message's and `data.warning` is
`"not_recorded"`. Don't send it again.

**Sending once.** Pass an `Idempotency-Key` header (or an
`idempotency_key` field in the body; 1 to 200 printable ASCII characters,
one per message) and a request that is repeated, because its answer was
lost, never sends the message twice. Keys belong to the API key and are
remembered for 30 days, or until the message or its contact is deleted.
Without a key every request sends.

| Repeat of                             | Answer                                                                                         |
| ------------------------------------- | ---------------------------------------------------------------------------------------------- |
| a message that was sent               | `200`, the first answer again with `"replayed": true`. Nothing is sent                         |
| a request that certainly did not send | the message is sent now (a refusal such as `customer_opted_out` is asked again)                |
| a request still running               | `409 in_progress` with `Retry-After`                                                           |
| a request whose outcome is unknown    | `409 delivery_unconfirmed`. It may have reached the customer, so this key never sends it again |
| another message with the same key     | `409 idempotency_key_reused`. Nothing is sent                                                  |

With a key, a first request whose outcome is unknown (the gateway timed
out, say) is answered `409 delivery_unconfirmed` too. `503 unavailable`
means the key could not be recorded and nothing was sent: repeat it with
the same key.

### `GET /api/v1/contacts`

List contacts, newest first. Scope: `contacts:read`. Paginated (see
[Pagination](#pagination)). Optional filters: `?search=` (matches name
or phone), `?opted_out=true` / `false`, `?lead_source=` (one of the
values below) and `?created_since=` (ISO 8601 with a time zone, e.g.
`2026-12-05T08:00:00Z`; write a `+` offset as `%2B`, since a bare `+` in
a query string is a space). A filter value that is not valid, or a
filter given twice, is `400 bad_request`.

```json
{
  "data": [
    {
      "id": "…",
      "phone": "+14155550123",
      "name": "Jane Doe",
      "email": null,
      "company": "Acme",
      "avatar_url": null,
      "tags": [],
      "opted_out_at": null,
      "lead_source": "ad",
      "created_at": "…",
      "updated_at": "…"
    }
  ],
  "meta": { "next_cursor": "…" }
}
```

`opted_out_at` is when the customer asked not to be messaged, or `null`.
Broadcasts skip a contact that has it (see
[`POST /api/v1/broadcasts`](#post-apiv1broadcasts)).

`lead_source` is where the contact came from: `ad`, `web_form`,
`broadcast`, `manual`, `import`, `compass` or `other`, or `null` when
unknown. It can be set when a contact is created
(`POST /api/v1/contacts`) and is not editable here afterwards.

**Contact tags are retired.** Conversations carry a chat tag instead
(see [`GET /api/v1/conversations`](#get-apiv1conversations)). Until a
future API version drops it, `tags` stays in every contact, always
`[]`, and `?tag=` is still accepted but always returns an empty page.

### `POST /api/v1/contacts`

Create a contact. Scope: `contacts:write`. `phone` (international
format with the country code, e.g. `+971501234567`) is required. It is
refused with `400 bad_request` when it has no country code (a leading
single `0`); fewer than 10 or more than 15 digits (UAE `800` toll-free
numbers, which can be shorter, excepted); more than 64 characters;
spreadsheet notation (`9.71505E+11`) or a `.0` decimal suffix;
characters other than digits, spaces and `+ ( ) - . /` (a `tel:` prefix
is fine, and invisible direction marks are ignored); a +971 number that
is not a mobile (`+971 5x` and 7 more digits), a landline (`+971` and 8
digits) or a 600/800 service number; or any other number that does not
fit the numbering plan of the country code its first digits spell (so
`98765 43210` is refused, not read as +98). The message says which. A
leading `00` is read as `+`, and a trunk `0` right after the country
code (`+971 050…`, `+44 (0)7700…`, `+966 05…`) is removed, except where
numbers really start with 0 (`+39 06…`). A number saved without its country code would take the
customer's inbound messages while replies went nowhere. The stored
number is the digits only;
`name`, `email` and `company` are optional. `lead_source` is optional too:
one of `ad`, `web_form`, `broadcast`, `manual`, `import`, `compass` or
`other` (anything else is `400 bad_request`); left out, it stays `null`,
and it is stored only when this call creates the contact (an existing
contact is returned unchanged). The response carries `lead_source`. A `tags` field is accepted
and ignored (contact tags are retired). **Find-or-create by phone:** an existing
match returns `200` with the existing contact; a new contact returns
`201`. The response body is the serialized contact (same shape as the
list rows above).

### `GET` / `PATCH /api/v1/contacts/{id}`

Read or update one contact. Scopes: `contacts:read` / `contacts:write`.
`PATCH` updates only the fields you send (`name`, `email`, `company`).
A `tags` field is accepted and ignored (contact tags are retired). A
contact in another account returns `404`.

### `GET /api/v1/conversations`

List conversations, newest first. Scope: `conversations:read`.
Paginated. Optional filters:
- `?status=` (`open` / `pending` / `closed`; any other value is a
  `400`, as is a filter given twice) and `?contact_id=`;
- `?assigned_to=`: the assigned agent's user id, or `none` for
  unassigned chats;
- `?chat_tag_id=`: a tag id from [`GET /api/v1/chat-tags`](#get-apiv1chat-tags),
  or `none` for untagged chats; `?chat_sub_tag_id=`;
- `?last_message_since=`: only chats with a message at or after this
  time (ISO 8601 with a time zone, e.g. `2026-12-05T08:00:00Z`; write a
  `+` offset as `%2B`, since a bare `+` in a query string is a space);
- `?unread=true` (or `false`): chats with (or without) unread customer
  messages.

A filter value that is not valid is `400 bad_request`, never ignored.
Each conversation embeds its contact and names its chat tag:

```json
{
  "data": [
    {
      "id": "…",
      "contact_id": "…",
      "status": "open",
      "assigned_agent_id": null,
      "last_message_text": "Is the offer still on?",
      "last_message_at": "…",
      "unread_count": 1,
      "chat_tag": {
        "id": "…",
        "name": "Interested customer",
        "color": "#16a34a"
      },
      "chat_sub_tag": { "id": "…", "name": "ADCB", "color": "#2563eb" },
      "created_at": "…",
      "updated_at": "…",
      "contact": {
        "id": "…",
        "phone": "+14155550123",
        "name": "Jane Doe",
        "email": null,
        "company": "Acme",
        "tags": [],
        "opted_out_at": null
      }
    }
  ],
  "meta": { "next_cursor": "…" }
}
```

`chat_tag` is the conversation's tag and `chat_sub_tag` the sub-tag
under it, each `{ id, name, color }` or `null`. A sub-tag only ever
appears with the tag it belongs to. The embedded contact has the same
`tags` (always `[]`) and `opted_out_at` as on the contact endpoints.

Chats on staff members' personal WhatsApp numbers are private: they never
appear in the conversation endpoints (a personal chat's id answers `404`),
in its messages, or in webhook deliveries. A task set on a personal chat
is as private as the chat: the task endpoints never list it, and its id
answers `404` to a read or a change.

Everything else is read as an admin of the workspace reads it. Contacts
are workspace-wide: a person who has only ever written to a staff
member's personal number is still a contact here (name and phone),
without that chat. Chats the workspace handles in its HR inbox are
conversations like any other: give `conversations:read` and
`messages:read` only to an integration that may read them.

### `POST /api/v1/contacts/{id}/opt-out`

Scope: `contacts:opt_out`. Records that the customer asked not to be
messaged: it sets `opted_out_at` and answers the contact. No body (or
`{}`); any field is `400 bad_request`.

It works only one way. No API clears an opt-out: taking a customer back
is an admin's decision in Taamul Connect. A contact already opted out is
answered unchanged, so a repeat is safe.

From then on, as for an opt-out the AI bot records: every broadcast
leaves the customer out, a single message to them is refused
(`customer_opted_out`), and the `contact.opted_out` webhook is sent once.
A contact of another workspace is `404`.

### `GET /api/v1/conversations/{id}`

Read one conversation, in the same shape as the list rows. Scope:
`conversations:read`. `404` if it belongs to another account.

### `POST /api/v1/conversations/{id}/assign`

Scope: `conversations:assign`. Hands the chat to a team member, or
releases it, and answers the conversation as it is now.

| Field | |
|---|---|
| `assigned_to` | Required: the user id of an active agent, team leader, admin or owner of this workspace, or `null` to unassign |
| `expected_assigned_to` | Optional: the `assigned_agent_id` you last read (`null` for unassigned). If the chat has been reassigned since, nothing changes and the answer is `409 conflict`, unless it already holds `assigned_to` |

It works like the inbox's Assign menu:
- the assignee is notified;
- the AI bot stands down on the chat;
- the contact's owner follows the chat.

It is an explicit assignment by the caller; automatic round-robin
assignment stays the app's own. A personal chat answers `404`, as
everywhere in this API. Sending the same assignee again changes
nothing.

### `GET /api/v1/calls`

Scope: `calls:read`. The workspace's calls with customers, newest
first, keyset-paginated. Each call: `{ id, direction (inbound |
outbound), status, missed, disposition, remote_number, our_number,
agent: { user_id, name } | null, contact_id, conversation_id, deal_id,
started_at, answered_at, ended_at, ring_seconds, talk_seconds,
recording }`.
- `missed` is an inbound call nobody answered (no answer, busy,
  voicemail, abandoned).
- `disposition` is the outcome the agent picked (`interested`,
  `docs_requested`, `call_back`, `not_eligible`, `wrong_number`) or
  `null`.
- `recording` says whether a recording exists (`none`, `pending`,
  `fetched`, `held`, `failed`); the recording itself is never served.
- `conversation_id` is `null` when the call has no chat, and also when
  its chat is on a staff member's personal number: the API never names
  one, and filtering by such a chat's id answers an empty list.

Filters: `contact_id`, `conversation_id`, `deal_id`, `agent` (a user
id), `direction`, `status`, `missed` (`true` / `false`), `since` and
`until` (on `started_at`, ISO 8601 with a time zone).

Left out on purpose: the agent's call note, calls between colleagues,
and calls erased for privacy or past retention.

### `GET /api/v1/calls/{id}`

Scope: `calls:read`. One call, as above, plus `transcript`: `none`,
`working`, `done` or `failed`.

### `POST /api/v1/calls/{id}/transcript`

Scope: `calls:transcripts`. The call's transcript:
`{ status: "done", text, language }`, or `{ status }` (`none`,
`working`, `failed`) when there is no text to read. It is opened the
way the app opens it:
- the read is first written to the **call access log** (action
  `transcript`), naming the member who created the key and the key
  itself; owners and admins see that log;
- it is refused with `409 conflict` when the recording can no longer be
  opened (held, erased, past retention, a bank's number while those are
  excluded), and no text is sent;
- a key reads transcripts on its creator's standing: the creator must
  still be an active owner, admin or call reviewer, else `403`;
- the answer is never cached (`Cache-Control: no-store`).

It is a POST because it writes the log. A transcript is the customer's
own words: give this scope only to a client you would let read your
call recordings, and only when it needs them.

### `POST /api/v1/calls/{id}/analysis`

Scope: `calls:transcripts`. The call's saved sales analysis, made in
Taamul Connect from its transcript (**Analyse call** under the
transcript; the API does not run one). `{ status: "none" }` when the
call has not been analysed (`GET /api/v1/calls/{id}` shows `analysis`:
`none` or `done`), otherwise `{ status: "done", analysis }`:

```json
{
  "insights": {
    "sentiment": { "overall": "positive", "summary": "…" },
    "key_phrases": ["…"],
    "pain_points": ["…"],
    "opportunities": ["…"],
    "competitor_mentions": ["…"],
    "engagement": { "level": "high", "summary": "…" },
    "next_steps": [{ "owner": "us", "action": "…", "when": "by Thursday" }]
  },
  "coaching": null,
  "coaching_included": false,
  "locale": "en",
  "analysed_at": "…"
}
```

It is opened exactly as the transcript is: the read is first written to
the call access log against the key's creator and the key, it is
refused with `409` when the recording can no longer be opened, the
creator must still be an active owner, admin or call reviewer (`403`),
and the answer is never cached.

`coaching` (`{ score, strengths, improvements }`, the score out of 10)
is about our team member, not the customer. It is included only when
the key also holds **`calls:coaching`**, and never for a call taken by
the member who created the key (in the app, an agent never sees their
own score). `coaching_included` says whether it was considered.

### `GET /api/v1/chat-tags`

Scope: `conversations:read`. The workspace's chat tags, the labels the
team uses to mark where a chat stands. Main tags in display order, each
`{ id, name, color, hint, sub_tag_title, sub_tags: [{ id, name, color }] }`.
`hint` is the admin's "when does this tag apply" text (or `null`);
`sub_tag_title` captions the sub-tags (e.g. "Bank"). Admins define tags
in **Settings → Chat tags**; the API only reads them.

### `PUT /api/v1/conversations/{id}/chat-tag`

Scope: `conversations:tag`. Sets or clears the chat's tag and sub-tag,
as an agent does from the chat header, and answers the conversation as
it is now.

| Field | |
|---|---|
| `chat_tag_id` | Required: a main tag id, or `null` to clear the tag and sub-tag |
| `chat_sub_tag_id` | Optional: a sub-tag of that main tag, or `null` to clear it. Left out, the chat keeps its sub-tag while the main tag is unchanged, and loses it when the main tag changes |
| `expected_chat_tag_id` | Optional: the chat's main tag id as you read it (`null` if untagged). If the tag has changed since, nothing changes and the answer is `409 conflict`, unless the chat already has `chat_tag_id` |

A tag that is gone, a sub-tag of another tag, or a sub-tag used as a
main tag is `400 bad_request`. A personal chat answers `404`.

A change works as it does in the app: the workspace's **chat tag
automations** run (and may message the customer), and Jev's tag
suggestion on the chat is cleared. Setting the tags the chat already
has changes nothing and runs no automation.

### `GET /api/v1/conversations/{id}/messages`

List a conversation's messages, newest first. Scope: `messages:read`.
Paginated. Each message includes its `direction` (`inbound` /
`outbound`), `status` (delivery state), `whatsapp_message_id`, and
`content_*`. The conversation is verified to belong to your account
first (`404` otherwise). A file's `media_url` is a link that works for
24 hours: download the file rather than storing the link, and read the
message again for a new one. It is `null` when no link could be made,
and for a stored link that is not a public `https` address.

### `POST /api/v1/broadcasts`

Launch a template broadcast to a list of recipients. Scope:
`broadcasts:send`. The broadcast + its recipient rows are persisted
immediately and the sends fan out in the background, so the call
returns fast — poll `GET /api/v1/broadcasts/{id}` for progress.

```bash
curl -X POST https://your-crm.example.com/api/v1/broadcasts \
  -H "Authorization: Bearer taamul_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{
        "name": "July promo",
        "template_name": "promo_july",
        "template_language": "en_US",
        "recipients": [
          { "to": "+14155550123", "params": ["Jane"] },
          { "to": "+14155550124" }
        ],
        "flow_id": "3f2c…",
        "reply_assignee_id": "9b1e…"
      }'
```

Recipients are capped at **1000 per request** — split larger sends.
Each recipient's `to` must pass the same rule as `phone` on `POST
/api/v1/contacts`, even when a contact with that number already exists
(unlike `POST /api/v1/messages`, which still reaches an existing contact
saved in an older format). A number that fails it is dropped and
counted as `rejected`, and no contact is created for it; accepted
numbers are sent in normalized form (digits only, with the country
code, a trunk `0` after it removed). If every recipient is rejected the
call is `400 bad_request` and the message names the first problem. A
contact this call creates gets `lead_source` `broadcast`; an existing
contact's is left as it is.

Every value in a recipient's `params` must be a string or a number, as on
`POST /api/v1/messages`. Anything else is `400 bad_request` naming the
value; nothing is persisted or sent.

A recipient whose contact opted out of messages (`opted_out_at` set) is
skipped: it is not sent to and is counted in neither `accepted` nor
`rejected`. If every recipient with a valid number has opted out, the
call is `400 bad_request` ("Every recipient with a valid phone number
has opted out of messages.") and nothing is sent.

`flow_id` (optional) names an **active Flow** to start for each
recipient on their first reply to this campaign, so the broadcast
continues as a guided conversation — see
[campaign-journeys.md](./campaign-journeys.md). The reply is seeded
into the run's variables (`campaign_reply`, `campaign_reply_id`). A
flow that does not belong to the account is `404 flow_not_found`; a
draft or archived one is `400 flow_not_active`. Nothing is persisted
in either case.

`reply_assignee_id` (optional, an auth user id as in `GET
/api/v1/members`, or `null`) names the staff member each recipient's
**first reply** to this campaign is assigned to, as **Who gets the
replies** does in the broadcast wizard (migration 404). It must be an
active agent, team leader, admin or owner of the workspace; anyone else
(a viewer, someone deactivated, someone outside the workspace, or not a
uuid, an empty string included) is `400 bad_request` and nothing is
persisted. A chat that an
active colleague already holds stays with them; if the person is
deactivated or made a viewer before a reply comes, that reply follows
the usual assignment rules. The person cannot be changed once the
campaign exists. The answer's `reply_assignee_id` says who was set:
`null` when nobody was named, and also in the rare case that the person
could not be recorded, when the replies follow the usual rules.

A template with an image, video or document header and no stored media
is `400 template_media_missing` when the account's broadcasts go to its
Meta number (Meta rejects every such send). Nothing is persisted. Add the
header media to the template in Settings → WhatsApp → Templates.

Response (202):

```json
{
  "data": {
    "broadcast_id": "…",
    "status": "sending",
    "total_recipients": 2,
    "accepted": 2,
    "rejected": 0,
    "reply_assignee_id": "9b1e…"
  }
}
```

**Creating once.** Every recipient is looked up before the answer, so a
large request can outlast a client's timeout and still send. Pass an
`Idempotency-Key` header (or an `idempotency_key` field), as on `POST
/api/v1/messages`, and repeat the same request with the same key: it never
creates a second campaign. Keys belong to the API key, are separate from
those of messages, and are remembered for 30 days. Without a key every
request creates a campaign.

| Repeat of                                | Answer                                                                                                 |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| a request that created its campaign      | `200`, the first answer again with `"replayed": true`. Nothing is created; poll the broadcast          |
| a request that certainly did not         | the campaign is created now                                                                            |
| a request still running                  | `409 in_progress` with `Retry-After`                                                                   |
| a request whose outcome is unknown       | `409 delivery_unconfirmed`. The campaign may exist (see the dashboard); this key never creates it again. A creation the database refused is a `500`, and can be repeated |
| another broadcast with the same key      | `409 idempotency_key_reused`. Nothing is created                                                       |

`503 unavailable` means the key could not be recorded and nothing was
created: repeat it with the same key.

### `GET /api/v1/broadcasts`

List campaigns, newest first, keyset-paginated. Scope: `broadcasts:read`
or `broadcasts:send`. Filters: `status` (`draft` | `scheduled` |
`sending` | `sent` | `failed` | `stopped`) and `since` (created at or
after, ISO 8601 with a time zone); a bad or repeated value is
`400 bad_request`. Each campaign:

```json
{
  "id": "…", "name": "July promo",
  "template_name": "promo_july", "template_language": "en_US",
  "status": "sent", "scheduled_at": null,
  "total_recipients": 120, "sent_count": 118, "delivered_count": 112,
  "read_count": 90, "replied_count": 14, "failed_count": 2,
  "reply_assignee_id": null,
  "created_at": "…", "updated_at": "…"
}
```

Counts only: the list never names who a campaign went to. A recipient's
own messages are read through their conversation.

### `GET /api/v1/broadcasts/{id}`

Broadcast status + counts, in the shape above. Scope: `broadcasts:read`
or `broadcasts:send`. `status` moves
`sending` → `sent`, or `failed` when every recipient failed;
`delivered_count` / `read_count` keep climbing as delivery webhooks
arrive. `status` can stay `sending` after a failure of the sending
number itself (a revoked or expired access token, a logged-out number,
a lapsed subscription): delivery stops at the first recipient that hit
it and the rest stay pending. A campaign interrupted that way, or by a
restart, is continued automatically by the broadcast cron, at the
earliest half an hour later and for 7 days after it was created, once
the number can send again and only between 08:00 and 21:00 in the
workspace's time zone (Team activity's; Asia/Dubai when none is saved).
Sending right after your request is not held to those hours. No recipient is sent to twice, so don't
create it again. Someone can also resume it from the dashboard at any
time, which is the only way after the 7 days; the API has no resume.
`failed` can follow `sent`: WhatsApp can accept a send and report it
failed later, and a campaign in which every recipient failed that way
moves to `failed`. `sent` and `failed` are final unless someone resumes
or retries the campaign from the dashboard, which moves it back to
`sending`. `reply_assignee_id` is the person its first replies go to,
or `null`. `404` for another account's broadcast.

### `POST /api/v1/submission-groups`

Open a submitted case and, when the workspace has WhatsApp groups
switched on, its WhatsApp group on one of the workspace's phone numbers. Scope:
`submission_groups:write`. The behaviour is described in
[submission-groups.md](submission-groups.md).

**WhatsApp groups off (the default, migration 136).** The workspace
setting **Settings → Cases → Open a WhatsApp group for each submission**
decides what a *new* submission gets. Off, the call opens the case only
and the group answers `whatsapp.mode: "none"`, `channel_id: null` and
`whatsapp.pending: false`. No phone number is needed, so
`no_whapi_number` is never returned and a `channel_id` in the body is
ignored; nothing is sent to the customer, so
`consent_required` is never returned either. The answer is `201` for a
new submission and `200` for a repeat, never `202`. Staff emails are
checked as below. On, everything below applies and new groups answer
`whatsapp.mode: "group"`. A submission keeps the mode it was opened
with; changing the setting affects only later submissions.

If the contact and bank already have an open **lead** (a case opened in the
CRM before submission, see [cases.md](cases.md)), the new group attaches to
that lead's case. Otherwise a new case starts at the bank's first submission
stage (**Submitted** by default).

```bash
curl -X POST https://your-crm.example.com/api/v1/submission-groups \
  -H "Authorization: Bearer taamul_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{
        "submission_id": "SUB-10482",
        "customer": { "phone": "+971501234567", "name": "Jane Doe" },
        "agent_email": "agent@example.com",
        "coordinator_email": "coord@example.com",
        "team_lead_email": "lead@example.com",
        "coordinator_phone": "+971507654321",
        "subject": "Jane Doe - SUB-10482"
      }'
```

Required: `submission_id` (1 to 128 characters), `customer.phone` (same
rule as `phone` on `POST /api/v1/contacts`) and `agent_email`. Optional:
`customer.name` (up to 200), `coordinator_email`, `team_lead_email`,
`coordinator_phone` (the extra WhatsApp participant), `subject` (up to
100; default `<name or phone> x Taamul Credit`) and `channel_id` (a phone
number the agent may use). Leave `channel_id` out: the workspace's phone
numbers make the groups one after another, and the one you name is used only
when an admin has switched that off. The `channel_id` in an answer is the
number of the group, and can change until `whatsapp.pending` is `false`. Each
email must belong to a live agent, team leader, admin or owner of the
key's workspace, and no person may fill two fields. When a WhatsApp
group is opened and `bank` is given, the bank's coordinators who have a
saved WhatsApp number are added to the group automatically, and every
coordinator of the bank joins the access list with the `coordinator`
label: up to 5 coordinator numbers in all, `coordinator_phone`
included.

The call is idempotent per `submission_id`: a repeat returns the existing
group unchanged (`200`), finishing its WhatsApp group if still pending
(`202` if it is still pending afterwards).
`201` for a new group. `202` when WhatsApp could not create the group yet
(`whatsapp.pending: true`, `whatsapp.error` set); it is retried
automatically. Since migration 457 a number makes at most one WhatsApp
group every 10 minutes (4 an hour, 20 a day), since 476 none in the
workspace's quiet hours, and since 477 two groups of a workspace are made
at least 15 minutes apart, 30 while a phone that makes them was linked less
than eight days ago. So in a burst or at night most new
submissions answer `202` with a `whatsapp.error` that says when the
next group can be made (`Waiting for this number: it can make its
next group at <time>`). They are made in turn; don't send them again, and
no `submission_group.failed` event is sent for that wait. After its phone
was linked, a number makes none for 24 hours and then at most one an hour
and 5 a day for a week, so that wait can last days. While no number that can
make the group is connected, `whatsapp.error` is
`the WhatsApp number is disconnected`.

```json
{
  "data": {
    "id": "…",
    "submission_id": "SUB-10482",
    "status": "ACTIVE",
    "submission_status": null,
    "channel_id": "…",
    "contact_id": "…",
    "whatsapp": {
      "mode": "group",
      "group_id": "120363000000000000@g.us",
      "invite_link": "https://chat.whatsapp.com/…",
      "pending": false,
      "refused_participants": [],
      "invite_sent": false,
      "invite_sent_at": null
    },
    "access": [
      { "email": "agent@example.com", "user_id": "…", "label": "agent" },
      { "email": "coord@example.com", "user_id": "…", "label": "coordinator" }
    ],
    "created_at": "2026-10-16T09:00:00.000Z",
    "ended_at": null
  }
}
```

Optional case fields (module 018c, see [cases.md](cases.md)): `bank` (a
bank code, upper-cased, `^[A-Z0-9_]{2,32}$`; a code the workspace does not
know yet is added to its bank list), `product` (1 to 200 characters) and
`amount` (AED, a number or a numeric string, non-negative, below 10^16, at
most 2 decimals). A bad value is `400 bad_request` naming the field.
Send `amount` as a string when every digit matters: a JSON number is read
as a double, so a value past 15 significant digits can change or be refused.

Every answer that returns a group (`200`, `201`, `202`) also opens the
group's case and carries it:

```json
{
  "case": {
    "id": "…",
    "created": true,
    "stage": "Submitted",
    "bank": "ADCB",
    "product": "Personal loan",
    "amount": "150000.50"
  }
}
```

`created` is `false` when the case already existed; a repeat call fills only
case fields that are still empty and never overwrites one. `amount` is a
decimal string. `case` is `null` when the case step failed: it never fails
the request.

`refused_participants` lists numbers WhatsApp would not add;
`invite_sent` is `true` when the customer was refused and the invite link
was sent to them 1:1 by this call; `invite_sent_at` is when the invite
link went out (recorded on the group, so `GET` and `PATCH` return it too;
`null` when none was sent). Errors: `400 bad_request`; `409 consent_required`
(the customer opted out or is do-not-contact); `422 unknown_user` (the
message names the field), `duplicate_user` (the same person under two labels, except agent and
coordinator: that is a case the coordinator filed, opened with no group),
`no_whapi_number` (the workspace has no phone number: neither Whapi nor
OpenWA). A `channel_id` the agent may not use is not
refused: the case opens with `whatsapp.mode: "none"`, as does a case whose
agent is an owner or admin.

### `GET /api/v1/submission-groups/{submission_id}`

The case's group, in the shape above (`whatsapp.mode` is `"group"` or
`"none"`; `pending` is always `false` for `"none"`). Scope:
`submission_groups:read`.
`404 not_found` for an unknown submission or another account's.

### `PATCH /api/v1/submission-groups/{submission_id}`

Report the submission's status. Scope: `submission_groups:write`.

```bash
curl -X PATCH https://your-crm.example.com/api/v1/submission-groups/SUB-10482 \
  -H "Authorization: Bearer taamul_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{ "status": "APPROVED" }'
```

`status` is 1 to 64 characters and is stored as `submission_status`. A
final status (`FUNDED`, `UNFUNDED`, `DECLINED`, `WITHDRAWN`, `CLOSED`, and
since migration 166 `Customer Withdrawn` and `Agency Withdrawn`, and
`TERMINATED`, which close the case as Withdrawn; case, spaces and `_`
ignored) ends the group and closes its WhatsApp group (2 days later).
**Changed 2026-12-12:** `APPROVED` is no longer final. It moves an open case
to the open stage `Approved` and the group stays open, marked "Not funded"
in the CRM, until `FUNDED` or `UNFUNDED` (or another final status) ends it;
a later non-final status never moves a case off `Approved`. `FUNDED` closes
the case at Funded with outcome `Approved`; `UNFUNDED` at Unfunded with
outcome `Unfunded`; `TERMINATED` is read as a withdrawal. **Since migration 456**
(Compass's words of 2026-12-18): `Approved UF` (approved, not funded yet)
moves an open case to `Approved` like `APPROVED`; `Approved F` (approved
and funded) is final and closes the case at Funded like `FUNDED`;
`Rejected` closes at Declined; `Cancelled` (or `Canceled`) and `Agency
Withdrawal` close as Withdrawn. Any other status that names a stage
of the case's bank list (`_` read as a space, case ignored:
`UNDER_REVIEW` -> Under review) moves the case to that stage, unless the
same body sends `stage`. Response (200): the group, plus

```json
{ "data": { "…": "…", "ended": true, "closed": true, "close_deferred": false } }
```

On a `whatsapp.mode: "none"` submission a final status ends it and closes
its case, with nothing to close on WhatsApp: `closed: false`,
`close_deferred: false`.

`close_deferred: true` means a message was still being sent, the group is
held open for the closing update, or the number is disconnected; the close is
retried by the next call or the cron. On an already ENDED group nothing is
recorded and the call reports its state with `ended: false`. `404` for an
unknown submission.

The answer also carries the group's case, `case: { "id", "stage",
"outcome" }` (`outcome` is `Approved`, `Declined`, `Withdrawn` or, since
2026-12-12, `Unfunded`; `Approved` is set by closing at Funded, so a case
waiting at the stage `Approved` has none yet), or `null` when the group has no case or it could not be read
back. A group whose case could not be opened by the `POST` gets it here, with
the body's bank, product and amount; `500` when that fails again. A status the case could not take answers `500`: send it again (repeats
are safe, on an ENDED group too).
A final status moves a case not yet at a final stage to **Funded**,
**Unfunded**, **Declined**, **Withdrawn** or **Closed** (changed
2026-12-12: it used to be Approved, Declined, Withdrawn or Closed); this
also happens on an ENDED group. `GET` carries no `case`.

#### Case sync (migration 134)

`PATCH` can also report the case itself. Besides (or instead of) `status`
the body may carry `changed_at` (ISO 8601), `stage`, `outcome_reason`
(`{ code, text? }`), `bank`, `product`, `amount`, `compass_url` (https)
and `documents` (up to 100 of `{ key, status, file_ref?, received_at? }`,
`status` being `requested`, `received` or `rejected`). A body needs
`status` or at least one of these. They are applied in one call, on
active and ended groups alike, and the answer adds

```json
{
  "data": {
    "…": "…",
    "sync": { "applied": true, "rejected": [], "changes": ["stage"] }
  }
}
```

- An update whose `changed_at` is older than the last applied one is
  **stale**: `200` with `sync.applied: false, reason: "stale"`, nothing
  written. `reason: "no_case"` means the group has no case.
- A `status` a closed case did not take: `200` with
  `case_status_applied: false` and `case_status_reason: "case_closed"`.
- A refused stage or value is `422` with its code (`unknown_stage`,
  `presub_reentry`, `case_closed`, `final_stage`, `stage_not_in_bank`,
  `bank_invalid`, `product_invalid`, `amount_invalid`,
  `external_url_invalid`, `changed_at_invalid`) and writes nothing.
  A `changed_at` in the future counts as the moment it arrived (it would
  otherwise make every later update stale). Two such updates are ordered by
  arrival, retries included: send the real time.
  Refusals of one item (an outcome reason, a document) are listed in
  `sync.rejected` as `{ key, error }` and the rest still applies.
- A move to `Funded`, `Unfunded`, `Declined`, `Withdrawn` or `Closed` ends
  the group like a final `status` (changed 2026-12-12: a move to `Approved`
  no longer does). The stage can be `Approved`, which is open; from it a
  case still moves to any later stage. From a final stage only `Closed`
  is allowed (`final_stage`). An `outcome_reason` sent for the outcome
  `Unfunded`, which has no reason list, is dropped.
- The API is never blocked by the CRM's "managed in Compass" switch.

The rules, reason codes and document handling are in
[`compass.md`](compass.md#7-status-details-and-document-sync).

### `GET /api/v1/case-withdrawals`

Scope `case_withdrawals:sync` (migration 429; before 2026-12-14
`submission_groups:read`). Give this scope only to Compass's key: with it a
key also marks withdrawals done. Customer withdrawals that a
team leader approved and a coordinator submitted in the CRM, not yet
recorded by Compass, oldest first, at most 50:

```json
{ "data": [ { "id": "uuid", "submission_id": "the Compass case id",
  "reason": "text", "submitted_at": "ISO time",
  "submitted_by_email": "coordinator@…", "approved_by_email": "leader@…",
  "last_error": null } ] }
```

### `POST /api/v1/case-withdrawals/{id}`

Scope `case_withdrawals:sync` (before 2026-12-14 `submission_groups:write`,
which let any key able to write submission groups mark a withdrawal done).
Compass's answer for one pulled
withdrawal: `{ "applied": true }` when it recorded Customer Withdrawn (the
request is done), or `{ "applied": false, "error": "why" }` when it refused
(the error is kept and the withdrawal is listed again). A repeated
`{ "applied": true }` for a withdrawal already applied answers success
(the ack is idempotent). `404 not_found` for an unknown id, another
workspace's, or one no longer waiting (an `applied: false` for one
already applied included).

### `GET /api/v1/submission-groups/{submission_id}/case-file`

Scope: `submission_groups:read`. Read-only (migration 184). The case
file of the submission's case: which documents it needs, how far each
one is, and the current assembled build, if any.

```json
{
  "data": {
    "ready": true,
    "documents": [
      { "doc_key": "passport", "required": true, "status": "passed" },
      { "doc_key": "salary_certificate", "required": false, "status": "missing" }
    ],
    "build": {
      "version": 3,
      "merged": true,
      "sha256": "9f2c…",
      "built_at": "2026-11-10T09:30:00.000Z",
      "manifest": [
        { "doc_key": "passport", "renamed_name": "SUB-10482_passport_20261110.pdf", "pages": 2, "sha256": "41ab…" }
      ]
    }
  }
}
```

- `status` is `missing`, `checking` (a file is waiting for its checks),
  `passed` or `failed`. `ready` is true when every required document is
  `passed`.
- `build` is `null` while there is no current build (none yet, or the
  documents changed since the last one). `merged` says whether the build
  is one PDF or a set of renamed files; `pages` may be `null`.

Errors: `404 not_found` for an unknown submission, one of another
workspace, or one with no case.

### `GET /api/v1/submission-groups/{submission_id}/case-file/download`

Scope: `submission_groups:read`. An audited, short-lived link to the
current build (migration 184). Every call is recorded against the API
key before the link is made.

```json
{
  "data": {
    "url": "https://…/storage/v1/object/sign/case-files/…?token=…",
    "expires_at": "2026-11-10T09:40:00.000Z",
    "sha256": "9f2c…",
    "version": 3
  }
}
```

The URL is valid for 300 seconds; fetch the file straight away and
check it against `sha256`. Ask again for a fresh link rather than
storing one. Responses carry `Cache-Control: no-store`.

Errors: `404 not_found` (as above, or a key that is revoked or
expired), `409 case_file_stale` when there is no current build (read
`case-file` and wait for `build` to appear), `501 not_configured` when
this install cannot make download links.

### `GET /api/v1/case-stages?bank=FAB`

Scope: `submission_groups:read`. `{ bank, stages, presubmission, final }`:
the bank's stage list (the account default for an unknown bank), the
pre-submission stages a `PATCH` can never target, and the final stages
(since 2026-12-12 `["Funded", "Unfunded", "Declined", "Withdrawn",
"Closed"]`: `Approved` is an open stage and no longer in `final`; every
bank list holds Approved, Funded, Unfunded, Declined, Withdrawn and Closed).
`bank` is required (`400 bad_request`).

### `GET /api/v1/case-documents?bank=FAB&product=Personal%20loan`

Scope: `submission_groups:read`. `{ bank, product, items: [{ key, label,
position }] }`: the documents the bank requires for the product (matched
case-insensitively on trimmed text). `bank` and `product` are required.

### `GET /api/v1/pipelines`

Scope: `deals:read`. The workspace's pipelines, each `{ id, name,
stages: [{ id, name, position, win_probability }], created_at }` with
stages in board order. `win_probability` is how likely a deal at that
stage is to be won, 0–100, or `null` when not set (migration 473; set by
an admin in pipeline settings). Not paginated.

### `GET /api/v1/deals`

Scope: `deals:read`. Keyset-paginated, newest first. Filters:
`status` (`open` | `won` | `lost`), `pipeline_id`, `stage_id`,
`contact_id`, `owner` (a user id: deals assigned to that person, or
created by them and assigned to nobody), `close_from` and `close_to`
(the expected close date, inclusive, `YYYY-MM-DD`; a deal with no close
date is left out by either), `updated_since`, `stage_entered_before`
(in its current stage since before that time) and `closed_since` (won
or lost at or after that time), each ISO 8601 with a time zone, and
`forecast_category` (`pipeline`, `best_case`, `commit`, `omitted`, or
`none` for deals with none set). A deal
with no recorded `stage_entered_at` or `closed_at` is left out by the
filter on it. A date that does not exist, `close_from` after `close_to`, or a
repeated parameter is `400 bad_request`. Each deal:

```json
{
  "id": "…", "title": "Acme — business account",
  "value": 12500.5, "currency": "AED", "status": "open",
  "expected_close_date": "2026-12-15", "notes": null,
  "pipeline_id": "…",
  "stage": { "id": "…", "name": "Documents", "win_probability": 40 },
  "contact_id": "…", "conversation_id": null,
  "owner": { "user_id": "…", "name": "Omar Agent" },
  "created_at": "…", "updated_at": "…",
  "stage_entered_at": "2026-11-20T08:00:00.000Z", "closed_at": null,
  "next_step": "Send the offer", "next_step_due": "2026-12-31",
  "lost_reason": null, "lost_note": null,
  "forecast_category": "best_case"
}
```

The owner is the assignee, else the creator. `stage_entered_at` is when
the deal arrived at its current stage (created there, or moved there,
including to another pipeline) and `closed_at` when it was marked won
or lost (`null` while open; cleared if it is reopened). Taamul writes
both itself and nobody can set them. Taamul began keeping them with
migration 416, so a deal that has not moved stage since then has
`stage_entered_at: null`, and one closed before then `closed_at: null`;
neither is guessed. `updated_at` changes on any edit and is not a stage
date. `forecast_category` is the rep's call on the deal (migration 473),
`null` when not set; `stage.win_probability` is the stage's, so a
weighted value is `value × win_probability / 100`. A user id is the same kind
of id as a conversation's `assigned_agent_id`.

### `GET /api/v1/deals/{id}`

Scope: `deals:read`. One deal in the shape above; `404 not_found` for an
id in another workspace or not a uuid.

### `GET /api/v1/deals/{id}/history`

Scope: `deals:read`. The deal's changes of stage, status, expected close
date and value, oldest first (at most 500), from migration 455:

```json
[
  { "field": "stage", "from": null,
    "to": { "id": "…", "name": "Lead" },
    "changed_at": "…", "changed_by": null },
  { "field": "stage", "from": { "id": "…", "name": "Lead" },
    "to": { "id": "…", "name": "Offer" },
    "changed_at": "…", "changed_by": { "user_id": "…", "name": "Omar Agent" } },
  { "field": "close_date", "from": "2026-12-15", "to": "2026-12-31",
    "changed_at": "…", "changed_by": { "user_id": "…", "name": "Omar Agent" } },
  { "field": "value", "from": 1000, "to": 1200, "changed_at": "…", "changed_by": null },
  { "field": "status", "from": "open", "to": "won", "changed_at": "…", "changed_by": null }
]
```

- `field` is `stage`, `status`, `close_date` or `value`.
- A stage is `{ id, name }`, with `name: null` when the stage has since been deleted.
- A new deal's first rows have `from: null`.
- `changed_by` is the person who made the change. It is `null` when the change came from the API, an automation or the system. A change that a person's own action sets off names that person: tagging a chat Interested makes its deal, and the deal's first rows name whoever tagged it.
- Taamul writes the history itself, and nobody can change it. It began with migration 455, so a deal's history starts at its first change since then, and earlier changes are not recorded.
- A note, title or owner change is not in the history.
- `404 not_found` for an id in another workspace or not a uuid.

### `GET /api/v1/deals/{id}/contacts`

Scope: `deals:read`. The people on a deal and their roles (migration
474), oldest first:

```json
[
  { "contact_id": "…", "role": "decision_maker",
    "added_by": { "user_id": "…", "name": "Omar Agent" },
    "created_at": "…", "updated_at": "…" }
]
```

- `role` is `champion`, `decision_maker`, `influencer`, `blocker`,
  `user` or `other`.
- Read a person's name with `GET /api/v1/contacts/{id}` (scope
  `contacts:read`).
- The deal's own customer is its `contact_id`; it is listed here only
  when someone gave them a role.
- `added_by` is `null` for a row added through the API.
- `404 not_found` for a deal in another workspace or not a uuid.

### `PUT /api/v1/deals/{id}/contacts/{contactId}` and `DELETE`

Scope: `deals:write`. `PUT { "role": "champion" }` puts the contact on
the deal with that role (`201`), or changes their role (`200`). `DELETE`
takes them off the deal (`404` when they were not on it). A deal or
contact in another workspace is `404`; an unknown role or field is
`400`.

### `GET /api/v1/deals/{id}/qualification` and `PATCH`

A deal's qualification checklist (migration 478). `GET` (scope
`deals:read`) answers all six criteria in order:

```json
[
  { "criterion": "budget", "status": "yes", "note": "Salary AED 25k",
    "updated_by": { "user_id": "…", "name": "Omar Agent" }, "updated_at": "…" },
  { "criterion": "authority", "status": null, "note": null,
    "updated_by": null, "updated_at": null }
]
```

- `criterion` is `budget`, `authority`, `need`, `timeline`,
  `eligibility` or `documents`.
- `status` is `yes`, `no` or `unknown`, or `null` when not assessed yet.
- `note` is at most 300 characters.
- `updated_by` is `null` for a change made through the API.

`PATCH` (scope `deals:write`) sets or clears the criteria given and
answers the whole checklist:

```json
{ "budget": { "status": "yes", "note": "Salary AED 25k" }, "need": null }
```

`null` clears a criterion back to not assessed; criteria left out stay
as they are. A criterion sent without `note` keeps its stored note;
`"note": null` clears it. An unknown criterion, status or field is `400`; a deal in
another workspace is `404`.

### `POST /api/v1/deals`

Scope: `deals:write`. Opens a deal and answers it in the shape above
(`201`).

| Field | |
|---|---|
| `title` | Required, 1 to 200 characters |
| `pipeline_id` | Optional when the workspace has one pipeline, or when `stage_id` is given |
| `stage_id` | Optional; defaults to the pipeline's first stage |
| `conversation_id`, `contact_id` | Optional links in this workspace (a personal chat is not found). Given together, `contact_id` must be the chat's own contact: otherwise `400 bad_request` and nothing is created |
| `value`, `currency`, `expected_close_date`, `notes`, `status` | As for `PATCH`; the currency defaults to the workspace's |
| `owner` | Optional user id of an active staff member |

A deal about a conversation takes the conversation's contact and, with
no `owner`, its assigned agent. With no owner at all, the deal is
unassigned and counts as its creator's: the person who made the API key
while they are active staff, else the workspace's owner.

Send an `Idempotency-Key` header (or an `idempotency_key` field). A
repeated key answers `200` with the deal the first request created,
so a retry never opens a second deal (migration 385). A link, stage or
owner that is not found is `400 bad_request`, and nothing is created.

### `PATCH /api/v1/deals/{id}`

Scope: `deals:write`. Changes only the fields given, and answers the
deal as it is now.

| Field | |
|---|---|
| `title` | 1 to 200 characters |
| `status` | `open`, `won` or `lost` |
| `stage_id` | A stage of the deal's pipeline |
| `pipeline_id` | With `stage_id` only: moves the deal to that pipeline's stage |
| `value` | A number from 0 to 9999999999.99 (rounded to 2 decimals) |
| `currency` | A 3-letter code such as `AED` |
| `expected_close_date` | `YYYY-MM-DD`, or `null` to clear |
| `notes` | Up to 5000 characters, or `null` to clear; replaces the notes |
| `owner` | A user id of an active staff member, or `null` to unassign (the creator then counts as the owner) |
| `next_step` | What happens next, 1 to 200 characters, or `null` to clear (which clears `next_step_due` too) |
| `next_step_due` | `YYYY-MM-DD`, or `null`; needs a `next_step` on the deal |
| `lost_reason` | `price`, `competitor`, `timing`, `no_response`, `not_eligible` or `other`, or `null`; only on a lost deal (send `status: "lost"` with it, or set it on a deal already lost) |
| `lost_note` | Up to 500 characters, or `null`; only on a lost deal |
| `forecast_category` | `pipeline`, `best_case`, `commit` or `omitted`, or `null` to clear |
| `if_updated_at` | The `updated_at` you last read. If the deal changed since, nothing is written and the answer is `409 conflict`; read it again |

An unknown field, a stage of another pipeline, an owner who is not
staff of this workspace, a loss reason on a deal that is not lost, or a
due date with no next step is `400 bad_request`, and nothing is written.
Reopening a lost deal (or winning it) clears its `lost_reason` and
`lost_note`: they belong to a lost deal only (migration 461). `POST
/api/v1/deals` takes the same five fields, under the same rules (a new
deal is open unless `status` says otherwise). A
deal in another workspace is `404`. The same request sent twice writes
the same values, so a retry without `if_updated_at` is safe. A retry
that sends `if_updated_at` after a write that succeeded but timed out
gets `409 conflict` (its own write moved `updated_at`): read the deal
again to see whether it landed.

### `GET /api/v1/templates`

Scope: `templates:read`. The workspace's message templates, one per
name and language, sendable ones first. Not paginated.

```json
{
  "id": "…", "name": "account_follow_up", "language": "en_US",
  "category": "Utility", "status": "APPROVED",
  "sendable": true, "blocked": null,
  "body": "Hi {{1}}, just checking in on your {{2}} application.",
  "variables": ["1", "2"],
  "header": null, "footer": null,
  "buttons": [{ "type": "QUICK_REPLY", "text": "Yes, continue" }],
  "updated_at": "…"
}
```

- `sendable`: the Meta Cloud API number can send it now. By default
  only sendable templates are listed. `?all=true` adds the others,
  with `blocked` set to `waiting` (in review), `paused` or
  `not_approved`. Drafts and templates removed from Meta are never
  listed.
- `variables`: the order `template.params` of `POST /api/v1/messages`
  fills them. Positional templates give `"1"`, `"2"`…; a template using
  named variables gives the names **sorted**, which may differ from
  their order in the text.
- `header.text` is given only for a text header; a media header needs
  its media in `template.params`.
- Filters: `?language=` (e.g. `ar`), `?name=`.

### `GET /api/v1/tasks`

Scope: `tasks:read`. Keyset-paginated, newest first. Filters: `status`
(`open` | `done` | `cancelled`), `contact_id`, `conversation_id`,
`deal_id`, `assigned_to` (a user id), `due_before` and `due_after`
(ISO 8601 with a time zone; `due_before` set to now lists the overdue
ones; a task with no due time is left out by either). `due_before` is
exclusive (a task due exactly at that instant is left out) and
`due_after` is inclusive. A malformed time, a repeated parameter, or a
`due_after` that is not earlier than `due_before` (an equal pair
included) is `400 bad_request`. Each task: `{ id, kind, title,
note, status, due_at, contact_id, conversation_id, deal_id, assignee:
{ user_id, name } | null, source, created_at, updated_at, completed_at }`.
`source` is `api` for a task this API created.

### `POST /api/v1/tasks`

Scope: `tasks:write`. Creates a follow-up task. It shows on the
customer's page and in the calls view, and its assignee gets a
notification.

| Field | |
|---|---|
| `title` | Required, at most 300 characters |
| `note` | Optional, at most 4000 characters |
| `kind` | `follow_up` (default) or `callback` |
| `due_at` | Optional ISO 8601 time **with a time zone** |
| `conversation_id`, `contact_id`, `deal_id` | Optional links, each in this workspace (a personal chat is not found). Given together they must name one customer: a `contact_id` that is not the chat's or the deal's contact, or a chat and a deal of different contacts, is `400 bad_request` and nothing is created |
| `assigned_to` | Optional user id of an active staff member (owner, admin, team leader or agent) |

With no `assigned_to`, a task about a conversation goes to that
conversation's assigned agent. With no `contact_id`, it takes the
conversation's or the deal's contact.

Send an `Idempotency-Key` header (or an `idempotency_key` field). A
repeated key answers `200` with the task the first request created; a
new task answers `201`. A link or assignee that is not found is `400
bad_request` and nothing is created.

### `GET /api/v1/tasks/{id}`

Scope: `tasks:read`. One task, in the shape above. A task of another
workspace, a task on a personal chat, or a malformed id, is
`404 not_found`.

### `PATCH /api/v1/tasks/{id}`

Scope: `tasks:write`. Changes only the fields given and answers the
task as it now is.

| Field | |
|---|---|
| `status` | `done` completes it, `cancelled` drops it, `open` reopens it. `completed_at` is set when it leaves `open` and cleared when it reopens |
| `title` | At most 300 characters |
| `note` | At most 4000 characters, or `null` to clear |
| `due_at` | ISO 8601 time **with a time zone**, or `null` to clear |
| `assigned_to` | User id of an active owner, admin, team leader or agent (they get a notification), or `null` to unassign |
| `if_updated_at` | The task's `updated_at` as you read it: the change is refused with `409 conflict` if the task changed since |

A task's contact, conversation, deal and kind never change; any other
field is `400 bad_request`. This works on every task in the workspace,
including ones the app or the phone system created (a missed-call
callback can be completed here).

### `GET /api/v1/activities`

Scope: `activities:read`. The activity log (migration 472): calls,
meetings, WhatsApp exchanges and emails logged on deals and contacts.
Keyset-paginated, newest logged first.

```json
{
  "id": "…",
  "deal_id": "…",
  "contact_id": "…",
  "kind": "call",
  "occurred_at": "2026-12-20T09:00:00+00:00",
  "title": "Called Omar about the offer",
  "summary": "Agreed to send the offer by Thursday",
  "logged_by": { "user_id": "…", "name": "Omar Agent" },
  "created_at": "2026-12-20T09:12:31+00:00"
}
```

- `kind` is `call`, `meeting`, `whatsapp`, `email` or `other`.
- `occurred_at` is when it happened; `created_at` is when it was logged.
- `logged_by` is `null` for an activity logged through the API.
- Filters: `deal_id`, `contact_id` (the customer's activities,
  including those logged on their deals), `kind`, `logged_by` (a user id), `since` /
  `until` (on `occurred_at`, ISO 8601 times with a zone).
- An activity is never edited. Deleting its deal or contact deletes it,
  and so does a customer's PDPL erasure.

### `POST /api/v1/activities`

Scope: `activities:write`. Log one that already happened:

| Field         | Type   | Notes                                                    |
| ------------- | ------ | -------------------------------------------------------- |
| `kind`        | string | `call`, `meeting`, `whatsapp`, `email` or `other`        |
| `occurred_at` | string | ISO 8601 with a zone; at most a day ahead of now         |
| `title`       | string | 1–200 characters                                         |
| `summary`     | string | Optional, at most 2000 characters                        |
| `deal_id`     | uuid   | Optional; one of `deal_id` and `contact_id` is required  |
| `contact_id`  | uuid   | Optional; with a deal, it must be the deal's customer    |

An activity on a deal carries the deal's customer as it was when the
activity was logged; a deal moved to another customer later keeps its
older activities under the first one.
`201` with the activity. `400 bad_request` for a bad value, an unknown
field, or a deal or contact of another workspace.

### `GET /api/v1/activities/{id}` and `DELETE /api/v1/activities/{id}`

`GET` (scope `activities:read`) reads one. `DELETE` (scope
`activities:write`) removes one logged through the API (`logged_by`
null), to take back a mistaken entry; one a person logged in the app is
refused with `403 forbidden`. `404 not_found` for an id in another
workspace or not a uuid.

### `GET /api/v1/members`

Scope: `members:read`. The workspace's staff roster: every active owner,
admin, team leader, agent and viewer, ordered by name. Bank guests and
deactivated people are left out. Not paginated.

```jsonc
{
  "data": [
    {
      "user_id": "…",          // the id deals (owner.user_id), tasks (assignee) and conversations (assigned_to) use
      "name": "Omar",
      "role": "agent",          // owner | admin | team_leader | agent | viewer
      "team": {                 // the person's team (one at most), or null
        "id": "…",
        "name": "North",
        "leader": { "user_id": "…", "name": "Huda" } // null when the team has no active leader
      },
      "leads": [{ "id": "…", "name": "North" }]      // teams this person leads
    }
  ]
}
```

| Filter | |
|---|---|
| `team_id` | Only members of that team (a team's leader is listed only if they are also a member) |
| `role` | Only people with that role |

A malformed `team_id`, an unknown role or a repeated filter is
`400 bad_request`. Only names, roles and teams are returned: never an
email, a phone number or anything else from a person's profile. This is
the roster every member already sees in the app.

### `GET /api/v1/cases`

Scope: `cases:read`. Bank application cases (one per customer
application to a bank, `docs/cases.md`). **Read as the member who
created the key:** only the cases that person can open in the app today
(their case role: Superadmin, admin, the agent's team leader, the
named coordinator or the named agent), through the case inbox's own
read. A key whose creator was removed answers `403 forbidden`; so does
one whose creator's department is kept out of the sales areas
(Settings → Departments; a Superadmin or admin never is), and one whose
creator holds no case role in the workspace (a viewer).

Open cases only (`closed_at` is null) unless `include_closed=true`.
Ordered as the case inbox orders them, most overdue first. Paginated
(`limit` 1-100, default 50; `cursor` from `meta.next_cursor`).

```jsonc
{
  "data": [
    {
      "id": "…",
      "submission_ref": "S-1024",   // null for a lead (no submission yet)
      "is_lead": false,
      "contact": { "id": "…", "name": "Sara" },  // null once the contact is deleted
      "bank": { "code": "FAB", "name": "First Abu Dhabi Bank" },
      "product": "Personal loan",
      "amount": "50000.00",         // AED as text; null until the submission sends it
      "stage": "Approved",          // Approved is open (waiting for funding)
      "open": true,
      "closed_at": null,
      "agent": { "user_id": "…", "name": "Omar" },
      "coordinator": null,
      "priority": "normal",
      "sla_state": "on_track",      // on_track | due_soon | overdue | null
      "due_at": null,
      "documents_missing": 2,       // required documents not yet received
      "customer_waiting": false,
      "bank_query_open": false,
      "opened_at": "2026-12-01T08:00:00.000Z",
      "last_activity_at": "2026-12-12T08:00:00.000Z"
    }
  ],
  "meta": { "next_cursor": null }
}
```

| Filter | |
|---|---|
| `bank` | A bank code |
| `stage` | An exact stage name (e.g. `Approved`, `Funded`) |
| `agent` | The agent's user id |
| `documents_missing` | `true`: only cases still missing a required document |
| `include_closed` | `true`: closed cases too |
| `contact_id` | That customer's cases, newest first, **each in full as `GET /api/v1/cases/{id}` answers it**; not paginated (at most 20 looked at); combines only with `include_closed` |

A malformed filter or cursor, or a repeated filter, is `400 bad_request`.
Never notes, the bank contact log, document files, the customer's phone
or the audit trail.

### `GET /api/v1/cases/{id}`

Scope: `cases:read`. One case, read as the key's creator (a case they
cannot open, or of another workspace, is `404 not_found`; so is every
case for a creator with no case role, a viewer; a creator who was
removed, or whose department is kept out of the sales areas, gets
`403 forbidden`): the list
item's fields (without `documents_missing`, `customer_waiting`,
`bank_query_open` and `last_activity_at`) plus:

```jsonc
{
  "ref_number": "SUB-26-00042",
  "outcome": null,               // while open; when closed: Approved (funded, the win), Unfunded, Declined, Withdrawn or Closed
  "submission_status": "APPROVED", // the submission tracker's word, as sent
  "documents": {
    "has_checklist": true,       // false: no bank or product yet, so no list (not "nothing missing")
    "required": 5,
    "received": 3,
    "missing": [
      { "document": "Salary certificate", "status": "rejected" },  // requested | rejected | not_requested
      { "document": "Bank statement", "status": "not_requested" }
    ]
  }
}
```

The final stages are Funded, Unfunded, Declined, Withdrawn and Closed;
Approved is open. A case closed at Approved before 2026-12-12 is a closed
win with `outcome: "Approved"`.

### Taamul Compass endpoints

`/api/v1/compass/contacts` (customer sync into a dedicated
`compass_contacts` table) and `/api/v1/compass/notifications` (status
notifications — on the Whapi number, into the customer's existing chat
without changing who handles it, at most once per `idempotency_key`;
since migration 170 a `text` update goes only into the customer's live
submission group when there is one, and the notification carries
`delivered_to` (`customer` | `group` | null) and `submission_group_id`) are the ERP integration surface. Their full
contract is [`compass.md`](compass.md).

## Pagination

Every list endpoint pages the same way. Request a page size with
`?limit=` (default 50, max 100) and read the next page with the opaque
`meta.next_cursor` from the previous response:

```
GET /api/v1/contacts?limit=50
→ { "data": [ … ], "meta": { "next_cursor": "eyJ…" } }

GET /api/v1/contacts?limit=50&cursor=eyJ…
→ { "data": [ … ], "meta": { "next_cursor": null } }   // last page
```

Cursors are keyset-based (stable under concurrent inserts). Pass the
cursor back verbatim — don't parse it. `next_cursor: null` means the
last page.

## Webhooks

Rather than polling, register an endpoint and Taamul Connect will POST to it when
things happen in your account. **Migration required:** apply
`supabase/migrations/028_webhook_endpoints.sql`.

### Events

| Event                     | Fires when                                      |
| ------------------------- | ----------------------------------------------- |
| `message.received`        | An inbound message arrives from a contact       |
| `message.status_updated`  | A message you sent changed delivery status      |
| `conversation.created`    | A new conversation is opened for a contact      |
| `case.stage_changed`      | A case moved stage (in the CRM or from the API) |
| `case.lead_created`       | A lead (a case with no submission) was opened   |
| `submission_group.ready`  | The WhatsApp group of a submission exists       |
| `submission_group.failed` | Creating that group failed, or its number is disconnected (it is retried either way); not sent while it only waits for its number's pace (457) |
| `submission_group.ended`  | A submission group ended                        |
| `contact.opted_out`       | A contact opted out of messages                 |
| `case.file_ready`         | Every required document of a case has passed    |

The last seven (migrations 134 and 184) are queued in the database and
sent by the automations cron; they are queued only while an active
endpoint subscribes to them, and delivered at most once (reconcile with
the read endpoints).

`case.file_ready` (migration 184) fires when a case becomes ready, not
again while it stays ready (a re-uploaded document of a ready case is
not a second event); a case that stops being ready and becomes ready
again fires once more. A case with no submission (a lead) never sends
it. Read the build with `GET /submission-groups/{submission_id}/case-file`.

Chats on staff members' personal WhatsApp numbers are private and never
produce a webhook event.

### Managing endpoints

All under scope `webhooks:manage`.

- `POST /api/v1/webhooks` — register `{ "url": "https://…", "events": ["message.received"] }`. `url` must be `https://`, at most 2,048 characters, and must resolve to a public internet address. A URL that resolves to a private, loopback or link-local address is rejected with `400 bad_request` when you save it, not only skipped at delivery time. A workspace has at most 20 webhooks, switched-off ones included (`400 bad_request` past that). **The response includes `secret` exactly once** — store it to verify signatures; Taamul Connect keeps only an encrypted copy. The key also needs a scope to read each event it subscribes to (`403 forbidden` otherwise): `messages:read` for `message.*`; `conversations:read` or `messages:read` for `conversation.created`; `contacts:read` or `compass_contacts:read` for `contact.opted_out`; `submission_groups:read` or `submission_groups:write` for `case.*` and `submission_group.*`. An endpoint stops receiving when the key that made it expires or is revoked.
- `GET /api/v1/webhooks` — list your endpoints (never returns the secret).
- `GET /api/v1/webhooks/{id}` — read one.
- `PATCH /api/v1/webhooks/{id}` — update `url`, `events`, or `is_active` (re-enabling clears the failure counter). Changing `url` or `events`, or switching it on, makes it the endpoint of the key you call with; that key needs the scopes for the endpoint's events, as above.
- `DELETE /api/v1/webhooks/{id}` — remove one.

**An endpoint belongs to an API key.** When that key is revoked or deleted, its
endpoints are switched off (`is_active: false`) and the workspace's owners and
admins are told. To use one again, switch it on with a live key (only
the API can: the dashboard switches endpoints off, never on). Endpoints made
before keys were recorded belong to none until a key changes them.

Owners and admins see every endpoint under Settings → API keys, and can switch
one off or delete it there.

```bash
curl -X POST https://your-crm.example.com/api/v1/webhooks \
  -H "Authorization: Bearer taamul_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{ "url": "https://example.com/hooks/taamul", "events": ["message.received"] }'
# → 201 { "data": { "id": "…", "url": "…", "events": [...], "secret": "whsec_…" } }
```

### Delivery payload

Every delivery is a POST with this envelope; `id` is a unique per-
delivery uuid you can dedupe on, and `data` varies by `event`:

```json
{
  "id": "8f3c…",
  "event": "message.received",
  "occurred_at": "2026-07-01T12:00:00.000Z",
  "account_id": "…",
  "data": {/* per-event, see below */}
}
```

`data` by event:

```jsonc
// message.received
{ "conversation_id": "…", "contact_id": "…", "whatsapp_message_id": "wamid.…", "content_type": "text", "text": "Hi 👋" }
// conversation.created
{ "conversation_id": "…", "contact_id": "…" }
// message.status_updated
{ "whatsapp_message_id": "wamid.…", "conversation_id": "…", "status": "delivered" }
// case.stage_changed (every migration-134 payload also repeats account_id and occurred_at)
{ "case_id": "…", "submission_id": "SUB-10482", "from_stage": "Submitted", "to_stage": "Funded", "outcome": "Approved", "source": "compass", "changed_at": "…" }
// case.lead_created
{ "case_id": "…", "contact_id": "…", "bank": "FAB", "product": "…", "amount": 150000, "agent_email": "…", "created_at": "…" }
// submission_group.ready / .failed / .ended
{ "submission_id": "…", "group_id": "…", "case_id": "…", "invite_link_present": true }
{ "submission_id": "…", "error": "…", "retrying": true }
{ "submission_id": "…", "end_reason": "…", "ended_at": "…" }
// contact.opted_out
{ "contact_id": "…", "phone": "…", "opted_out_at": "…", "compass_id": null }
// case.file_ready (also repeats account_id and occurred_at)
{ "submission_id": "SUB-10482", "case_id": "…", "ready": true }
```

Headers: `X-Taamul-Event`, `X-Taamul-Webhook-Id`, and `X-Taamul-Signature`.

Every delivery **also** carries the pre-rebrand header names
`X-Wacrm-Event`, `X-Wacrm-Webhook-Id` and `X-Wacrm-Signature`, with
identical values. They are deprecated but still sent, so a receiver
written before the rename keeps verifying without changes. Move to the
`X-Taamul-*` names when convenient; the old ones will be dropped in a
future release.

### Verifying the signature

`X-Taamul-Signature: t=<unix_seconds>,v1=<hex>` where `v1 =
HMAC-SHA256(secret, "${t}.${rawBody}")`. Recompute it over the **raw
request body** and compare in constant time; reject if `t` is more than
a few minutes old (replay protection).

```js
const [, t, v1] = header.match(/t=(\d+),v1=([0-9a-f]+)/);
const expected = crypto
  .createHmac('sha256', secret)
  .update(`${t}.${rawBody}`)
  .digest('hex');
const ok = crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(v1));
```

### Delivery semantics

Delivery is **best-effort**: a single attempt per event with a short
timeout, and **redirects are not followed**. A slow endpoint can have
2,000 deliveries waiting; more are dropped. `message.status_updated`
covers messages Taamul Connect stores (inbox + API sends), not broadcast-only
sends, and — because providers re-send and re-order status callbacks —
the same status may arrive more than once or out of order; **dedupe on
`id` and don't assume ordering**. Each consecutive failure increments
`failure_count`; after enough consecutive failures spanning at least 30
minutes the endpoint is auto-disabled (`is_active: false`) and the
workspace's owners and admins are notified — re-enable it with `PATCH`
(which resets the counter). Durable retry-with-backoff (a delivery queue) is a
future enhancement; today, treat missed deliveries as possible and
reconcile with the read endpoints when it matters.

**Target restrictions (SSRF).** The `url` must be `https://` and must
resolve to a public address — requests to `localhost`, private/RFC1918
ranges, link-local (incl. cloud metadata `169.254.169.254`), CGNAT,
multicast/reserved space, IPv6 loopback/ULA/link-local, and every
IPv4-in-IPv6 spelling of those (`[::ffff:127.0.0.1]`, NAT64, 6to4) are
refused at delivery time.

## Roadmap

The public API covers messaging, contacts (and recording an opt-out), conversations (read, assign and tag), phone calls and their transcripts (read),
broadcasts, outbound webhooks, pipelines and deals (read, create and
update), follow-up tasks (read, create, complete and change), message templates (read), the team roster (read) and bank application cases (read).
Future ideas (flows, a delivery queue for webhooks) are not yet
scheduled.
