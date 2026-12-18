# Customer withdrawals and the daily follow-up

From 12 Dec 2026 a customer withdrawal goes through the CRM first.

1. **Coordinator** opens the case, Overview → _Customer withdrawal_ → **Ask to withdraw**, with the reason.
2. **Interview agent** reads the coordinator's WhatsApp chat with the customer and asks the coordinator up to three questions (sidebar → _Case questions_, and a WhatsApp nudge).
3. **Feedback agent** then asks the RO handling the case and the RO's team leader. If one of them is moved off the case or leaves before answering, the question goes to the case's current RO or team leader instead (within a minute); with nobody to ask, it is dropped and the request goes on to the team leader's decision.
4. **Team leader** approves, or rejects with a note, on the case's Overview.
5. **Coordinator** presses **Submit to Compass**. Compass records Customer Withdrawn within a few minutes. A Customer Withdrawn set directly in Compass is refused.

If the coordinator who asked is moved off the case before answering the interview questions, the request waits: the coordinator who asked, or an owner or admin, cancels it on the case's Overview, and the case's coordinator asks again.

Agency withdrawals are unchanged.

## Compass's API key

Compass reads submitted withdrawals and reports back through the public API
(`GET /api/v1/case-withdrawals`, `POST /api/v1/case-withdrawals/{id}`) with a
key that has the **`case_withdrawals:sync`** scope (Settings → API keys).
Give that scope to Compass's key only: a key with it can mark a withdrawal
done. A key's scopes cannot be changed, so when Compass needs it, create a
new key with the scopes Compass already uses plus this one, hand it over,
then revoke the old key. Until then Compass's calls answer 403.

## Daily follow-up (9:00 Dubai)

Every open case that has not changed stage for 7 days (any submission date):

- the agent checks the CRM for an answered call or a WhatsApp from us to the customer;
- the RO and the team leader are asked what they have done and what comes next (someone who has not yet answered the last such question on that case is not asked again until they do);
- no contact: the RO is asked why;
- a call was made: the team leader listens to the recording (Calls) and marks it verified or not;
- customer not in the UAE: the RO or leader saves the expected return date; the case is not chased until that day and is chased on it;
- a digest of every stalled case goes to the digest person's WhatsApp.

## Coordinator reminders (migration 454)

In the same daily run, the case's coordinator is chased by the status Compass last sent for the submission:

- **Not submitted yet** (status To Submit): every day, the coordinator is asked why the case is not submitted, what is missing and when they will submit it, until Compass sends another status (for example Submitted) or the case closes.
- **In bank fulfilment** (status Bank Fulfillment or Bank Fulfilment): every third day (counted from the day the status arrived, then from the last time they were asked), the coordinator is asked whether they discussed the case with the bank and what the bank's feedback is.
- Each is asked again on schedule whether or not the last one was answered; the older open question is then taken off _Case questions_, so the coordinator sees one per case. Once the case moves on, its open reminder is taken off too. Answers stay on the case.
- Cases with an open withdrawal request, closed cases and cases with no status from Compass are not chased. A case that names no coordinator is listed in the digest as "no coordinator named"; nobody is asked.
- The digest lists both groups under the stalled cases.

The reminders are on whenever the daily follow-up is switched on. Status matching ignores upper/lower case, `_` and extra spaces. To change the lists, the interval or switch the reminders off, as owner/admin: `PUT /api/withdrawals/reminders` with
`{ "enabled": true, "submitStatuses": ["To Submit"], "bankStatuses": ["Bank Fulfillment"], "bankEveryDays": 3 }` (1-30 statuses per list, 1-30 days); `GET` shows what is saved.

## Switching it on

As owner/admin: `PUT /api/withdrawals/settings` with
`{ "enabled": true, "runAt": "09:00", "idleDays": 7, "channelId": "<number id>", "digestUserId": "<user id>" }`.
Staff need their WhatsApp number under Settings → Members. The number must be one of the workspace's company numbers on a linked device: a personal number or a Meta number can't be chosen, and nor can a digest person who is not a member of the workspace.

A workspace with a number for automatic messages (Settings → Staff alerts, `docs/staff-alerts.md`) sends the questions and the digest from that one, and then `channelId` may be left out. Without it they go out from `channelId`; while that number is disconnected, has reached its daily limit or is refused by WhatsApp, another connected Whapi or OpenWA company number sends them.

Each person gets one WhatsApp per run listing the cases their new questions are on (up to 10, then "and N more"), with a link to _Case questions_. Only questions from the last 24 hours are sent, so switching the follow-up on later does not send a backlog. A message that did not go out (number down) is tried again on later runs, up to 5 times; the questions stay on _Case questions_ either way. A WhatsApp that got no clear answer may have gone out, so it is not sent again. While the [number for automatic messages](staff-alerts.md) is disconnected and no other number may stand in, the questions wait for it (24 hours at most); a digest that is due then is not sent later. Nobody who has been deactivated, or who can no longer open the case, gets a WhatsApp or a new question.

The interview agent uses AI only while the workspace's AI is switched on (Settings → AI); otherwise it asks the fixed questions. Its calls show on the AI usage screen as _case_withdrawal_.
