# Customer withdrawals and the daily follow-up

From 12 Dec 2026 a customer withdrawal goes through the CRM first.

1. **Coordinator** opens the case, Overview → *Customer withdrawal* → **Ask to withdraw**, with the reason.
2. **Interview agent** reads the coordinator's WhatsApp chat with the customer and asks the coordinator up to three questions (sidebar → *Case questions*, and a WhatsApp nudge).
3. **Feedback agent** then asks the RO handling the case and the RO's team leader.
4. **Team leader** approves, or rejects with a note, on the case's Overview.
5. **Coordinator** presses **Submit to Compass**. Compass records Customer Withdrawn within a few minutes. A Customer Withdrawn set directly in Compass is refused.

Agency withdrawals are unchanged.

## Daily follow-up (9:00 Dubai)

Every open case that has not changed stage for 7 days (any submission date):

- the agent checks the CRM for an answered call or a WhatsApp from us to the customer;
- the RO and the team leader are asked what they have done and what comes next;
- no contact: the RO is asked why;
- a call was made: the team leader listens to the recording (Calls) and marks it verified or not;
- customer not in the UAE: the RO or leader saves the expected return date; the case is not chased until that day and is chased on it;
- a digest of every stalled case goes to the digest person's WhatsApp.

## Switching it on

As owner/admin: `PUT /api/withdrawals/settings` with
`{ "enabled": true, "runAt": "09:00", "idleDays": 7, "channelId": "<number id>", "digestUserId": "<user id>" }`.
Staff need their WhatsApp number under Settings → Members. A Meta number needs an approved template; a linked-device number sends free text.
