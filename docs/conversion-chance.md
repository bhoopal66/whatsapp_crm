# Conversion chance

A person asks for a chat's **conversion chance**: how likely this
customer is to go through with bank finance. Taamul runs DeepMost's
sales-conversion model on the chat, then adjusts its estimate with what
Taamul knows about the customer's progress (chat tag and bank,
documents, the case's stage, silence, opt-out). It shows in the inbox's
contact panel, under Jev's customer insights. It is a hint, not a
forecast, and nothing runs automatically.

Migration **387**. Off until an owner or admin switches it on
(Settings → Smart insights → Conversion chance).

## What it needs

1. **The sidecar** (`scripts/conversion-server`, see its README): a
   small Python service that runs the model. Build and run it on the
   private network, then set on the app:

   | Env                       |                                                      |
   | ------------------------- | ---------------------------------------------------- |
   | `CONVERSION_SERVER_URL`   | e.g. `http://conversion:8090` (private network only) |
   | `CONVERSION_SERVER_TOKEN` | the same long random secret the sidecar has          |

   Unset = "not set up": the card says so and the API answers 503
   `conversion_not_configured`. The request carries the workspace's
   OpenAI key and the chat, so **across hosts use TLS** (`https://`):
   plain `http://` is refused except to loopback, private or link-local
   addresses and single-label names (a Compose service name).

2. **An OpenAI key** on the workspace (AI Agents → Assistant): the chat
   key when the provider is OpenAI, else the separate embeddings key.
   The AI master switch must be on. The model's embeddings
   (`text-embedding-3-large`) and conversation metrics (`gpt-4o-mini`)
   are OpenAI calls on this key.
3. **The switch** on (owner/admin).

## What happens on "Check conversion chance"

Agents and up, on a sales chat they can see:

1. The chat's last **60 turns** (customer → `customer`, a person or the
   bot → `sales_rep`). Only texts, photo and video captions, templates
   and button replies keep their words; documents, voice notes,
   locations and contact cards are only `[document]`, `[voice note]`,
   `[location]`, `[contact card]`, in any language (a document's file
   name, an address, a contact's number are never sent).
2. **Arabic** turns are translated into English first, because the
   model was trained on English chats: the inbox's own Translate (English
   on the small model tier). A translation already saved for the message
   is reused; at most 30 fresh ones per check, all within 25 seconds.
   An Arabic turn left without English is sent as `[message in Arabic]`
   (a caption: just `[photo]`), never in Arabic. Fresh translations are
   logged as `translate` usage.
3. Every turn is **redacted** (Emirates ID, card, IBAN, account,
   passport, OTP, phone, e-mail) and clipped to 4,000 characters; the
   whole transcript is kept under 24,000 characters (the embedding
   model's limit), dropping the oldest turns first and always keeping
   the last.
4. The **AI transfer register** is asked (purpose `conversion_score`)
   before the text leaves; a workspace that requires a recorded legal
   basis and has none is refused (451).
5. The **daily AI spend cap** counts the check as 26 unpriced OpenAI
   calls (2 probes, then an embedding and a metrics call for each of up
   to 12 points in the chat); a refused check gives it back.
6. The sidecar returns the model's probability after up to 12 points in
   the chat (always the last) and the final one.
7. The **Taamul adjustments** (below) give the final chance and its
   band. One row is stored: numbers and codes, never message text.

Rate limits: 10 checks a minute per person, 30 per workspace.

## The Taamul adjustments

The model's percent, plus every points rule, then the highest floor,
then the lowest cap, kept within 0–100%. A cap wins over a floor. The
card lists every rule that applied with what it changed. Constants:
`src/lib/conversion/constants.ts` (a test keeps this table equal).

| Rule                                           | Effect       |
| ---------------------------------------------- | ------------ |
| Documents received (at least one)              | +10 points   |
| Chat tagged with a bank (a sub-tag is set)     | +5 points    |
| No customer message for 14 days or more        | −15 points   |
| Our last message unanswered for 3 days or more | −5 points    |
| A case submitted to a bank, still open         | at least 50% |
| A case the bank approved                       | at least 90% |
| A case the bank declined                       | at most 10%  |
| A case withdrawn                               | at most 10%  |
| Customer opted out                             | at most 5%   |
| Customer marked do-not-contact                 | at most 5%   |

"Our last message unanswered" counts only when the 14-day rule did not.
The customer's furthest case counts: approved, then open with a bank,
then a lead, then declined, then withdrawn (a customer declined by one
bank may be with another). A closed case counts by its outcome: "approved"
is a case closed as a win (Funded, or an approval closed before Funded
existed). A case still at Approved, waiting to be funded, is also a case
the bank approved (as before 2026-12-12). A case closed as Unfunded counts
as declined.

The signals are read by **one fixed rule, whoever asks**, so a chat
scores the same for everyone: after the asker's own access showed them
the chat, the server reads the contact's opt-out and do-not-contact
stamps, the documents the customer sent **in this chat**, and all of the
customer's cases in the workspace. A case can therefore move the score
even when the asker cannot open it, so a score whose floor or cap came
from a case stores that case and is shown only to people who can read
it (see below).

Bands: **Low** below 30%, **Medium** 30–59%, **High** 60% and up, shown
with an icon and a word.

## Who sees what

- A score is visible to the people who can see the chat (RLS on the
  conversation). When a case set a floor or cap, the whole score (its
  percent encodes the case's outcome) is also limited to people who can
  read that case: viewers, and agents not on the case, do not see it.
  Someone who runs a check whose result depends on such a case is told
  "the result depends on a bank case you can't open" instead of the
  result. Viewers see scores; agents and up run checks.
- Personal chats are never scored (refused in the database too), nor HR
  or other departments' chats.
- PDPL: scores are in the data map, exported with the customer and
  deleted by the erase (`privacy_extensions`).

## Limits

- The model was trained on English SaaS sales chats, not bank finance in
  the UAE; that is why Taamul's own evidence adjusts it and why the card
  says it is an estimate.
- Names are not redacted (as with the other AI features).
- A check takes up to a minute (OpenAI calls). The sidecar runs two
  checks at once; a third is told to try again.
- The sidecar's OpenAI calls are not in the AI usage log (the sidecar
  does not report tokens); they count against the daily spend cap as
  above.
