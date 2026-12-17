# Call analysis trial (Together AI)

Reports → Call analysis trial (`/reports/call-trial`) tries an outside
speech service on a few recorded calls, to see how good the result is and
what it costs. Only the superadmin and admins can open it. It is kept apart
from the rest of the CRM: it does not touch call transcripts, call
analysis, the AI usage figures or the automatic reviews of new agents'
calls.

Two models do the work, both at [Together AI](https://www.together.ai) on
one account and one bill:

| Step                                | Model                                                       | List price (read on 17 December 2026)                    |
| ----------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------- |
| Speech to text, with who spoke when | `openai/whisper-large-v3` (OpenAI's model, run by Together) | $0.0015 a minute of audio                                |
| Analysis of the text                | `deepseek-ai/DeepSeek-V4.1-Flash`                           | $0.30 per million tokens read, $1.20 per million written |

## Before you start

1. Sign in or create an account at
   [api.together.ai](https://api.together.ai).
2. Add credit under Billing. The account is prepaid; 5 dollars is far more
   than a trial of 20 to 100 calls needs.
3. Create a key under API keys and paste it on the page. The CRM checks it
   with Together (that costs nothing), stores it encrypted and never shows
   it again.
4. In Together's privacy settings leave **Prompt storage** off, as it is
   for new accounts: then Together keeps no copy of the calls.

## A trial, step by step

1. **Choose the calls.** Two people (the two with the most recorded calls
   are suggested) and 5, 10, 25 or 50 calls each. The page takes each
   person's newest recorded calls with somebody outside, 1 to 20 minutes
   long, of the last 30 days, that are not in the trial yet. It shows how
   many it found, how many minutes they are, and the expected cost.
2. **Start.** Only now are recordings sent. Three calls are worked on at a
   time. Keep the page open: closing it pauses the trial, and **Continue**
   picks up where it stopped.
3. **Read the results.** Open a call to listen to it, read its text by
   speaker, see the analysis (the same report as in
   [call transcripts](call-transcripts.md)) and say whether the text is
   right: good, partly right or poor.

A trial holds 500 calls at most.

## What the page shows

- **Cost so far**, per call and per minute of talk, in dollars and dirhams
  (3.6725 to the dollar). Every call sent counts, the failed ones too.
- **What every recorded call would cost**: the same models on all recorded
  calls of a minute or more of the last 30 days. Before the first result
  this is an estimate; afterwards it uses the trial's own average cost of
  an analysis.
- **Seconds per call**, from sending the recording to the finished
  analysis.
- The two people side by side: calls, minutes, average score, cost.
- Your verdicts on the text, and the languages heard.
- Calls that failed, with the reason, and a button to try them again when
  another try can help.

Together's answers name the audio's length and the tokens, not a price, so
the costs are worked out from its list prices above. The exact bill is in
the Together account. When Together changes its prices, change them in
`src/lib/call-trial/prices.ts`.

## What leaves the CRM

- The recording itself, under the neutral name `call.wav`: no name, number
  or id goes with it. What people say in it does, of course.
- Then its text, with phone, card and document numbers masked, plus the
  call's direction, day and length.

Both go to Together's servers in North America. Each transfer is noted in
the register under Settings → Privacy, as destination `together`. When that
page allows transfers only with a recorded legal basis and none is
recorded, the trial sends nothing and says so.

## Who sees what, and for how long

- Only the superadmin and admins open the page. Each opening of a text is
  logged like the opening of a transcript.
- The text goes with the recording: when the recording is deleted (its
  retention period, or by hand) the text and the analysis go too, and only
  the figures stay. Erasing a customer removes their calls from the trial,
  and their data export includes the texts.
- **Remove** on the key card takes the key out of the CRM. The results
  stay.

## When something goes wrong

| The page says                                           | What to do                                                                         |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Together refused the key                                | Check it in the Together account (copied in full, still active) and save it again. |
| Your Together account has no credit left                | Add credit there, then press Continue. No call is lost.                            |
| Your Together account may not use one of the two models | Look at the account's limits or plan at Together.                                  |
| Together does not offer one of the two models any more  | The model names are in `src/lib/call-trial/prices.ts`.                             |
| Settings → Privacy does not allow sending customer data | Record a legal basis there, or change the rule.                                    |
| No words were heard in the recording                    | Nobody spoke, or too quietly. The minutes were billed.                             |

A fault of a single call (a time-out, Together too busy) is tried three
times before the call counts as failed.

## Installing

- Migration `448_call_analysis_trial.sql`, after 418. Without it the page
  says which migration is missing; nothing else changes.
- No environment variable: the key is entered on the page. (The optional
  `TOGETHER_API_URL` is for tests with a stand-in on the same machine; any
  other address is ignored.)

## Ending the trial

Remove the key on the page and delete it in the Together account. To take
the results away as well, run in the database, with the workspace's id:

```sql
DELETE FROM call_trial_calls WHERE account_id = '<workspace id>';
DELETE FROM call_trial_settings WHERE account_id = '<workspace id>';
```
