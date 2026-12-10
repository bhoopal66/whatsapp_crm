# Agent reviews

A check on a new agent's first month. **Team → Agent reviews**. The AI
can review their calls by itself (migration **413**), and their team
leader can review a few of their conversations by hand (migrations
**403** and **412**).

**A new agent** is anyone added to the workspace in the last 30 days
(any staff role), counted from the day they were added.

## Automatic call reviews

Off until an owner or admin switches on **Review new agents' calls
automatically** at the top of the page.

Every day, for every new agent, the app takes the day's **three longest
calls** with at least a minute of talk, turns the recordings into text on
your own server, and asks the workspace's AI for a call analysis
([call-transcripts.md](call-transcripts.md)) with a **score out of 10**
and coaching. Everyone gets the same sample, so averages can be compared.

- **When.** A day's calls are picked after 1 a.m. Dubai time. When it is
  first switched on, the last 7 days are reviewed, newest day first, so
  scores come in over some hours.
- **Which calls.** Calls with a customer, from the agent's first 30 days,
  whose recording can be played. A call with nothing to score (nobody
  speaks, a voicemail, a few words) is left out and the next longest
  takes its place.
- **The scale is fixed.** 1–3: careless, rude or misleading. 4–5: read
  out an offer and hardly listened. 6–7: polite and clear, the basics
  covered. 8: also asked what the customer needs, answered objections and
  agreed a next step. 9–10: all of that, exceptionally well. Whether the
  customer bought does not count.
- **Who sees it.** Owners, admins and HR see every new agent; a team
  leader sees the agents of their teams; the agent sees nothing. A call's
  report and recording open only for someone who can open that call;
  others see its score.
- **Treat a score as a reason to listen,** not as a verdict. The text is
  machine-made, worst where the line is bad or the call is in Malayalam,
  and the recordings do not say who is speaking. The average over many
  calls says more than one score.

### What it needs

1. **A speech-to-text service on your own network**, set by the operator.
   The one in `scripts/speech-server` needs no graphics card; its README
   has the commands, and [call-transcripts.md](call-transcripts.md) the
   settings.
2. **AI switched on** with a working key (AI agent settings). Each
   reviewed call is one AI call. They show as **Call reviews** in the AI
   usage and count towards the daily AI spending limit.

The page says which of these is missing before you switch it on. When
something stops the reviews later (the service is down, the AI account has
no balance, the spending limit is reached), it says what and since when,
and they go on by themselves once it is put right. A call that fails is
tried three times; **Try them again** puts the failed calls of the last
14 days back.

### What leaves your server

- **Recordings: never.** A speech-to-text address outside your own
  network is refused here, even one that call transcripts would accept.
- **The text** goes to the workspace's AI provider, without the name or
  number the CRM has for the customer, and with phone, ID, card and
  account numbers masked, also when they are read out in words. Amounts,
  rates and dates are kept. Masking is best effort: a number the service
  misheard badly can get through, and names said on the call are not
  masked. In our last test (50 made-up
  numbers read out by computer voices at phone quality, in six languages)
  47 were masked, two were never written down and one garbled Urdu number
  stayed; real calls are noisier. Each call is logged as
  `call_review` in the AI transfer register, and refused while the
  workspace requires a legal basis it has not recorded
  ([privacy.md](privacy.md)).
- **The text stays with the recording** as its transcript, so whoever may
  play that recording can read it too, even where call transcripts are
  off. It is deleted with the recording, and the report with it. The score
  and the call's date stay.

## A team leader's own reviews

- **Their team leader** (Settings → Teams) reviews them: up to **3**
  conversations per new agent, chosen from their calls and WhatsApp
  chats of those first 30 days. A call counts when its recording can
  be played or it has a transcript
  ([call-transcripts.md](call-transcripts.md)); a chat counts when the
  agent wrote in it. Once the agent is past day 30 they leave the list.
- **HR** (anyone with an HR role: Settings → HR team, recruiter or
  department team, lead or member), **admins and owners** read every
  review's scores and notes in the workspace. They don't write them.
- **The AI report** of a review (the analysis and the AI's coaching)
  opens only for someone who can open that call or chat themselves;
  anyone else sees a note that it is not theirs to open. It is fetched
  when the review is opened, not with the list. Opening a call review's
  report is recorded like opening that call's analysis (the call's
  access log), and a recording that can no longer be played opens no
  report.
- **The agent** does not see their reviews.

### Writing a review

1. Pick the agent, then one of their conversations (a call, by date,
   direction and length; a chat, by date and how many messages they
   sent). The newest come first, calls of under a minute after the rest.
   Picking a call shows its recording player, so you can listen to it
   right there (the play is logged like any other).
2. Optionally **Analyse with AI** (calls only when they have a
   transcript; a call without one is marked _recording only_: listen,
   then score it): the same report as a call's
   analysis (the customer's mood, engagement, pain points, key phrases,
   opportunities, other banks mentioned, next steps), and coaching with
   the AI's own score out of 10. It uses the Assistant (its switch and
   AI key), sees the conversation with numbers and IDs masked and no
   names, and goes through the AI transfer rule.
3. Give **your score** from 1 to 10 and your **notes**, and **Save**.

A saved review is **final**: nobody can change or delete it: not the
leader, not an admin or owner, not even through the database. The AI's
score is saved as the AI's; the leader cannot change it before saving.

### Privacy

The AI report inside a review is made from what the customer said, so
it goes when the customer's data does: a customer's erasure (Settings →
Privacy), the end of a call recording's retention period, a deleted call
or chat. Only that report is removed; the scores, the leader's notes,
who reviewed whom and when stay. A customer's data export includes the
AI report while it lasts. The leader's notes stay for good: write them
about the agent's work, not about the customer.
