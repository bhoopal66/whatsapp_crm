# Call transcripts

Turns recorded calls into text, so anyone who may play a call's recording
can also read it: under the recording on the customer page and on the
Calls list, **Transcript** shows what was said. Migration **357**.

It is off until two things are true:

1. **The operator runs a speech-to-text service** and points the app at
   it (below). Taamul Connect sends it audio and never needs a cloud
   provider: the recommended set-up keeps call audio on your own servers.
2. **An owner or admin switches it on** for the workspace: Settings →
   Phone system → **Call transcripts**.

Automatic call reviews ([agent-reviews.md](agent-reviews.md)) use the same
service and leave a transcript on each call they review, whether or not
this switch is on.

## The speech-to-text service

**The one in this repository** (`scripts/speech-server`; its README has
the commands and the measured accuracy) runs on the processor of your own
machine, in a container with no way out to the internet. It writes down
English, Arabic, Hindi, Urdu, Malayalam, Tamil and calls that mix them. A
call takes between a tenth and a third of its length. That suits automatic
call reviews, which wait for it. It does not suit this page's switch on a
busy team: the cron below gives a recording at most 40 seconds, so calls
over about two minutes would fail.

Any other server that answers the OpenAI-compatible
`POST /v1/audio/transcriptions` (multipart `file` and `model`, JSON
`{ text, language }` back) works too. Open models we suggest, by accuracy
on Gulf Arabic and English calls:

- **Cohere Transcribe Arabic** (2B, open weights, July 2026): the most
  accurate open model on the Open Universal Arabic ASR leaderboard by
  Cohere's own figures. Check its licence allows commercial use before
  relying on it.
- **Whisper large-v3 / large-v3-turbo** (MIT licence): Arabic, English
  and the two mixed; served by faster-whisper, for example through
  [speaches](https://github.com/speaches-ai/speaches), which speaks this
  API.

Try both on 20–30 of your own calls before choosing: dialect mix decides
it. Expect to need a GPU for anything beyond a handful of calls an hour.

| Variable | |
| --- | --- |
| `CALL_TRANSCRIBE_URL` | The service's base URL, e.g. `http://whisper:8000`. https, or plain http only to a host on your own network (a container name, loopback or a private address). |
| `CALL_TRANSCRIBE_MODEL` | The model name the service serves, e.g. `Systran/faster-whisper-large-v3`. Default `whisper-1`. |
| `CALL_TRANSCRIBE_API_KEY` | Optional bearer key, if the service asks for one. |

These are read at run time: set them and restart the app. Setting
`CALL_TRANSCRIBE_URL` to `https://api.openai.com` also works, but then
call audio leaves your servers: each recording passes the workspace's
**AI transfer rule** (Settings → Privacy, purpose `call_transcript`) and
is refused while the workspace requires a legal basis it has not
recorded.

## What is transcribed, and when

The phone-system cron (`/api/pbx/cron`, also run by the automations
cron) transcribes **one recording per run**, after every other step, and
only with at least 20 seconds of the run's budget left. Only recordings:

- of a workspace with transcripts switched on;
- fetched in the last 14 days;
- that can be played right now (`pbx_recording_playable`: fetched, not
  erased, the call notice confirmed when required, not a bank number
  while those are excluded). A held recording is transcribed once it
  becomes playable: one playback refuses is checked again an hour later
  (its transcript shows as failed meanwhile, error `unplayable`, no try
  used), behind every other failure waiting for a retry;
- up to 25 MB.

A failure is retried after an hour, three tries in all; one the service
refused outright (a bad key, a file it rejects) is not retried. A failed
transcript stores a short code only (`unreachable`, `cut_off`,
`unavailable`, `rejected`, `timeout`, …), never the service's message,
which may repeat the words.
A failed transcript whose recording was erased or has aged past the
14 days is given up on (`gone`, `expired`).

## Who can read a transcript

Exactly who can play the recording: an agent and up, or a call reviewer,
for a call they can see. Each opening is written to the call access log
as `transcript` before any text is sent, and refused the same way a play
is when the recording is held, erased or past the retention period. No
one can read the table directly, not even an owner through the database
API.

Through the public API, an API key with the `calls:transcripts` scope
can read a transcript (`POST /api/v1/calls/{id}/transcript`, see
[public-api.md](public-api.md)). A key has no person of its own, so it
reads on the standing of the member who created it, who must still be
an active owner, admin or call reviewer. The access log names that
member and the key, and the same refusals apply. The text then goes to
whatever the key's holder runs (for example an AI assistant through the
MCP server), so grant this scope only where you would let that client
listen to the recordings.

