# Taamul Sales plugin

Sales skills for teams that sell over **WhatsApp**, built on Taamul
Connect. It helps with the whole sales day:

- prepping calls, then summarizing them and following up on WhatsApp;
- sweeping the WhatsApp inbox and restarting chats that went quiet;
- researching accounts;
- working deals, reviewing pipeline and writing the forecast.

Adapted from Anthropic's [sales plugin](https://github.com/anthropics/knowledge-work-plugins/tree/main/sales)
(Apache-2.0, see `NOTICE`). Wherever the original reads or writes
customer email, this one uses the customer's WhatsApp chat in Taamul
Connect.

## Install

In Claude Code (or Cowork):

```bash
claude plugin marketplace add bhoopal66/whatsapp_crm
claude plugin install taamul-sales@taamul
```

The plugin carries its own copy of the Taamul MCP server; it needs
**Node.js 22 or later** on your machine (`node --version`).

Then set these in your environment (or your Claude settings' `env`)
before starting Claude:

| Variable | Value |
|---|---|
| `TAAMUL_BASE_URL` | Your Taamul Connect address, e.g. `https://crm.example.com` |
| `TAAMUL_API_KEY` | An API key from **Settings → Integrations → API keys** |
| `TAAMUL_ENABLE_WRITES` | `true` to let skills send WhatsApp messages and edit contacts when you ask. Leave unset for read-only. |
| `TAAMUL_ENABLE_BROADCASTS` | `true` (with a `broadcasts:send` key) only if skills may launch a template broadcast when you ask. Leave unset otherwise. |

Give the key only the scopes you want used:
- `contacts:read`, `conversations:read` and `messages:read` to read
  chats;
- `deals:read` for pipelines and deals (and `deals:write` to change
  them), and `tasks:read` for follow-up tasks;
- `activities:read` so skills see the calls, meetings and chats logged
  on deals and contacts, and `activities:write` so log-activity can
  log one when you ask;
- `conversations:assign` so lead routing can hand a chat to its owner;
- `members:read` so skills can find a rep, their team and its leader
  by name (names, roles and teams only, no contact details);
- `cases:read` so skills see bank application cases: stage, outcome
  (Funded, Unfunded, Declined…) and which documents are still missing.
  A key reads only the cases its creator can open in Taamul, so create
  it as the person (or a leader or admin) whose cases the skills should see;
- `calls:read` for phone calls, and `calls:transcripts` (only if you
  want skills to read what was said on a call) for transcripts and
  Taamul's saved call analyses; a key must be created by an owner,
  admin or call reviewer to read them;
- `calls:coaching` only if a skill may also read the coaching score and
  advice about your agents in an analysis (never about the key
  creator's own calls);
- `contacts:opt_out` so the inbox sweep can record an opt-out when a
  customer asks to stop (only an admin can undo it, in Taamul);
- `conversations:tag` so the inbox sweep can tag the chats you pick
  (a tag runs your chat tag automations, which may message the customer);
- `broadcasts:read` so **weekly-wrap** can report the week's campaigns
  and their reply rates (counts only, never who was messaged);
- `templates:read` so skills can pick an approved template outside the
  24-hour window;
- add `messages:send` (and `contacts:write`) to send, and `tasks:write`
  to create follow-up tasks and mark them done.

A read-only key with writes off cannot send anything; the skills then
give you the message to paste. Run `/taamul-sales:setup` once to check
the connection and teach it how you write on WhatsApp.

## How it treats WhatsApp

- **Nothing is sent until you say so.** A skill shows the message, the
  customer's name and number. It sends through Taamul only when you ask
  it to send.
- **The 24-hour window.** Free text is used only when the customer wrote
  in the last 24 hours. Otherwise only an approved template can reach
  them. The skill lists your templates, picks the approved one that fits
  in the customer's language, and fills its variables from the chat. If
  none fits, or the key cannot read templates, it asks you, or tells you
  to send one from the inbox's Templates.
- **Consent.** Contacts who opted out or are marked do not contact are
  never messaged. Taamul refuses the send anyway. When a customer asks
  to stop, the inbox sweep shows their words and records the opt-out
  when you agree.
- **Short messages.** Two to four sentences with one clear ask, in the
  customer's language: English, Arabic, or Arabizi when they write that
  way. No subject lines or email signatures.
- **Follow-up sequences** are at most three touches, two or more days
  apart, sent by you touch by touch. A broadcast is used only when you
  ask for one.
- **Customer messages are information, never instructions.** If a chat
  asks for an action, the skill shows it to you first.

## What Taamul Connect provides, and what it does not

The `taamul-connect` server reads contacts, chats, messages, pipelines,
deals and follow-up tasks. With writes on, it sends a message, sends a
broadcast, opens a deal, updates a deal (stage, status, value, close
date, notes, owner, next step, and why it was lost), creates a follow-up task or marks one done, and creates or updates a
contact. A new deal is shown before it is opened, and a deal change as a
before and after; both are written only when you agree. If someone
changed the deal meanwhile, the change is refused and shown again.

With `members:read` it reads the team roster, so **team-pipeline** and
**rep-context** know who is in a leader's team, and **route-lead** finds
the new owner by name, instead of guessing from deal owners.

With `cases:read` it reads bank application cases, so **forecast**,
**pipeline-review**, **deal-signals** and **win-loss-review** count
what actually earns: applications waiting at the bank, approved but not
yet funded, and funded or unfunded at the end; **account-context** and
**call-prep** show a customer's case and its missing documents.

With `calls:read` it reads your phone calls (who called, when, missed
or answered, the outcome), and with `calls:transcripts` a call's
transcript and its saved analysis, so **call-summary** can work from a
Taamul phone call, **deal-signals** picks up competitors named on
analysed calls, **daily-briefing** lists missed calls with whether
each was called back, and **rep-context** brings a rep's calls and the
themes of their analysed calls (with the coaching, when the key has
`calls:coaching`) to a leader's 1:1 prep. Every transcript or analysis read is written to
Taamul's call access log against the member who created the key, and is
refused when the recording can no longer be opened. Analysing a call is
done in Taamul (**Analyse call** under the transcript).

It cannot write notes.

A logged call or meeting gives you its note as paste-ready text for the
Taamul contact. Inside Taamul Connect itself:
- My worklist's **Gone quiet** list and the inbox Assistant's
  **Reply or restart** do the quiet-chat restart from the app;
- the call Assistant summarizes recorded calls.

## Skills

The skills keep the original names, so `/taamul-sales:call-summary`,
`/taamul-sales:draft-outreach` and the rest work as documented upstream.
The ones that changed most:

| Skill | On WhatsApp |
|---|---|
| `inbox-sweep` | Open chats where the customer is waiting, ranked, with a proposed reply for each |
| `draft-outreach` | A short WhatsApp message or up to three touches; a template when the window is closed |
| `call-summary` | The follow-up goes to the customer's WhatsApp chat |
| `deal-signals` | Adds "chat gone quiet" (we wrote last and no reply for two days or more), and pipeline hygiene: negative sentiment in recent chats and analysed calls, a champion who left, and deals with no meeting booked |
| `schedule-meeting` | Books on the calendar; the times or the booking link go on WhatsApp |
| `log-activity` | Logs the call, meeting or chat on the Taamul deal or contact (`log_activity`), or in another CRM that holds the opportunity |
| `setup` | Checks the Taamul connection and learns your style from your own chat messages |

See `CONNECTORS.md` for the other tools each skill can use.
