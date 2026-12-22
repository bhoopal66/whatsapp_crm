# AI agent

The auto-reply bot answers inbound WhatsApp messages with the AI
provider you configured (Settings → AI Agents). This guide covers how it picks
a model, what happens to a draft TypeSafe holds, when it pauses and
resumes, and how to find out why it did not answer a message.

Apply `supabase/migrations/077_ai_agent_v2.sql` and
`078_partner_banks_and_attention.sql` **before** deploying the build
that includes this behaviour; see the CHANGELOG.

## Providers

Settings → AI Agents → Assistant → Provider takes an OpenAI, Anthropic or
DeepSeek key (DeepSeek needs migration 390). DeepSeek is the cheapest:
per 1M tokens, `deepseek-flash` costs $0.30 in / $1.20 out at peak and
half that off-peak, `deepseek-v4-pro` $1.32 / $3.96 at peak (peak is
01:00–04:00 and 06:00–10:00 UTC, Monday to Friday; prices read
2026-12-04 from DeepSeek's pricing page). It always runs in non-thinking
mode.

- **DeepSeek processes and stores data in China** (its privacy policy):
  customer chats the bot sends go there. The screen says so when DeepSeek
  is picked; record the legal basis in Settings → Privacy before
  switching it on (see [privacy.md](privacy.md)).
- DeepSeek has **no embeddings**: knowledge-base meaning search needs the
  separate embeddings key, and without it the bot searches by keywords.
- The **embeddings key** is an OpenAI key or, since migration 395, an
  **OpenRouter** key (Settings → AI Agents → Embeddings key → provider,
  then paste the key, **Test key**, **Save**). OpenRouter serves the same
  OpenAI model (`openai/text-embedding-3-small`, 1536 dimensions), and the
  CRM asks it to use only OpenAI or Azure, so knowledge already indexed
  stays searchable without a re-index. Texts go to OpenRouter (US), which
  passes them to OpenAI or Azure; the transfer register logs them as
  `openrouter`. Switching provider needs a newly typed key: a key saved for
  one provider is never sent to the other.
- Text-to-speech (the voice library) and transcription need an **OpenAI**
  key: the Assistant's own OpenAI key or an OpenAI embeddings key, never
  an OpenRouter one. The conversion score needs one too.

### OpenRouter and Ollama (migration 418)

Two cheaper routes for the Assistant itself:

- **OpenRouter**: one key (`sk-or-v1-…`, from openrouter.ai/keys) in
  front of hundreds of models, many of them open-weight models far
  cheaper than the first-party ones. Name a model by its OpenRouter id,
  maker first: `moonshotai/kimi-k2.6` (the default), `deepseek/deepseek-v4-flash`
  (Small), `deepseek/deepseek-v4-pro` (Large), or any other from
  openrouter.ai/models. Check a model's tool and language support and its
  live price there; prices move weekly and vary by host.
  - The CRM asks OpenRouter to route **only to hosts that do not store or
    train on prompts** (`data_collection: deny`). A model no such host
    serves, which includes most `:free` models, answers an error instead
    of going elsewhere.
  - Reasoning models are asked for low effort, so a reply fits the output
    cap, and their reasoning is left out of the answer.
  - Each call's cost is read from OpenRouter's answer, so the daily spend
    cap counts what was actually charged.
  - OpenRouter (US) passes customer chats on to the model's host, which may
    be in another country; the transfer register logs these calls as
    `openrouter`. The same key can serve as the embeddings key (pick
    OpenRouter as the embeddings provider).
- **Ollama**: your own model server. Set `OLLAMA_BASE_URL` (for example
  `http://ollama:11434`) in the server environment, and optionally
  `OLLAMA_API_KEY` for a proxy in front of it, then restart. In Settings
  pick **Ollama (your own server)**: there is no key field, and **Test
  connection** checks the server answers. Name a model the server has
  pulled (`ollama pull gemma4:9b`); every tier defaults to `gemma4:9b`.
  - The URL is a server setting on purpose: a URL typed into the settings
    could point the app at any internal address.
  - Switching to Ollama forgets the key saved for the previous provider;
    switching back needs that provider's key typed again.
  - Calls cost nothing against the daily spend cap. The transfer register
    still logs them as `ollama`, since `OLLAMA_BASE_URL` may name a
    rented machine rather than your own.
  - Ollama has no embeddings here: meaning search needs the separate
    embeddings key, as with DeepSeek. Picture reading (documents) is
    OpenAI and Anthropic only, as before.
  - A small local model is weaker than the cloud ones, above all at
    following the hand-off rules; try it in the Playground before you
    switch the bot on, and raise `AI_REQUEST_TIMEOUT_MS` if a CPU-only
    server answers slowly.

## Model tiers

Settings → AI Agents → Assistant has three models:

| Tier     | OpenAI default      | Anthropic default   | Used for                                      |
| -------- | ------------------- | ------------------- | --------------------------------------------- |
| Small    | `gpt-5.4-nano`      | `claude-haiku-5-5`  | greetings, thanks                             |
| Standard | the account's model | the account's model | ordinary questions                            |
| Large    | `gpt-5.5`           | `claude-opus-5-5`   | multi-part, sensitive or negotiation messages |

For a DeepSeek account (migration 390) Small and Standard default to
`deepseek-flash` (DeepSeek has no smaller model) and Large to
`deepseek-v4-pro`. An OpenRouter account (418) defaults to
`deepseek/deepseek-v4-flash`, `moonshotai/kimi-k2.6` and
`deepseek/deepseek-v4-pro`; an Ollama account to `gemma4:9b` in every
tier.

Migration 077 fills Small and Large once for existing accounts, from the
provider. An empty tier falls back to the Standard model. A re-run never
refills a tier you cleared.

### Route each message to the right model

On by default. With it off, every message uses the Standard model.

1. **TypeSafe Jev judges the message.** One request returns the kind of
   message, how complex a good reply is, and whether it needs facts
   about your business. It has a hard deadline of 2.5 seconds and runs
   in parallel with triage, so it adds no wait. See
   [typesafe.md](./typesafe.md#route-judgment).
2. **Otherwise a simple rule decides.** This applies when there is no
   `TYPESAFE_API_KEY`, the account is not allowed, the judgment timed
   out, or another model answered:
   - a greeting or thanks of 5 words or fewer: Small;
   - more than 60 words, or two or more questions: Large;
   - everything else: Standard.

Further rules:

- A greeting that needs no business facts **skips knowledge
  retrieval**, so no embeddings call is made.
- A customer TypeSafe triage marks **urgent** or **ready to apply**
  never gets the Small model, and the prompt tells the model to
  acknowledge the urgency or give the next step.

### Escalation

- A tier model the provider **rejects** (for example, a model name your
  key cannot use; not a bad key and not a rate limit) is retried once on
  the Standard model.
- A Small-model reply that asks for a person is retried once on the
  Standard model before the chat is handed off.

## What the AI reads before answering

The bot looks up the knowledge base for the customer's **open
question**, not just their last message: every message since the bot
last spoke, newest turns kept. So a customer who sends two messages in
a row gets one answer to both.

A greeting or thanks does not replace the question. If the open
messages are only greetings, the bot also reads the customer's last two
earlier questions, so "Hi" after an unanswered question (or after a
hand-off farewell, once a person presses **Resume & reply**) still
retrieves for that question instead of answering it blind. A true first
"hi" still skips retrieval.

**Sources under a draft.** When an agent asks for an AI draft in the
inbox, the line under it names the knowledge-base documents the draft
was grounded in ("Based on: Pricing FAQ · ADCB checklist", at most
three, best match first), so the agent knows what to check before
sending. Only documents the agent can open are named; the customer never
sees the line.

## Arabizi (Arabic in Latin letters)

Gulf customers often type Arabic in Latin letters and digits:
"abi afta7 7sab tejari" (I want to open a business account), "shlonak",
"wayed zain". `lib/translate/arabizi.ts` recognises it (a digit used as a
letter, such as 7 for ح or 3 for ع, or common Gulf words; "7pm on the
2nd" is still English) and:

- **Translate** is offered on an Arabizi message as on one in Arabic
  script, and translates it to English;
- the **knowledge-base search** for a draft or an automatic reply adds
  the English and Arabic words for the banking terms it uses ("7sab" →
  account / حساب, "gar6" → loan / قرض, "rusoom" → fees / رسوم), so a
  document written in English or Arabic is found;
- the **reply prompt** is told the customer writes Arabizi and to read it
  as Arabic. Replies are in clear English unless your AI instructions
  (AI Agents → Assistant) say to answer in Arabic; the AI never imitates
  Arabizi spelling.

## Held drafts

When the TypeSafe guardrail holds a draft it really judged, the Large
model **rewrites it once**, given the guardrail's reasons. This is
Settings → AI Agents → Safety checks → _Rewrite a held draft once…_, on by default.

If the rewrite is held too, or TypeSafe could not judge (the fail-safe
hold), the chat goes to a person and the draft waits in the inbox
banner with three buttons:

- **Send draft**: send it as written.
- **Edit**: change it, then send.
- **Discard**: drop it.

The customer receives the hand-off message you configured.

Only a **hold** waits for review. A draft the guardrail **blocked**
(asking for a secret, sharing someone else's data, and similar) is never
queued for one-click sending. The chat is handed to a person, and the
blocked draft is quoted in the hand-off note for context. If two people
press **Send draft** at once, only one send goes out; the other gets
"already sent or discarded".

## Reply proof checklist (migration 439)

The safety check (TypeSafe) judges whether a reply is safe. The proof
checklist checks your **house rules**, with fixed rules and no AI, on
every reply the bot wrote before it is sent. Switch it on in **Settings →
AI Agents → Auto-reply → Check each reply against the proof checklist**
(off by default). It checks that:

- the reply is in the **customer's language**: a customer writing Arabic
  gets a reply that is at least 30% Arabic letters, one writing English
  does not get an almost all-Arabic reply. When the latest message is too
  short to tell ("ok", "hi"), the customer's earlier messages decide.
  Urdu, Persian and Arabizi are not judged, and neither is a chat in which
  the customer named a language ("can you reply in Arabic?");
- it has at most **Most words in a reply** words (default 120; _No limit_
  turns the rule off);
- it asks at most **Most questions in a reply** questions (default 1);
- every **price, fee, amount or rate** in it (a number next to a
  currency, or a percentage) is written in the knowledge excerpts the bot
  was given, your AI instructions, or the customer's own messages. Amounts
  are compared by value and kind: "AED 50k" is "50,000 dirhams", and 3% is
  not 3 documents. English, Arabic, Hindi and Urdu ways of writing an
  amount are read. A number of 100 or more without a currency counts as
  money when it stands in one of those texts (a customer types "my salary
  is 15000"), but not when it looks like a phone number or an ID. What the
  bot or your staff wrote earlier in the chat is
  not a source. Limits: the currency is not compared, and amounts written
  in words are not read. A number the bot made up never reaches the
  customer.

A reply that fails is **rewritten once** on the large model, told which
rules it broke, and checked again (the safety check too). If the rewrite
fails as well, or there is no time left for it, the chat goes to a person
exactly as a held draft does (see _Held drafts_ above): the customer gets
the hand-off message, and the draft waits with **Send draft**, **Edit**
and **Discard**. The hand-off note says which rules it broke.

The bot's closing line before a hand-off and the last line of an opt-out
confirmation are checked for amounts only, and the line is left out when
it states an amount that is in no source. Approved answers are not checked
(they are sent as written).

If your AI instructions tell the bot to answer in one language whatever
the customer writes, leave this off or expect those replies to be held.

## Drafts for chats a person owns (migration 432)

The AI never answers a chat that a person owns. With **Settings → AI →
Draft a reply for the chat's owner** set to a waiting time (5 minutes to
24 hours; _Off_ by default), it helps them instead: once a customer in
an owned chat has waited that long with no answer, the AI writes a
**draft** reply, and the owner gets a bell, "The AI drafted a reply for
…". The draft waits in the chat with **Send**, **Edit** and **Discard**.
**Nothing is sent** until the owner sends it.

- The draft is written the way the bot would answer: the same knowledge,
  prompt, escalation keywords and sensitive-data warning. When the bot
  would hand the chat over instead, no draft is written.
- One try per waiting period: if no draft could be written, the AI tries
  again only after someone replies and the customer writes again.
- Not for personal chats, HR, IT or accounts chats, opted-out or
  do-not-contact customers, or a customer whose last message is older
  than 24 hours.
- Any reply in the chat (by anyone, or the bot) removes a draft that is
  no longer needed. The AI spend for these drafts is counted in the
  usage panel as _Drafts for chat owners_.

## Pause and resume

**A person replying pauses the bot in that chat.** Settings → AI Agents → Auto-reply → _Pause the
AI when a person replies_, on by default. A database trigger enforces
it, so every send path counts. Bot sends and API-key sends that carry
no user do not.

**Auto-resume.** Settings → AI Agents → Auto-reply → _Give the chat back to the AI after_:
Never, 30 min, 1 h, 4 h, 12 h or 24 h. The bot resumes on the
customer's **next message** after that much quiet from the person, and
only if nobody is assigned to the chat. Each new reply from a person
restarts the clock. **Hand-offs and Take over never auto-resume.**

The inbox banner says why the bot is paused:

| Banner                                | Cause                               |
| ------------------------------------- | ----------------------------------- |
| Took over                             | someone pressed Take over           |
| A person replied                      | the pause-on-reply rule             |
| Handed off                            | the bot handed the chat to a person |
| AI is off while this chat is assigned | the chat has an assignee            |

When the customer's message is waiting, the banner offers **Resume &
reply**, which answers it immediately.

## Important chats

When the AI hands a chat to a person, the chat is marked **Important**
until someone acts on it:

- It is **pinned at the top of the Inbox** with a red _Important_
  label, newest hand-off first.
- An **Important · N** filter chip shows only those chats.
- Inside the chat, a **red bar at the top** says the AI needs a person,
  with **Take over** and **Resume**.

The mark clears when a person replies, presses Take over or Resume, or
sends or discards a held draft. Assigning the hand-off agent does not
clear it. Chats handed off before migration 078 are marked once, when
it is applied, if the customer's message is still waiting.

**Hand-off notes** are plain sentences that lead with what to do, e.g.
"🤖 AI needs a person after 2 replies: the customer's message matched
the escalation keyword “refund”. Last customer message: “...”". They
no longer carry reason codes.

## Every number

**Settings → AI Agents → Auto-reply → Reply on.**

- **Every number** (the default since migration 467, which also switched it
  on for every existing workspace): the bot answers each chat on the number
  the customer wrote to, the official one or any phone (Whapi or a QR code).
  Because it replies where the customer wrote, Meta's 24-hour service window
  is open for a fresh inbound. Resume & reply skips a Meta message older
  than 24 hours.
- **Only on** one number: the bot answers there, and chats on the other
  numbers are left to people.
- A chat a person **pinned to another number** is skipped
  (`skipped_number`) in both modes: the pin is a person's decision.

Whatever the number, the bot leaves alone: a chat that belongs to a person
(there it writes a draft for them when they have not answered for the time
set, see [above](#drafts-for-chats-a-person-owns-migration-432)), staff's
personal numbers, and
chats of HR or another department. The number for automatic messages takes
in no messages at all.

Needs migration 079. Before it, the bot keeps answering on its routed
number and the switch cannot load.

## Approved answers only (migration 081)

In this answer mode the bot **never writes text**. It sends one answer
an admin approved, word for word, or hands the chat to a person. The
default mode (`generate`) is unchanged.

For each message the bot is allowed to answer, in order:

1. The usual eligibility checks, the reply cap and the
   sensitive-data warning (below).
2. Escalation keywords, the account rate limit and TypeSafe triage
   (including its hand-offs and opt-out marking), exactly as in
   `generate` mode. The model router does not run: nothing is
   generated, so there is no tier.
3. A **shortlist** of up to 8 approved answers for the customer's open
   question (`kb_shortlist`, a lexical match; an account with at most
   8 approved answers gets all of them).
4. A **TypeSafe selection judgment** (`kb_select`) of every shortlisted
   answer: does it fully answer the question, and is it the same
   intent? Plus three hand-off conditions: a pricing request, a legal
   or regulatory question, an angry tone.
5. The **policy**: a hand-off condition at **0.5** or above hands off
   (reason `kb`). Otherwise the best answer's score is the lower of its
   two figures; below **Approved minimum score** (`approved_min_score`,
   default **0.8**, 0.5–0.99) it hands off (reason `no_knowledge`, and
   the question is logged as a knowledge gap). An Arabic message gets
   the Arabic answer; when that answer has none, or the message is in
   another language, it hands off (`no_knowledge`).
6. The chosen answer is **sent verbatim**. An answer marked _hand off
   after_ is sent and then the chat goes to a person (reason `kb`),
   with no second message: the answer was the farewell.

The guardrail does not run on approved answers: it screens text a model
wrote, and these were approved word for word.

**Knowledge gaps become topics.** The questions logged as gaps are
grouped into topics (Knowledge tab → Unanswered questions → Topics),
each marked with whether an approved answer covers it. **Write an
approved answer** on a topic starts a draft in the Answers tab's
editor; it is sent only once approved. See `docs/jev-insights.md`,
Knowledge gaps.

Every doubt ends with a person, with the configured hand-off message:

| Situation                                                   | Hand-off reason |
| ----------------------------------------------------------- | --------------- |
| No approved answer shortlisted, or none scored high enough  | `no_knowledge`  |
| A pricing, legal or angry signal at 0.5+                    | `kb`            |
| An answer marked _hand off after_ (after sending it)        | `kb`            |
| The shortlist lookup failed                                 | `error`         |
| TypeSafe unavailable, failed or answered with another model | `error`         |
| Not enough of the dispatch budget left to ask TypeSafe      | `error`         |

**It needs TypeSafe.** Set `TYPESAFE_API_KEY` and list the account in
`TS_ACCOUNT_IDS`. Without them every message is handed to a person
("Approved-answer check unavailable (DISABLED)"): an answer nobody
judged is never sent. The selection is not a safety check, so the
switches under Settings → AI safety checks do not turn it on or off.

**Internal answers never reach customers.** `kb_shortlist` hard-codes
the two client audiences (prospective and existing clients) in SQL;
`internal_staff` rows are never returned to the bot, whatever the
caller asks.

### Importing answers

Answers are imported from the review spreadsheet: the sheet named
`Knowledge_Base` (else the first sheet with a question and an answer
column). Recognised columns: ID / Ref, Audience, Category, Question,
Bot answer (English), Arabic answer, Source, Status, Reviewer comments,
Handoff. Rows are matched by ref; rows missing from the file are left
alone. **Only rows with status Approved are ever sent.** An answer that
is blank or still contains a `[TO CONFIRM …]` placeholder can never be
approved: the import files it as _To confirm_, and the database refuses
it as approved. A file **without a Status column** cannot publish an
edit either: an approved answer whose question, English or Arabic
answer, or audience the file changes is filed as _To confirm_ and
listed in the import's issues ("needs approval again").

### Sensitive-data warning

In **both** answer modes, when **Sensitive-data reply**
(`sensitive_data_reply`) is set and a customer message contains an
Emirates ID, a card number (Luhn-checked) or an IBAN (a known
country's length with a valid checksum), the bot sends that text and
nothing else for the message: no model, and no TypeSafe call from the
bot. The opt-out watch still triages the message, after redaction has
replaced the identifier.
It counts against the reply cap. Empty means off. The outcome is
recorded as `replied`, "Sensitive-data warning sent".

### Message for complaints and threats (migration 396)

In **both** answer modes, a customer message that contains one of the
**escalation keywords** (for example complaint, police, lawyer, court,
newspaper) is handed to a person straight away, before any model call
(hand-off reason `keyword`). The customer receives the **Message for
complaints and threats** (`escalation_message`) when it is set, and the
hand-off message when it is empty. Every other hand-off sends the
hand-off message. Keep it in step with any complaint hand-over line in
your system prompt, so the customer hears the same words whether a
keyword or the bot itself handed the chat over. The chat tests and the
playground send the same line.

### STOP and unsubscribe

When a customer's message is only an opt-out word (STOP, unsubscribe,
إلغاء, إيقاف; any case, with or without punctuation; in a burst of
messages, one that is only the word), a chat the bot answers always
goes to a person, whether or not the model ended its reply with the
hand-off marker. Small models often leave the marker off. The hand-off
reason is `keyword`, unless an earlier check handed the chat over first
(the reply cap, a safety check, a provider error): then it is that
check's.

- **One closing line, or nothing.** With generated answers the customer
  gets the bot's own closing line, the one your system prompt gives for
  an opt-out, and no knowledge search runs. Nothing is sent when there
  is no such line: the model wrote none, the provider failed, the reply
  cap or the account-wide rate limit is reached, a safety check held or
  blocked the line (a held line waits as a draft for a person), an
  escalation keyword or an ID or card number came in the same message,
  or the mode is approved answers only. The hand-off message, the
  message for complaints and threats and the sensitive-data warning are
  never sent in its place: they asked us to stop writing.
- **The contact is marked opted out** (`contacts.opted_out_at`), after
  the closing line has gone out. Every broadcast then skips them and
  the bot does not write to them again (docs/typesafe.md, Opt-outs,
  says what the mark does not stop). The hand-off note says "marked
  opted-out" when this message is the one that marked them. A contact
  marked do not contact who writes the word is marked opted out as
  well. The app has no control to clear the mark yet.

A request written as a sentence ("please stop messaging me") is not
this rule's: TypeSafe triage reads those (docs/typesafe.md, Opt-outs).
Where triage acts on a bare STOP, it hands the chat over first, in
silence, and the contact is marked once. The chat tests and the
playground make the same decision, without the mark. The rule does not
reach a chat the bot is not answering (a person has it, the bot is
paused or off): there the TypeSafe watch reads the message, when it is
on.

### Learn from team answers (migrations 290, 318)

Off by default. An owner or admin switches it on under the
**Unanswered questions** card (Knowledge tab): **Learn from team
answers**. It runs only while the AI assistant's own switch is on.

Once a week per workspace (checked hourly by the automations cron, and
`kb_learn_claim_run` stamps the account first, so two crons never both
run it), up to 10 open gap topics that no approved answer covers and
that have no learned draft yet are looked at. For each:

1. The team's answer to each question in the topic is the first real
   message a **person** wrote in that chat after the question, within
   48 hours (`sender_type` `agent` with a sender, plain text, not a
   template). The bot, automations, templates and holding or courtesy
   lines ("let me check", "one moment", "Hi Sara,", "شكرا"), deferrals
   ("I will call you") and replies that only ask something back do not
   count. An answer split over bubbles is joined: the same person's next
   messages, each within 10 minutes, until the customer writes again (at
   most 4). Personal chats, HR, IT and accounts chats (the bot's own
   rule, `lib/ai/not-sales-chat.ts`), chats with a message on an HR line
   in that window, and opted-out or do-not-contact customers are
   skipped, questions included; so is a reply whose sender has no name.
   A check that cannot be read skips the topic. Up to 5 answers; a topic needs **at least 2**, from
   different chats, or it waits for more.
2. Every question and answer is redacted (the second-brain redactor:
   e-mail, IBAN, Emirates ID, card, OTP, account, passport, phone; a
   phone keeps its last 3 digits), then links, spelled-out e-mails, PO
   boxes, case numbers (`TC-…` and caption codes), IBAN-like strings,
   tokens mixing letters and digits, any run of 5+ digits in any script
   (up to two separators between them; an amount survives only with
   thousands commas) and five or more digits in words, then the
   account's names, read once per run in full: contacts and their
   companies, every member, submission-group customers, case-desk
   companies and bank contacts. Names match as whole words in any case,
   Arabic folded and behind و ف ب ل ك س ال, joined or split, in close
   spellings and across Latin and Arabic script; a company also without
   its legal suffix; a name's words also match alone unless they are
   common business words (two brand words together still match). A name
   saved nowhere in the CRM, a nickname or a spelling too far off is not
   recognised. If a list cannot
   be read or a text screened, nothing is sent. The topic's label is a
   customer's message: it is never sent or stored.
3. The workspace's own AI key (`model_small` if set, else `model`) is
   asked for ONE short, general question, and its answer in English, and in Arabic too
   when the team answered in Arabic. The prompt forbids names, numbers
   and amounts that belong to one customer. The chat text is fenced as
   evidence the model must not take instructions from, and the model may
   decline when the replies do not answer the topic (nothing is
   drafted). The call passes the AI
   transfer register (224) as purpose `kb_learn` and is logged in usage
   as **Learned answers** (`ai_usage_log.mode` `kb_learn`).
4. A question or answer that carries a known name, one of those shapes
   or a mask is thrown away; the topic is noted as discarded and not
   tried again for 28 days.
   Otherwise `kb_learn_record_draft` stores a `kb_entries` row: status
   **draft**, source `learned`, ref `LRN-XXXXXXXX`, audience
   prospective client, the general question, and a reviewer note
   "Drafted from N team replies, <dates>. Check before approving."

**Masking is not perfect: an admin must read every draft before approving
it.** A name nobody saved (in contacts, members, cases or submission
groups), a nickname, or a customer described without a name can still
reach the AI provider and the draft.

The draft shows in **Approved answers** with a **Learned** badge, and
the **Learned only** filter lists them. Edit it and approve it the usual
way; until then the bot never uses it (`kb_shortlist` returns approved
rows only). The model may write `[TO CONFIRM: …]` where the replies
disagree; 081's check refuses to approve an answer that still has one.

Under the switch, **Last run** shows when the weekly run last started
and how many new drafts it wrote. A run that did not finish (AI off or
no key, a failed read, the AI service failing three times in a row or at
the end, out of time, a crash) does not cost the week: it is tried again
within the hour, three times in 24 hours at most, and the line says why
and when. The topics asked in the last 7 days (drafted, discarded and
backed off) count toward the ten, so retries never ask more than ten a
week. Switching it off and on forgets the last run and starts again
within the hour.

**What it has learned (the skill library, migration 318; re-run it after
290).** The learner also learns
from your review, the idea of SkillRL (aiming-lab/SkillRL) applied at
prompt level, with no model training. Each run first looks at how admins
treated earlier learned drafts: approved as drafted, approved after
editing, set to Remove, or deleted. When 5 new reviews have come in, or
the approval rate of the latest 20 is below 40%, the AI is shown the
drafts, the edited versions and the rejections, identifiers and known
names masked, and proposes at most 3 new rules, once a week at most (24
active in all; at 24 it waits until one is retired):

- **Every answer** rules (tone, length, what to always include);
- **Category** rules (account opening, documents, fees, POS, loans,
  cards, transfers, timelines), used only for topics of that category;
- **Mistakes to avoid**, learned from rejected drafts.

The next drafts get the general rules, their category's rules and the
closest mistakes in the prompt. The topic's label picks them here; it is
never sent. Every rule is listed under the switch
(**What it has learned**); **Retire** stops a wrong rule being used,
and the learner never adds that title again. A database CHECK refuses a
rule with an e-mail address (any `@`), 9 or more digits in any script
(up to two other characters between them), 5 digits in a row, a link or a
mask; the app checks the same, and known names too, when a rule comes in
and each time it is used. Rules only shape drafts: nothing is approved
or sent because of them.

**Evaluation harness.** `src/lib/kb/learn-eval/` runs a corpus of
realistic chats (English, Arabic, holding replies, split bubbles,
ineligible chats, every kind of identifier, injection attempts) through
the real pipeline with scripted models (faithful, echoing, leaking,
declining). It scores leaks (must be 0), database ids sent (0), outcome,
answer picking, the evidence fence and draft safety (all 100%), runs
the skill library's cycle against the same bar (no identifier sent or
stored, at most three rules, none unsafe), and
reports documented gaps (a name the workspace does not know) without
failing. Test code only: the app never loads it. It runs with `npm test`, so CI fails on a regression;
`npm run eval:kb-learn` also writes the report to `kb-learn-eval.md`. A
new failure seen in production becomes a new case in `corpus.ts`.

A topic is drafted once (`kb_learned_drafts`): the same gaps (half or
more) or the same label (kept only as an HMAC with
`ENCRYPTION_KEY`, which the database does not hold) under a new topic id
count as the same topic.
It is drafted again only if its draft was deleted or set to **Remove**.
A topic the AI declined, answered malformed or was cut off on is left for
28 days, like a discarded one; covered, drafted and waiting topics are not
read at all. The newest 25 questions of a topic are looked at. Topics
never looked at come first, then those looked at longest ago; one the AI
service failed on three times in a row waits 28 days.

Erasing a customer deletes their questions: the ids leave the ledger, and
an unapproved draft left with fewer than two chats is deleted. An approved
entry stays.

A message the AI wrote, a forwarded one and one that is not sent,
delivered or read are not answers, nor is a reply that quotes another
message. Once the customer asks something else or sends an image,
document or video, only a reply that quotes the original question counts
("hello?" or "any update?" is not a new question). A holding line is a short message
made of nothing but holding words ("please wait 3 working days" is an
answer).

## The Assistant panel (migration 343)

A side panel on an open inbox chat, for the person working it. It is
**off** until an owner or admin switches it on for the workspace (the
switch is at the top of the panel; owners and admins always see the
button, everyone else only while it is on), and it is for **agents and
up**. It does five things:

- **Summarise**: who the customer is, what they want, what is pending and
  the last thing we promised, in the person's own app language.
- **Draft a reply**: the composer's own draft prompt (the chat's
  language, the knowledge base, the campaign the customer answers).
  _Put in reply box_ adds it to what is typed there; the person edits and
  sends it. The panel never sends.
- **Reply or restart**: reads where the chat stands and suggests the
  message that moves it on (`lib/chat-assist/restart.ts`).
  - The customer wrote last and nobody answered: the same draft as
    **Draft a reply**.
  - We wrote last and the customer has not replied for 48 hours or more
    (or never replied): one short message that picks up what was last
    discussed or is pending and ends with one easy question or next step.
    No pressure, no invented offers, prices or deadlines, in the
    customer's language. If the chat shows the customer said no or asked
    not to be contacted, the model declines and the panel says so.
  - We wrote less than 48 hours ago: no model call; the panel says a
    follow-up now could feel pushy, with **Suggest one anyway**.
  - On Meta, once the 24-hour window is closed, only an approved
    template can reach the customer: the message is shown as a guide
    and the button opens the templates instead of the reply box.

  A failed send does not count as our last message. Nothing is sent.

  **Gone quiet** on My worklist (migration 380, `lib/worklist/quiet.ts`)
  lists the chats in the quiet state (48 hours to 30 days; older ones
  are Recycle's) that the person can see. A row opens the chat with
  `?assist=restart`, which opens this panel and asks for the restart
  once; the flag is then dropped from the URL.

- **Ask**: a free question about the chat ("which documents are
  missing?", "did we promise a call back?"), answered from the chat only.
- **Suggest actions**: up to four cards, at most one of each kind: set a
  chat tag (main and sub), create a follow-up task (the person's own,
  source chat), assign the chat (only to people the person's own Assign
  menu offers), add an internal note. Nothing changes until the person
  presses **Confirm** on a card; **Dismiss** throws it away. Cards left
  open when the panel closes or the chat changes are dismissed.

**How it is kept safe.** The panel is the first caller of the assistant
safety layer (`docs/assistant-safety.md`). The chat is read through a
READ tool on the person's own database client, so only what they can see
goes in, at most the last 60 messages (each clipped); team notes never do.
Each suggestion is a WRITE tool call made in the `supervised` mode: the
database records a pending action (5 minutes, at most 5 open per person)
and nothing runs. Confirm sends the person's session confirmation
(`POST /api/assist/pending/[id]`) and then the same action, with the
same arguments, through the guard again (`POST
/api/assist/chat/[id]/run`), which consumes it once; the write itself
goes through the same path the rest of the inbox uses (tags compare-and-set
with their automations, the tasks insert, the assign write, the notes
table), as the person, so the database still decides. No tool sends to
a customer and none is DANGEROUS. Tags and teammates go to the model as
ordinals (T1, T1.2, M3), never ids; the server maps them back and drops
anything it does not recognise.

**Key and cost.** The workspace's own AI key and model (AI Agents →
Assistant), through the same provider path as the composer's draft,
which masks identifiers and asks the transfer register first (purpose
`chat_assist`). Spend is logged as mode `chat_assist` and shows as
"Chat assistant" in Token usage. Requests share the AI draft's limits
(20 a minute per person, 60 per workspace) and the safety layer's (30 tool
calls a minute per person).

## Translate (migration 154)

Two inbox buttons use the same AI key as the bot and **Draft with AI**.
A new translation needs AI switched on in Settings → AI Agents; a saved
one (below) still shows while it is off, since it spends nothing.

- **Translate** shows under a customer's text message, or photo or video
  caption, written in Arabic: at least two Arabic letters, making up at
  least 30% of the letters, so a mixed Arabic and English message
  qualifies. Clicking it shows the English in the same bubble, and
  **Show original** switches back. Anyone who can read the chat may use
  it, viewers included. The English comes from the small model when one
  is set (`model_small`), else the standard model. Each translation is
  saved in `message_translations`, one per message, so the next click,
  by anyone, is answered from the saved copy and spends nothing. A
  message whose text has changed is translated again. Deleting the
  chat or the contact deletes its saved translations.
- **Translate to Arabic** shows in the composer, next to the template and
  AI-draft buttons, once you type something that is not already Arabic.
  It replaces your text with Modern Standard Arabic from the standard
  model. Edit it, send it, or click **Undo** to get your text back. Nothing
  is sent until you press Send, and the draft is not stored. Agents and
  up.

Both keep numbers, amounts, dates, phone numbers, links and placeholders
such as `{{1}}` unchanged, and treat the message as text to translate,
never as instructions. Token use appears as **Translations** in AI usage
(mode `translate`). Each person may make 60 translate requests a
minute, and a workspace 120 AI translations a minute; answers from a
saved copy don't count toward the second limit.

## Why didn't the AI reply?

Every dispatch records an outcome on the conversation and in an events
table (admins read it). The banner warns **"AI didn't answer the last
message: <reason>"** for a wrong number, an automation that answered,
rate limiting, campaign-only mode, a message that came in late, or a
provider error.

| Outcome                 | Meaning                                                                                           |
| ----------------------- | ------------------------------------------------------------------------------------------------- |
| `replied`               | The bot sent a reply.                                                                             |
| `handed_off`            | The bot handed the chat to a person (a gate or the model).                                        |
| `held_for_review`       | TypeSafe held the draft; it waits on the chat.                                                    |
| `skipped_number`        | The message arrived on a number the bot does not answer, or the chat is pinned to another number. |
| `skipped_automation`    | A Flow or automation consumed the message.                                                        |
| `skipped_assigned`      | The chat is assigned to a person.                                                                 |
| `skipped_paused`        | The bot is paused on this chat.                                                                   |
| `skipped_campaign_only` | Campaign-only mode is on and the chat did not come from a campaign.                               |
| `skipped_rate_limited`  | The provider or the per-chat pace refused the call.                                               |
| `skipped_late`          | The message reached the CRM over an hour after it was written: its number was not connected.      |
| `skipped_superseded`    | A newer customer message took over this dispatch.                                                 |
| `skipped_cap_race`      | Another dispatch claimed the last reply slot first.                                               |
| `skipped_nothing`       | Nothing to answer: no text, AI off, or nothing new.                                               |
| `error`                 | The dispatch failed.                                                                              |

A contact marked do not contact or opted out gets no bot message at all: the chat goes to a person (`handed_off`), with no hand-off message.
A failed dispatch or a spent account-wide limit, on a chat the bot answers, pins it as Important and rings the bell once; the bot stays on.

Settings → AI Agents → Overview also shows an **activity card for the last 7 days**:
replies by tier and model, hand-offs, held drafts, the reasons the bot
did not reply, and how many routings came from Jev versus the rule.

### Troubleshooting: the AI didn't reply

| Outcome                                  | What to do                                                                                                                                                                   |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `skipped_number`                         | Pick _Every number_ in Settings → AI Agents → Auto-reply → _Reply on_. A chat pinned to another number, a personal one and one of HR or another department stay skipped.       |
| `skipped_automation`                     | A Flow or automation answered first. Check the keyword automations and Flows on that number.                                                                                 |
| `skipped_assigned`                       | Unassign the chat, or reply yourself.                                                                                                                                        |
| `skipped_paused`                         | Press **Resume & reply** in the banner, or set an auto-resume time. Hand-offs and Take over need a manual resume.                                                            |
| `skipped_campaign_only`                  | Turn off _Campaign replies only_ in Settings → AI Agents → Auto-reply, or reply to the customer yourself.                                                                    |
| `skipped_rate_limited`                   | The provider is limiting you. Check the provider's quota and billing, then wait.                                                                                             |
| `skipped_superseded`, `skipped_cap_race` | Normal: another dispatch answered. No action.                                                                                                                                |
| `skipped_late`                           | Answer yourself. A number that comes back hands over everything it missed at once; the bot leaves that alone, so that the number is not blocked again.                       |
| `skipped_nothing`                        | The message had no text (a sticker or media only), or AI is off.                                                                                                             |
| `held_for_review`                        | Open the chat and Send, Edit or Discard the draft.                                                                                                                           |
| `error`                                  | See the detail in the banner and the server log. The usual cause is a provider error: check the API key, model name and quota.                                               |

## Behaviour changes

- The bot no longer stands down for every message when **any** keyword
  automation exists. It stands down only when one **matches** the
  message.
- **Two quick messages get one reply that answers both.** The bot waits
  3 seconds (`AI_BURST_WAIT_MS`) for the customer to finish; messages
  within 2 minutes of each other are joined. A photo or voice note with
  no caption never makes the bot drop the text before it.
- A WhatsApp send failure after the bot drafted a reply now **hands the
  chat to a person**.
- Hand-offs ring a **bell for owners and admins** when no hand-off agent
  is set. When one is set, the assigned agent already gets the
  assignment notification.

## Environment variables

| Variable                   | Default | Effect                                                                                                                                                     |
| -------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AI_BURST_WAIT_MS`         | `3000`  | How long the bot waits for a customer to finish typing before answering. `0` disables the wait; the newest-message check still runs.                       |
| `AI_REQUEST_TIMEOUT_MS`    | `30000` | Per-call timeout for the AI provider.                                                                                                                      |
| `AI_DISPATCH_BUDGET_MS`    | `50000` | Total time one auto-reply may take (the webhook allows 60 s). A retry or rewrite that would not fit is skipped and the chat is handed to a person instead. |
| `AI_CONTEXT_MESSAGE_LIMIT` | `20`    | How many recent text messages are given to the model.                                                                                                      |

Restart the app after changing them.