## Privacy

- A transcript is deleted with its recording: under the retention period,
  by a customer's erasure (Settings → Privacy) or the phone system's own
  erasure, and when its call is deleted. From migration **413** on, an
  erased recording can't get a new one either.
- A customer's data export includes the transcripts of their calls.
- With your own service, call audio never leaves your infrastructure.
- A transcript is machine-made: the screen says so, and it can be wrong,
  especially on names, numbers and dialect.

## Summary and suggested tasks

Under an open transcript, **Summarise and suggest tasks** asks the
workspace's Assistant (the same switch and AI key as the inbox and case
Assistants, agents and up) for:

- a short **summary**: why they talked, what was agreed, what is open;
- at most **two follow-up tasks** our side promised ("confirm with ADCB",
  "call back by 4"), each a card. **Create task** files it as the
  person's own follow-up on the call's customer; **Edit** changes its
  title first; **Dismiss** drops it. Nothing is created until the person
  confirms, and nothing is ever sent to the customer.

What the model sees: the transcript with identifiers masked (Emirates
ID, card, IBAN, account and passport numbers, OTPs, phone numbers,
e-mails), and only the call's direction, day and length: never the
customer's name, number or any id. A phone or ID number read out in words
("zero five zero…", "ज़ीरो फाइव ज़ीरो…") is masked too, in every language
the service above writes, unless it was misheard too badly to be
recognised. Amounts, rates, dates and times are kept where the words
around them show what they are ("salary 14350", "12, 24 or 36 months").
In doubt a figure is masked, so a row of small numbers ("nine to six, ten
to two, four to eight") can be lost. A phone number that sounds like a row
of amounts ("fifty five, two hundred, thirty four, fifty six") is masked
only after words such as "my number is" or "call me on".
Asking is a logged transcript read (refused the same way when the
recording is not playable), the call goes through the workspace's AI
transfer rule, and every proposal and confirmation is in Reports → Agent
activity.

## Call analysis

Under an open transcript, **Analyse call** asks the same Assistant for a
sales report on the call, saved with it (migration **402**):

- **Customer mood** (positive, neutral, negative or mixed) and how it
  moved over the call; **engagement** (high, medium or low);
- **pain points**, **key phrases** the customer used, **opportunities**
  for another product, **other banks or providers** they mentioned;
- **next steps**, each marked as ours or the customer's;
- **coaching**: a score out of 10 for how our team member handled the
  call, what went well and what to change.

**Create task** after one of our next steps makes it a follow-up task on
the call's customer (agents and up). It goes to the team member on the
call, who made the promise, when the person clicking can see them, and
to the person clicking otherwise (or when the team member can no longer
hold tasks). The task's title is the step; its note says which call it
came from and, when the call said one, its timing ("by Thursday"): the
due date is left for the person to set. The step is read from the saved
report, so opening it is logged as a transcript read and refused the
same way; a report analysed again since it was shown is refused rather
than filing a step nobody saw. A second click finds the open task
instead of filing it twice (it needs migration 463: until it is
applied, the button says the task could not be created). Nothing is
sent to the customer, and the customer's own next steps have no button.

Who sees what:

- The report, without the coaching, shows to whoever may read the
  transcript (an agent and up, or a call reviewer). Opening a saved one
  is logged as a transcript read and refused the same way.
- The **coaching and the score** show only to team leaders and up and
  call reviewers. The agent on the call does not see their own score.
- Running an analysis takes the Assistant switch and an agent and up,
  like **Summarise**. **Analyse again** replaces the saved report.

What the model sees is what Summarise sends: the transcript with
identifiers masked, the call's direction, day and length, never a
name, number or id. It goes through the workspace's AI transfer rule
and is counted as Assistant use.

A saved report goes with its transcript: the retention period, a
customer's or the phone system's erasure, a deleted call, and a
transcript made again all remove it. A customer's data export includes
the report on their calls, without the coaching. Like the transcript, a
report is machine-made: check it against the recording before relying
on it, and treat the score as a starting point for a conversation, not
a verdict.

Through the public API, a key with `calls:transcripts` can read a saved
report (`POST /api/v1/calls/{id}/analysis`), opened and logged as a
transcript is. The coaching and score go out only to a key that also
holds `calls:coaching`, and never for a call taken by the member who
created the key. The API cannot run an analysis.

A task filed from a call without a saved customer keeps the words of the step after the call is erased, like any task typed by hand.
