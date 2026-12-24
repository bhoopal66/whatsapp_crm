# Changelog

User-visible changes in Taamul Connect (previously `wacrm`).
Self-hosters: when pulling an update, check this file for any
**migration required** notes and apply the matching SQL files from
`supabase/migrations/` against your Supabase project before restarting
the app.

Versions follow [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Pre-1.0, `MINOR` bumps cover new modules; `PATCH` bumps cover bug fixes
and polish.

## [Unreleased]

### Added: the staff assistant can prepare a note on a customer

- **Ask for a note** in Ctrl+K → Ask the staff assistant, for example *add a note to Asha: she sends the salary certificate on Sunday*. The assistant finds the customer and puts the note under its answer, with the customer's name and the last four digits of their number.
- **Nothing is saved until you press Save note.** You can change the text first, or press Don't save. A prepared note waits five minutes.
- **A saved note is one of the customer's normal notes**, under your name: on the customer page and beside the chat, where it can be deleted like any other. A page of that customer that is open shows it at once.
- **Numbers hidden from the AI:** a phone number or e-mail that you typed yourself is put back into the note. An ID, card or IBAN number shows as a mark such as [EID]; press Edit to write it in.
- **The staff assistant now also finds the customer's normal notes** when you ask about them, not only the facts in Memory. Like everything else it looks up, they go to the workspace's AI provider with ID, card, phone and e-mail patterns masked. The internal notes inside a chat stay out.
- **Fixed:** when the staff assistant shortened a long message for the AI, a number standing right at the cut was sent in part. It now hides numbers first and shortens afterwards.
- The same people can use it as before, under the same switch. Reports → Agent activity lists each note.

### Fixed: the labels of the charts can be read in dark mode

- In dark mode the numbers, days and names along the charts were black on the dark card: on Reports → Funnel and Reports → Tags, Team activity, the call analysis, AI usage, Message costs and a bank's dashboard. They now have the grey of the other small text, in both modes.
- All of them are the same small size, and long ones such as "$1,800.00" are no longer cut off at the edge.
- In Arabic they stand beside the bars, no longer on them.
- A grey mark in a legend, such as the one of "Not interested", has the colour of its bars.

### Added: a deal's qualification checklist (**Migration required: 478**)

- **Migration required:** apply `supabase/migrations/478_deal_qualification.sql` (needs 088, 229 and 332) before the new build: the deal form's checklist and the qualification API read the new table.
- **Qualification:** the deal form shows a **Qualification** checklist with its score, for example 4/6. It covers Budget, Authority, Need, Timeline, Eligibility and Documents.
  - Each criterion is Yes, No, Unknown or not assessed, with a short note on what backs it.
  - A change saves straight away.
  - Whoever sees the deal sees the checklist. Agents and up change it.
- **API and MCP:**
  - `GET` and `PATCH /api/v1/deals/{id}/qualification`, on the existing deal scopes.
  - The MCP server (0.19.0) adds `get_deal_qualification` and `set_deal_qualification`.
- **Privacy:** a PDPL export carries the checklist of the customer's deals. An erasure clears its notes and keeps the yes / no statuses.
- **Sales plugin:**
  - **deal-review** and **deal-advance-gap** start their qualification from the checklist instead of saying Taamul has none.
  - **close-plan** turns each No or Unknown into a step.
  - Two stale lines are corrected: **crm-hygiene-check** now writes a missing next step to the deal, and **forecast** writes the forecast category through `update_deal`.

### Changed: WhatsApp groups of submissions are made at a safe interval (**Migration required: 477**)

- **Migration required:** apply `supabase/migrations/477_groups_apart.sql` with the role that applied 457, before the new build (safe to run twice). It works with the build before it too.
- Two WhatsApp groups are made at least 30 minutes apart, whichever of your phones makes them, and at least 15 minutes once all of them have been linked for more than eight days. Before, each phone kept only its own pace, so several free phones could make groups within a few minutes, most with the same bank's people in them. To WhatsApp that looks like one sender.
- When WhatsApp refuses a group, its page says why, and the next phone waits just as long. The groups behind it go first, so one that WhatsApp refuses on every phone does not hold up the others.
- Groups that staff make by hand on the Groups page are not held back.

### Changed: all your phone numbers make the submission groups, one after another (**Migration required: 476**)

- **Migration required:** apply `supabase/migrations/476_groups_in_turn.sql` as a superuser or a BYPASSRLS role after 475 and before the new build (safe to run twice; run it again after 267, 441, 457 or 466). It works with the build before it too.
- One number made the WhatsApp groups of nearly all submissions. WhatsApp blocks the phone that makes the most, and when it did, the groups waited for days. Now the linked company phones make them in turn, Whapi and OpenWA numbers alike: the next group is made by the phone whose last one is longest ago.
- A number limited to certain people takes its turn too, because a group belongs to its case. Whichever number made it, the people of the case see it and write in it as before. A case whose agent may use no number now gets a group as well.
- A phone that is disconnected, or was linked less than a day ago, is left out until it is ready again. When one cannot make a group, the next one does.
- All phones keep the same pace, the slowest among them. While one of them is in its first week after it was linked, each makes at most one group an hour and five a day.
- No group is made in your quiet hours, while Team activity → Daily limits refuses new chats in them.
- On an OpenWA number, messages, files, joins and leaves in these groups come in as on a Whapi number. WhatsApp Web often hides who somebody is; the CRM asks the phone, so that it knows the customer and the coordinators by their numbers. The gateway has to be OpenWA 0.34 or later.
- With one number chosen in Settings → WhatsApp → **Sending rules** instead of all phones, the agent's own number makes the group, as before.

### Fixed: calls cut by the phone system leave the screen

- When the phone system restarts, the calls going on are cut and it never says that they ended. Such a call stayed on people's screens for up to a day and came back after every reload, although hanging up said it was over. It now goes within about 25 minutes, and in the calls list it is closed after a day also when the day was busy.
- The CRM reads much less from the phone system: only the records around such calls and each of them at most once an hour, instead of most of the day every 15 minutes.

### Fixed: old chats of another number are not taken for missed messages (**Migration required: 475**)

- **Migration required:** apply `supabase/migrations/475_missed_on_another_number.sql` after 474 (safe to run twice; run it again after 471). It works with the build before it too.
- A phone keeps its chats when a different number is set up on it. When two numbers were linked again after an outage, each one's phone handed over chats the other number had already received, and the CRM took them for missed. No message came in twice, because company numbers share one chat per customer. What customers wrote to somebody's personal number could have come in a second time, in a chat the whole team can read. Now the CRM leaves out everything it already has from a customer, whichever of your numbers it came in on.

### Fixed: the notification about missed messages counts only new ones

- When a number came back after an outage, the notification for admins also counted messages the CRM already had from before the number went down, so it could name over a hundred where a dozen were new. No message came in twice. Now only messages that are new to the CRM are counted.
- What staff wrote on their own phone during the outage, to somebody whose number WhatsApp hides, could be left out when there were many such messages. They now come in too.

### Fixed: OpenWA numbers lose no message while the CRM restarts

- When the CRM was updated or restarted, a message to an OpenWA number could be lost if the restart took longer than 15 seconds. The gateway now keeps offering it for 75 seconds. Numbers linked before are changed over by themselves, within five minutes of the update.
- The gateway answers a limited number of questions an hour. When fetching missed messages reaches that limit, it now waits as long as the gateway says and then goes on where it was. The import of a personal number's history waits as well. Before, it gave up on each chat or file it asked for in that time.

### Added: the messages a number missed while it was down come in when it is back (**Migration required: 471**)

- **Migration required:** apply `supabase/migrations/471_missed_messages.sql` after 470 and before the new build (as a superuser or BYPASSRLS role; safe to run twice; run it again after 226, 296, 302, 432 or 458). The first run also takes up the numbers that came back in the last 7 days. It cannot know whether such a number is still the same phone: an OpenWA number shows it by its older messages, for a Whapi number confirm it with the statement in section 5 of the file. Without that nothing is fetched from it, and after some 14 hours a notification says so.
- A number that is blocked, logged out or not linked receives nothing, and what customers wrote meanwhile was only on the phone. Now the CRM fetches it when the number is linked again: chats and the groups the CRM keeps, with photos, documents and voice notes, once a minute after the number is back and again after 15 minutes, an hour and 6 hours, because WhatsApp hands the messages over bit by bit. It works for Whapi numbers and OpenWA numbers, staff's personal ones included.
- Each message stands in its chat at the time it was written and says underneath when it came in. Nothing comes in twice.
- Admins get one notification with the number of messages (for a personal number its holder does). It also says when something could not be read or came without its file, so that somebody can look at the phone.
- The CRM sends nothing by itself for a message that comes in more than an hour late: no bot, flow, automation, holding reply, or question about a document in a group. The chats are unread and wait for a person. Assignment, tags, priority and pins work as always, and a STOP counts.
- The time a customer waits, the answer times in the reports and the 30 minutes until the chat's person gets a draft count from when the message came in. In Recruitment a late message is overdue no sooner than any other, and a candidate's chat that opens for it sends no "CV received".
- On Whapi numbers a post of a WhatsApp channel is no longer taken for a customer's message.
- When another phone is linked than before, nothing is fetched from it, and the notification says so. The official number cannot fetch anything: Meta does not keep it.

### Changed: new chats are shared evenly between your phone numbers (**Migration required: 466**)

- **Migration required:** apply `supabase/migrations/466_share_new_chats.sql` as a superuser or a BYPASSRLS role before the new build (safe to run twice). Until it is applied everything goes out from the default number, as before. The first run switches the sharing on and removes the sending rules that name the default phone.
- Every new chat, campaign and automatic message without a number of its own went out from one number, and WhatsApp blocks the phone that starts the most chats. Now each new chat goes out from the linked company phone that started the fewest that day. A phone that is down gets none, and one that comes back takes its share from then on.
- A person's new chats go out only from numbers that person may use: their own and those open to everyone, in turn. The screens show which number a new chat goes out from, as before.
- A number limited to certain people gets their new chats and nothing else: no campaign and no automatic message goes out from it unless Sending rules names it, or it is the default number. Open it to everyone to have it share all of the work.
- A campaign is divided over the phones. A customer who has a chat gets it from the number of that chat, unless the message would start that chat anew and the number may start no more that day: then it goes out from another phone. A campaign uses at most half of each phone's new chats of the day (while the daily limit is on), also when only one phone is connected, so that staff can still start chats. If one phone fails, the others finish the campaign.
- A number for **new chats** in Sending rules now also counts for New chat and for the message box on the customer page, which went by the default number until now.
- New submission groups are divided between the Whapi numbers.
- Nothing changes for a chat that has begun or for a WhatsApp group: both stay on their number. The official number, personal numbers, the number for automatic messages and the numbers of HR recruiters take no part.
- Settings → WhatsApp → **Sending rules** shows who takes part, under **Default number**. Choose one number there to send everything from it again. A kind of message with a number of its own still goes out from that one.

### Changed: the AI answers on every number (**Migration required: 467**)

- **Migration required:** apply `supabase/migrations/467_ai_reply_every_number.sql` (safe to run twice). The first run switches _Every number_ on for every workspace; a workspace that goes back to one number afterwards keeps that.
- The bot now answers on whichever number the customer writes to, instead of on one. Settings → AI Agents → Auto-reply → **Reply on** still offers one number only.
- As before it leaves alone chats that belong to a person (they get a draft instead), staff's own numbers, and chats of HR and other departments.
- It also leaves alone a message that reaches the CRM more than an hour after the customer wrote it. A number that was blocked or not linked hands over everything it missed at once, and an answer to all of that in one minute could get the number blocked again. The chat says that a person has to answer. Flows, journeys and automations send nothing to such a message either; assignment, tags, priority and pins work as always.
- Settings → WhatsApp → **Sending rules** and the page of a number say on which numbers the AI answers.

### Fixed: team chat when two people do something at the same moment (**Migration required: 469**)

- **Migration required:** apply `supabase/migrations/469_chat_lock_order.sql` after 468 (safe to run twice; run it again after 157 or 368).
- Two people who pin a message in one channel at the same moment, or somebody who edits a message while an admin deletes the channel, no longer get an error.
- A bank guest keeps their deal rooms on the screen when the list of channels cannot be loaded.

### Fixed: campaigns can be created through the public API (**Migration required: 470**)

- **Migration required:** apply `supabase/migrations/470_api_campaign_create.sql` (safe to run twice; run it again after 038).
- `POST /api/v1/broadcasts` always answered with an error and sent nothing. Campaigns made in the CRM were not affected.

### Fixed: a failed message says why, instead of "HTTP 502"

- When a message does not go out, the chat, the customer's page and a submission group now say why: for example that the number that sends is not connected, or that WhatsApp has blocked it. The CRM always knew the reason, but Cloudflare replaced our answer with a page of its own, so people read "HTTP 502" or that the message "may not have been delivered".
- **Retry** and the offer to send from another number are there again when the message certainly did not go out.
- When the number written to has no WhatsApp account, the message names it: "+971 … does not seem to be on WhatsApp. Check the number, or call the person." Forwarding says so for each chat.
- A reply to a message that is no longer on the phone says so. Before, it looked as if the number was down.
- The other screens no longer show a status code or the browser's own error either. They say what the server said, or in your language that you are signed out, that a file is too big, that there were too many tries, or that the CRM did not answer.
- For self-hosters: an internal route that answers 502 or 504 now arrives as 503 with the header `x-app-status`. The public API (`/api/v1`) keeps its statuses.

### Changed: team chat shows only channels and direct messages (**Migration required: 468**)

- **Migration required:** apply `supabase/migrations/468_chat_channel_type.sql` (needs 449; as a superuser or BYPASSRLS role; safe to run twice; run it again after 330 or 449). The build works without it, except for the change of type below.
- The list in Team chat has three sections, each in a block of its own: **Announcement channels**, **Private channels** and **Direct messages**. The WhatsApp inbox, the calls and the deal rooms are no longer in it. WhatsApp chats and calls are in the main menu as before; deal rooms open from the customer's page, a deal or the contact panel of a chat. Bank guests keep their deal rooms in the list.
- Each section folds with a click and has its own **+**. **+** by Private channels opens New channel on that type. Saved messages are the bookmark at the top.
- A superadmin or admin can change a channel's type. Open the channel, then the gear, then **Change to private channel…** and tick who stays: everyone else loses the channel, its messages and its files at once. **Change to announcement channel…** opens it to all staff, with everything already in it. The change is in the audit log.

### Added: the numbers page says when WhatsApp has blocked a number

- When Whapi reports that WhatsApp has blocked a number, Settings → WhatsApp → **Numbers** shows it as **Blocked by WhatsApp**. Only WhatsApp can lift a block, so a QR code or Whapi's support does not help.
- **Get it unblocked** has the steps: open WhatsApp on the phone itself and tap **Request review**. If WhatsApp opens as usual there, the number is not blocked, and the window has a message for Whapi's support.
- The alert that admins get when a number stops says so too, and so does the message that staff see when they try to send from it.

### Fixed: the numbers page asked for a QR scan that Whapi does not offer

- When Whapi cannot get a number's channel running, there is no QR code to scan and the phone may still be linked. Settings → WhatsApp → **Numbers** now shows such a number as **Not starting** and says that Whapi's support has to restart it.
- **Ask Whapi support** has the message to send them, ready to copy: the channel ID, its state with the reason Whapi gives, and since when it is down. When the phone has to be linked again after that, the same window shows the steps.
- The alert that admins get when this happens says the same. Before, it asked them to restart the channel themselves or to scan again.
- Both windows for a Whapi number say that it rests after it is back: no new submission groups for 24 hours, then at most one an hour and five a day for a week.

### Fixed: customers' messages show in a submission group whose number is disconnected

- While the WhatsApp number of a submission group is disconnected, what the customer and others write in the group now still shows on its page, with its files. It comes from the phones of staff who are in the group and have their own number linked in the CRM. The bells, the case's response time and the customer's documents folder work as usual.
- Messages of the last week that were missed this way appear as well. A message that arrived late says when it was sent and when it arrived here.
- The notice on the page says that messages still show. If no linked phone of a colleague is in the group, it says as before that messages may be missing.

### Changed: a WhatsApp number rests after its phone is linked

- For the first 24 hours after its phone is linked, a number makes no WhatsApp group for a submission. Then it makes at most one an hour and five a day for a week, and after that as many as before (four an hour, twenty a day). WhatsApp logged phones out that made groups soon after they were linked. Customers in the queue wait longer for their group.
- The page of a submission says when its number can make the next group. When the number is disconnected it says so, instead of an error from the gateway, and the system makes the group by itself after the number is back.
- Groups somebody makes by hand on the Groups screen are not held back.

### Added: a note on each company number (**Migration required: 465**)

- **Migration required:** apply `supabase/migrations/465_number_note.sql` (safe to run twice) before the new build: the numbers page reads its column and cannot load until it exists.
- Settings → WhatsApp → **Numbers**: every company number can have a note, for example which phone it is on. **Add note** writes it, the pencil changes it, and saving it empty takes it off.
- The note shows under the number in the list and on the number's own page. The number for automatic messages has one as well.
- Up to 200 characters. Only superadmins and admins see it.

### Changed: staff write in submission groups from their own WhatsApp number

- What you send in a submission group now goes out from your own WhatsApp number, if that number is linked in the CRM and is in the WhatsApp group. It goes out as you wrote it, without "Name (Label):" in front, and it no longer matters whether the group's own number is disconnected.
- Everyone else's messages still go out from the group's number with the name in front, and so do all automatic messages (welcome, status updates, invites).
- Above the message box you see which number your message goes out from. When the group's number is disconnected, the page says so.
- If your own number cannot say whether it is in the group, the message goes out from the group's number as before, as long as that one is connected.
- An @mention sent from a number linked with a QR code now notifies the person. Before, WhatsApp showed it as plain text.

### Changed: the WhatsApp settings are two clear pages (**Migration required: 464**)

- **Migration required:** apply `supabase/migrations/464_number_status_since.sql` (needs 407; safe to run twice) before the new build: the numbers page reads its column and cannot load until it exists.
- Settings → WhatsApp has **Numbers** instead of Connections and Numbers & access, and **Sending rules** instead of Routing. Old links and bookmarks open the right one.
- **Numbers** starts with how many company numbers work. Below that is what needs fixing, the most urgent first, each with the button that puts it right:
  - a phone that is no longer linked, since when, and which number new chats go out from until it is back;
  - a token that stopped working, a Whapi subscription that ended, or customers' messages that do not arrive;
  - another app that also gets a number's messages, a low rating by Meta, and a number at or near its daily limit of new chats.
- Every company number has one line, however it is connected: its state and since when, today's messages, new chats against the daily limit, and who can use it. Before, numbers linked with a QR code were missing from Connections.
- A click opens the number's own page: whether it is linked, receives messages and is read by another app; today's figures; who can use it; what goes out from it; its connection settings; the default number; and Remove.
- **Link a number** offers three ways in plain words: scan a QR code (the easiest), through Whapi, or an official number from Meta.
- Staff's own numbers are in a closed part of their own, and the number for automatic messages is one line that leads to Settings → Staff alerts.
- **Sending rules** has the default number and one line per kind of message. A chosen number that is down is marked, with the number that takes over. Unsaved changes stay in sight until they are saved or discarded.
- A Whapi number that was linked again counts as connected as soon as the page has checked it, as numbers linked with a QR code already did; before, it could take five minutes until new messages went out from it.
- How messages are sent, and who may use a number, did not change otherwise.

### Added: a call quality report (**Migration required: 459**)

- **Migration required:** apply `supabase/migrations/459_call_quality_report.sql` (needs 402) as a superuser or a BYPASSRLS role. Until it is applied, Reports → Call quality says so; nothing else changes.
- **Reports → Call quality** (owners and admins) adds up the saved call analyses per person: how many of their calls were analysed, their average score out of 10 and its spread, the change against the previous period, and how often customers were positive, negative and highly engaged. Someone averaging under 6 over at least 3 scored calls is marked _Needs coaching_. Download CSV gives the same figures.
- It reads only scores and the mood and engagement levels, never what was said, so opening it is not logged as a transcript read. `docs/call-quality-report.md`.

### Added: a call analysis's next steps become tasks (**Migration required: 463**)

- **Migration required:** apply `supabase/migrations/463_call_step_tasks.sql` (needs 332; safe to run twice). Until it is applied the button answers that the task could not be created.
- Under a call's analysis, each of **our** next steps now has **Create task** (agents and up). It files a follow-up task on the call's customer for the team member on the call (or for you, when you can't see them), with the call and the step's timing in its note. Clicking again finds the task already there. The customer's own next steps have no button, and nothing is sent to anyone.

### Added: team leaders get their team's undone tasks every evening (**Migration required: 460**)

- **Migration required:** apply `supabase/migrations/460_leader_evening_tasks.sql` after 453, as a superuser or a BYPASSRLS role. Safe to run twice. Re-applying 453 undoes only its rule for the noon alert (a person who is no longer a team leader gets none); apply 460 again then.
- At 17:00 workspace time each team leader gets one WhatsApp listing the tasks of their team still open that were due today or earlier, grouped by team member: how many each person has, how many are late, and up to five of their tasks ("due today" or "N days late"). Team members with nothing left are named on one line. A leader whose team has none gets nothing.
- It goes only while the morning brief is on, from the same number, to leaders with a WhatsApp number in Settings → Members. Admins can turn it off or change the time (12:00 to 22:00) in Settings → Staff alerts → Morning brief. On by default once the brief is on.

### Added: the people on a deal and their roles (**Migration required: 474**)

- **Migration required:** apply `supabase/migrations/474_deal_contacts.sql` (needs 088, 229 and 332) before the new build: the deal form's People section and the deal contacts API read the new table.
- **People on a deal:** the deal form has a **People** section. Add any customer to the deal with a role: Champion, Decision Maker, Influencer, Blocker, User or Other. You can change a role or take someone off.
  - Whoever sees the deal sees its people. Agents and up change them.
  - The deal's own customer stays its customer.
- **API and MCP:**
  - `GET /api/v1/deals/{id}/contacts`, and `PUT` and `DELETE /api/v1/deals/{id}/contacts/{contactId}`, use the existing `deals:read` and `deals:write` scopes.
  - The MCP server (0.18.0) adds `list_deal_contacts`, `set_deal_contact` and `remove_deal_contact`.
- **Privacy:** a person's roles on deals are in their PDPL export, and erasing them deletes the roles.
- **Sales plugin:**
  - **close-plan** and **stakeholder-map** read the deal's people and roles, and record a role with your go-ahead.
  - **deal-signals** finds the champion and flags a deal with a blocker and no champion.
  - **deal-review** counts the people for multi-threading.
  - **crm-hygiene-check** flags a single-threaded deal.
  - **deal-advance-gap** reads the people too.

### Added: a deal's forecast category and a stage's win probability (**Migration required: 473**)

- **Migration required:** apply `supabase/migrations/473_deal_forecast.sql` before the new build: the deal form, pipeline settings and the deals API read the new columns.
- **Forecast:** the deal form has a **Forecast** picker: Pipeline, Best Case, Commit or Omitted. It is the rep's call, and blank means not set.
- **Win probability:** pipeline settings take a **win %** for each stage. The board's **Weighted value** uses it, and a stage without one keeps the old estimate from its place on the board.
- **API and MCP:**
  - Every deal carries `forecast_category`, and its stage carries `win_probability`. `GET /api/v1/pipelines` lists each stage's `win_probability`.
  - `PATCH` and `POST /api/v1/deals` write the category, and `GET /api/v1/deals?forecast_category=` filters by it (`none` for deals with none set).
  - The MCP server (0.17.0) `update_deal`, `create_deal` and `list_deals` take it.
- **Sales plugin:**
  - **forecast**, **team-pipeline** and **deal-slip-scenario** bucket deals by their forecast category, falling back to the stage only where none is set, and weight by the stage's win probability.
  - **update-opportunity**, **deal-review**, **deal-advance-gap**, **account-plan**, **end-of-day** and **call-summary** write a category change with your go-ahead.
  - Stale lines that said Taamul has no next-step field are corrected in **inbox-sweep** and **weekly-wrap**.

### Added: an activity log on deals and customers (**Migration required: 472**)

- **Migration required:** apply `supabase/migrations/472_sales_activities.sql` (needs 088 and 229) before the new build: the Activity panel and the activities API read the new table.
- **Activity panel:** the deal form and the customer page have an **Activity** panel with the latest calls, meetings, WhatsApp exchanges and emails logged there, and a **Log Activity** form: type, when it happened, a title and a short summary.
  - An activity on a deal is seen by whoever sees the deal; one on a customer alone, by whoever sees the customer.
  - Agents and up log. The author or an admin deletes. Nobody edits one.
  - An activity logged on a deal is also listed on its customer's page.
- **API and MCP:**
  - `GET` and `POST /api/v1/activities`, and `GET` and `DELETE /api/v1/activities/{id}`, with the new scopes `activities:read` and `activities:write`.
  - A customer's list includes the activities on their deals. A key can remove only what was logged through the API.
  - The MCP server (0.16.0) adds `list_activities`, `log_activity` and `delete_activity`.
- **Privacy:** activities are free text about a customer. A PDPL export carries them, and an erasure deletes them, including those on the customer's deals.
- **Sales plugin:**
  - **log-activity** saves the entry to the Taamul deal or contact on your go-ahead, instead of handing back text to paste, and reads the log.
  - **crm-hygiene-check**, **deal-signals**, **deal-review** and **daily-briefing** date "last activity" from the log.
  - **account-context**, **call-prep**, **rep-context** and **end-of-day** read the log too.
  - **call-summary** offers to log the call itself.

### Added: a deal's next step and why it was lost (**Migration required: 461**)

- **Migration required:** apply `supabase/migrations/461_deal_next_step_loss_reason.sql` (needs 229) before the new build: the deal form and the public API read the new columns, and deal lists fail until they exist.
- **Next step:** the deal form has a **Next step** (short text) and a **Due** date, and the pipeline board shows the next step on each open card, its date in red once it has passed.
- **Loss reason:** **Mark as lost** now asks why (price, went with a competitor, timing, no response, not eligible, other) with an optional note. The reason shows on the lost deal, and reopening the deal clears it. Giving a reason is optional.
- **Mark as won**, **Mark as lost** and **Reopen** now also save what you had typed in the form; before, it was lost when the form closed.
- **API and MCP:**
  - `GET /api/v1/deals` and `/deals/{id}` carry `next_step`, `next_step_due`, `lost_reason` and `lost_note`.
  - `PATCH` and `POST` write them. A reason on a deal that is not lost, or a due date with no step, is refused.
  - The MCP server (0.15.0) `update_deal` and `create_deal` take them.
- **Privacy:** a PDPL erasure clears the next step and the loss note (free text that can name the customer); the export already carried them.
- **Sales plugin:** the skills read the deal's next step and loss reason instead of saying Taamul has none.
  - **deal-signals** flags an overdue next step.
  - **win-loss-review** counts loss reasons.
  - **close-plan**, **call-summary** and **update-opportunity** write the next step to the deal (on the user's go-ahead) instead of to notes.

### Changed: the number a chat sends from is easy to see and change

- Every chat now has a bar at the top that reads **Sending from**, the number's name and phone, and a blue **Change number** button. It shows in words on every screen size; before, it was a small phone icon on a phone or a laptop.
- The menu shows each number with its phone, says which ones are disconnected and marks the one in use. **Automatic** (reply on the number the customer last wrote to) is still the default.
- Somebody who has no other number to choose is told that an admin can give them one in Settings → WhatsApp → Numbers.
- A viewer sees the number without the button.

### Added: the morning brief can act by itself (**Migration required: 458**)

- **Migration required:** apply `supabase/migrations/458_morning_brief_agent.sql` after 457, as a superuser or a BYPASSRLS role. It is safe to run twice. Until it is applied the brief goes out as before, and the new Settings card shows an error.
- Settings → Staff alerts has a new card, _What the morning brief may do by itself_, with three switches. Each is off until a superadmin or admin turns it on, and each has its own daily limit.
- **Send drafts approved on WhatsApp.** The 9:00 WhatsApp ends with up to 3 numbered reply drafts. Answering `1`, `1 3` or `ALL` to the workspace's number for automatic messages sends those drafts to the customers from a company number, and a reply says which went, which did not, and which may have (when WhatsApp gave no answer: look at the chat before sending it again). Nothing goes without that answer. For people who approve drafts nothing else in the brief is numbered. A draft is not sent if the customer wrote again, somebody answered the chat already, the customer opted out, or the person can no longer open the chat. An answer that comes late, or that quotes another message than today's brief, sends nothing. Only sales chats get drafts. Two people who share one WhatsApp number cannot approve drafts.
- **Do internal work.** Reminders 2 days or more late move to today, and the brief says how many. Between 08:00 and 20:00, a chat whose customer has waited 4 working hours while the assigned person has not been in the CRM for 30 minutes goes to an online teammate who can open it, which in practice is mostly the team leader; at most once a day per chat, and both get a bell. It never writes to a customer.
- **Send holding replies.** Between 08:00 and 20:00, a customer with no answer for 60 minutes (adjustable) gets one short message saying the team will get back to them: at most once per customer and day, only in sales chats, one a minute per number. It counts toward the limit of 3 automatic messages a customer a day. The chat still shows as waiting for a reply.

### Added: Settings → Database shows whether the database is up to date (**Migration required: 462**)

- **Migration required:** apply `supabase/migrations/462_schema_markers.sql` (no dependencies; re-runnable). Until it is applied, Settings → Database and `/api/schemaz` report it as missing.
- Settings → System → **Database** (admins) shows whether the database has every migration this version of the app needs, and lists each missing file. Migrations are applied by hand, so this is the first place that says when one was skipped. Each file is checked by an object only it creates; about a quarter of the files have none, and the screen says how many it cannot confirm.
- New `GET /api/schemaz`: `200 {"ok":true}` when nothing is missing, else `503 {"ok":false}`, with no detail. The Uptime workflow now asks it too (three tries), so a missing migration fails the run and GitHub e-mails you (once `UPTIME_URL` is set). See `docs/monitoring.md`, **Is the database up to date?**

### Changed: Compass's new status words (**Migration required: 456**)

- **Migration required:** apply `supabase/migrations/456_compass_status_words.sql` after 455, in order, once (re-applying 422, 423, 424 or 451 would undo it). It also catches up words already stored: an open case whose status is Approved UF moves to Approved, and a submission whose status is Approved F, Rejected, Cancelled or Agency Withdrawal ends and its case closes (a subscribed webhook endpoint gets `submission_group.ended` for each, as after a PATCH).
- Settings → Cases no longer lists Approved UF as a status to map to a stage: like Approved, it always means Approved.
- Compass now says **Approved UF** when the bank has approved a case that is not funded yet, and **Approved F** when it is approved and funded. Taamul reads Approved UF as Approved (the case stays open with the _Not funded_ tag) and Approved F as Funded (the case closes, as it does for Funded).
- **Rejected** closes a case as Declined; **Cancelled** and **Agency Withdrawal** close it as Withdrawn.
- The reminders for approved cases that are not funded (both still off until an admin turns them on) go only while Compass's status is Approved UF. A case whose status is plain Approved (Compass sends it for cases submitted before August 2026) gets none: that word does not say whether it was funded.
- A status never reopens a closed case.

### Changed: WhatsApp groups for submissions are made at a safe pace (**Migration required: 457**)

- **Migration required:** apply `supabase/migrations/457_wa_group_create_pace.sql` before the new build starts, as a superuser or a BYPASSRLS role (it refuses any other). Without it no new WhatsApp group is made: a group waits until it can take a turn. It restates 134's webhook trigger function: re-applying 134 undoes that, so re-apply 457 after it.
- On 2026-12-18 WhatsApp logged out both group numbers after one of them made 13 groups in 6 minutes. Taamul now makes at most one WhatsApp group every 10 minutes on a number, 4 an hour and 20 a day. A submission whose group has to wait stays pending: its page shows the usual _being created_ notice with the time the number can make its next group, and the background job makes it in turn. A person's _Try again_ waits for the same turn, also on a group whose five tries were used up.
- A wait is not a failure: Compass gets no `submission_group.failed` webhook for it, the number is not treated as down, and no group moves to another number because of it.
- Groups made by hand on the Groups screen are not counted yet.

### Added: a deal's change history (**Migration required: 455**)

- **Migration required:** apply `supabase/migrations/455_deal_history.sql` (needs 080 and 416's deals). Until it is applied, `GET /api/v1/deals/{id}/history` answers `500`; nothing else changes.
- Taamul now keeps a history of every change of a deal's stage, status, expected close date and value: from what, to what, when and by whom (no one for the API, an automation or the system). It is written by the database for every change and cannot be edited. It is readable by whoever can see the deal.
- Deals that already exist have history from their first change after the migration.
- `GET /api/v1/deals/{id}/history` (scope `deals:read`) and the MCP server's (0.14.0) `get_deal_history` read it.
- In the `taamul-sales` plugin:
  - **forecast** and **weekly-wrap** say where each deal moved from and to.
  - **deal-signals** spots slipped close dates.
  - **win-loss-review** traces the stages a lost deal passed through.
  - **pipeline-review** uses `stage_entered_at` for age in stage.
  - **weekly-wrap** counts closes by the real close date.

### Changed: Korean band names on the case desk match the case Files screen

- In Korean, Jev's bands now read **가능성 높음 / 가능성 있음** everywhere: the sorting queue, Settings → Case desk and the team-lead overview, as the case Files screen already did. They used to read 강함 / 가능, and the overview showed the English word "Strong". No migration is needed.

### Added: coordinator reminders until a case is submitted (**Migration required: 454**)

- **The coordinator is asked every day why a case is not submitted yet.** While Compass's status for the submission is To Submit, the daily follow-up (9:00 Dubai by default) asks the case's coordinator why it is not submitted, what is missing and when they will submit it, on _Case questions_ and by WhatsApp, until Compass sends another status or the case closes.
- **In bank fulfilment, every third day**, the coordinator is asked whether they discussed the case with the bank and what the bank's feedback is.
- The coordinator always has one open reminder per case: a new day's question replaces an unanswered older one, and the reminder goes away once the case moves on. Answers stay on the case. The 9:00 digest lists both groups, and flags a case with no coordinator named.
- On whenever the daily follow-up is on. Owners and admins change the statuses, the interval or switch the reminders off with `PUT /api/withdrawals/reminders` (see `docs/case-withdrawals.md`).
- **Migration required:** `454_case_coordinator_reminders.sql` (apply after 453, before the new build is started). It is safe to run twice, and re-running 429 does not undo it.

### Added: a morning brief for every person (**Migration required: 453**)

- **Every morning each person gets a list of their work, most urgent first**: the chats assigned to them, the chats of customers they own, chats where a colleague mentioned them in a note, their overdue tasks, and today's meetings, calendar events and reminders. It looks at the last 24 hours.
- Each item is **Urgent**, **High priority** or **Regular** by fixed rules: a customer waiting 4 hours or more, or a mention unanswered for 4 hours or more, is urgent; a shorter wait, a new mention, unread messages or a voice note to listen to is high priority. AI writes only a one-line summary and a next step for up to 15 chats; it never reads chat notes or personal chats.
- **On My worklist** the full brief is at the top. _Go through it one by one_ shows one item at a time: draft a reply with AI (it goes into the chat's message box and is never sent for you), open the chat, mark it done or later.
- **On WhatsApp** a short version goes to the person's own number saved in Settings → Members, from the workspace's number for automatic messages.
- **Voice notes are read**: with the workspace's own speech service set up (`CALL_TRANSCRIBE_URL`, on your own network), what a customer said in a voice note goes into the brief's summary and into _Draft a reply_. The audio never leaves your servers; without the service a voice note is only counted.
- **The team leader is told at noon**: if a customer has still had no reply for 4 hours or more at 12:00, the team leader of the agent gets one WhatsApp listing those chats, with links, and the team's reminders that are 3 days or more overdue.
- **Check-ins for quiet chats**: a chat of yours with no message for 3 to 14 days shows as Regular, and the walk-through has a short AI check-in ready for you to send.
- **A bell 15 minutes before each meeting** listed in the day's brief, once even when the calendar's own reminder is also at 15 minutes.
- **Drafts ready in the walk-through**: for a customer who is waiting or has unread messages, the AI reply is already drafted when the item shows. It is still never sent for you.
- **Unanswered note mentions**: _Open the note_ in the walk-through opens the chat at the note that mentioned you. If you were mentioned 4 hours or more before noon and have not answered, the colleague who wrote the note gets a bell at noon.
- **Overdue reminders in the walk-through**: mark one done, move it to a new date, or open the customer, without leaving My worklist. Once a day; admins can turn it off or change the time.
- **Settings → Staff alerts → Morning brief**: off until an admin turns it on; 9:00 by default, in the workspace's time zone.
- **Migration required:** `453_morning_brief.sql` (apply after 452, as a superuser or BYPASSRLS role, before the new build is started). It is safe to run twice. It adds two tables and their functions, and `morning_brief` to the AI usage modes and the staff-alert log.

### Added: agents for meeting follow-ups and failed flows (**Migration required: 452**)

- **Settings → AI → Agent tools has two new switches, _Meeting follow-ups_ and _Failed flows_.** Both are on, like the other agents: an agent only proposes, and nothing happens until a person approves on **Agent work**.
- **Meeting follow-ups**: when the note taker's notes of a meeting are ready, the person who sent the note taker is asked, on Agent work, about each action item in them (the first ten), for a meeting that ended in the last week. Approving one makes that item a task of their own, on the meeting's customer when they may link it, due at the end of the day the notes name, if they name an exact date. An item that was turned down is not asked about again. When the person who sent the note taker has left, nobody is asked.
- **Failed flows**: when an active flow has runs that failed in the last week, the flow's author, while they are a Superadmin or an admin, is asked whether to make a task to look into it, else the Superadmin or an admin with the lowest id. The task says how many runs failed since when and at which step the last one stopped, and is due the next morning at 9. The flow itself is never paused or changed. After a person decides (or the task is made), only failures since then count.
- A proposal keeps only which meeting item or flow it is about, never the words of the notes or the flow's name: Agent work reads them when it shows the proposal. The words shown are the action item's text, for someone who can read that meeting's notes, and the flow's name. Its link opens the meeting notes or the flow editor.
- **Migration required:** `452_meeting_flow_agents.sql` (apply after 451, in order, once, as a superuser or BYPASSRLS role, before the new build is started: until then the two new Settings switches fail with AGENT_SETTING_INVALID). It adds the two switches and the two functions the agents read. It is safe to run twice. Applying 431, 433 or 436 again takes the two switches out (both agents stop): apply 452 again after them.

### Added: reminders for approved cases that are not funded (**Migration required: 451**)

- **Settings → Staff alerts has a new card, _Approved cases that are not funded_, with two switches. Both are off until an admin turns them on.**
- **Remind the person responsible**: every 2 days they get one reminder about all their cases that the bank approved and that are not funded yet. It rings the bell in the CRM, and goes to their WhatsApp too when their number is saved in Settings → Members. When somebody has left, their team leader gets it.
- **Write to the customer**: once a week the customer gets a WhatsApp message asking them to make the first deposit, at most 8 times. It goes into the case's WhatsApp group when the customer is in it, otherwise into their chat with the company; never from somebody's own number, never about a loan, and never to a customer who does not want messages. The card lists every such case with where its message would go, or why there is none.
- You choose how often, the time, the days and the words of both messages.
- **Stop reminders** on the case page ends both for that case, for example when the customer has paid in and Compass has not said so yet.
- **Migration required:** `451_unfunded_reminders.sql` (apply after 450, as a superuser or BYPASSRLS role, before the new build is started). It is safe to run twice. It adds three tables and their functions, a bell type, and counts these messages in the limit of three automatic messages a day per customer. Re-applying 308, 346, 362, 391 or 427 undoes parts of it: apply 451 again after them.

### Added: admins delete any channel (**Migration required: 172 if it was never applied, and 450**)

- **Delete a channel**: open it in Team chat, press the gear at the top right, then _Delete channel_, and type its name. The channel goes for everyone, with every message and file in it, and it cannot be undone. _Archive channel_ still only closes it.
- Superadmins and admins can delete **every announcement and private channel**. A private channel they are not in does not show in their Team chat: it is deleted from **Settings → Team chat → Read or delete a private channel**. Team leaders and coordinators can delete only a channel they created themselves, agents none. Direct messages and deal rooms cannot be deleted.
- The audit log keeps who deleted which channel, and how many messages, members and files it had, never their content.
- **Migration required:** `172_chat_delete_channel.sql` if this database never had it (_Delete channel_ stays hidden until then), then `450_chat_admin_deletes_any_channel.sql`, both as a superuser or BYPASSRLS role. Both are safe to run twice; after running 172 again, run 450 again.

### Changed: people see only the colleagues they work with (**Migration required: 449**)

- **Agents no longer see each other, and team leaders no longer see other teams**, in any list, name or picker of the CRM. An agent sees their own team leader, the admins, HR and the coordinators. A team leader sees those and their own team. Superadmins, admins, HR, coordinators and the people who review all calls see everybody, as before.
- The database enforces it: the browser is not sent anybody else, whatever the screen or the request. Adding, inviting or assigning somebody you do not see is refused too.
- Where a chat, call, task or case belongs to a colleague you do not see, it says **"Colleague"** instead of a name. Saving it does not change who it belongs to.
- **In a shared room names stay**: the members of a private channel or a deal room see each other there, so do the people in a meeting while they are in it, and a message names its writer.
- An admin can change who sees whom, by role, in **Settings → Team chat → Who sees and messages whom** (until now _Direct messages_).

### Added: "Only admins can message", and announcement channels (with 449)

- The New channel window has a switch **Only admins can message**, for announcement and for private channels. It is on for a new announcement channel and off for a new private one. You, the channel's other admins and the workspace's admins write; everyone else reads and reacts. It can be changed later under _Posting permissions_. Channels that exist already keep their rule.
- **Team channels are called announcement channels now**, and the sidebar lists private channels under a heading of their own.
- **Migration required:** `449_people_visibility.sql` (apply after 448, as a superuser or BYPASSRLS role, before the new build is started). It refuses before it changes anything when a policy it changes is missing, and it is safe to run twice. Each workspace that never saved who may message whom gets the recommended rules once; _Allow everyone_ in the same card undoes that. It also takes colleagues' names out of the notes of closed missed-call tasks. Re-applying 017, 024, 044, 060, 083, 087, 088, 089, 103, 157, 236, 241, 251, 261 or 312 undoes parts of it: apply 449 again after them.

### Fixed: the call analysis trial scrolled off the screen

- With results on **Reports → Call analysis trial**, scrolling down moved the whole page away, top bar and menu included, and left an empty screen. The page now scrolls inside its frame. The fix is in the frame every screen shares, so a long list can't do this on another screen either.

### Added: a trial of Together AI for call analysis (**Migration required: 448**)

- **Reports → Call analysis trial**, for the superadmin and admins only, sends a few recorded calls of two people to Together AI and shows how good the result is and what it costs. OpenAI's speech model Whisper large-v3 writes the call down by speaker, DeepSeek V4.1 Flash reads the text; both run at Together, on one key and one bill.
- It is **kept apart from everything else**: call transcripts, call analysis, AI usage and the automatic reviews of new agents' calls are not touched, and those recordings still never leave your own network.
- The page shows the cost so far, per call and per minute of talk, in dollars and dirhams; what every recorded call of a month would cost; how long a call takes; the two people side by side; the languages heard; and the calls that failed. Open a call to listen, read the text, see the analysis and say whether the text is right.
- **Nothing is sent before an admin saves a Together key and presses Start**, and the expected cost is shown first. The recordings go to Together's servers in North America; every transfer is noted under Settings → Privacy. A deleted recording takes its text along, and a customer's export and erasure include it.
- **Migration required:** `448_call_analysis_trial.sql` (apply after 418). It adds two tables and their functions, and lets the transfer register name Together. It is safe to run twice, and the previous build works with it. See `docs/call-trial.md`.

### Added: a proof checklist for the AI's replies (**Migration required: 439**)

- **Settings → AI Agents → Auto-reply has a new switch, _Check each reply against the proof checklist_.** Before the bot sends a reply it wrote, it checks it against fixed rules: the reply is in the customer's language, it is no longer than the word limit you set (120 by default), it asks no more questions than you allow (1 by default), and every price, fee or rate in it is written in your knowledge base, your AI instructions or the customer's own messages.
- A reply that breaks a rule is **rewritten once** with the reasons. If the rewrite breaks a rule too, the chat goes to a person like a held draft: the customer gets the hand-off message, the draft waits with Send, Edit and Discard, and the note says which rule it broke.
- No AI is used for the check, so it costs nothing. It is **off** until an admin switches it on.
- **Migration required:** `439_ai_reply_proof.sql` (apply after 438). It is safe to run twice. It adds `ai_configs.reply_proof`, `reply_proof_max_words` and `reply_proof_max_questions`.

### Added: how long cases have waited, and documents expiring soon, on the home page (**Migration required: 440**)

- The Cases card on the home page has a bar of open cases by time since their last activity: 0–2, 3–7, 8–14, 15–30 and over 30 days. Each part opens the cases list filtered to cases with no activity for at least that long. Snoozed cases are not counted.
- A new **Documents expiring soon** card lists the trade licences, Emirates IDs, passports and other customer documents on your open cases that have expired or expire in the next 30 days. Expired ones come first, and each row opens its case. Agents see their own cases, team leaders their team's and owners and admins all of them. Restricted departments don't get the card.
- Apply `supabase/migrations/440_case_documents_expiring.sql`. It adds one read-only function and is re-runnable. Until it is applied, the new card stays hidden.

### Added: a team leader takes over when somebody leaves (**Migration required: 446**)

- **Deactivating somebody hands their chats and customers to their team leader by itself**: every company chat assigned to them, open or closed, with its customer, and the customers they own. The screen says what went to whom, and the leader gets one notification. Open tasks and deals stay with the person, and the hand-over window opens for those with the team leader chosen already. Somebody without a team leader keeps their chats until an admin hands them over, as before.
- **The cases of somebody who has left stay with their team leader**, who reads them, acts on them and can reassign them: in the Cases list, the bank workspace and the submission group. The bank pack, the change checks and the withdrawal questions ask them too. Deactivating an agent used to take their cases away from the team leader.
- **The banner for cases in _Returned to RO_ shows such a case to that team leader**, with the agent's name beside it. The card in Settings → Staff alerts counts it for them.
- **Migration required:** `446_leaver_to_team_leader.sql` (apply after 445, as the role that owns the functions, before the new build is started). It is safe to run twice, and it refuses before it changes anything when a function it patches is not as it expects. It adds the table `member_last_teams` and the function `member_handover_leader`. The last team is remembered from then on, also when a team is deleted: of people who left before, the CRM does not know the team leader, and their cases and chats stay as they are, unless somebody fills in the table.

### Fixed: the Call report counts only calls with outside numbers (**Migration required: 447**)

- **A call from extension to extension never counts in the Call report**, neither as a call nor as talk time. The main table already left such calls out; three things still let them in:
  - **Three-way calls.** When somebody brought a colleague into a customer's call, the time the colleagues spoke was stored as the call's talk time. Now only the time somebody outside was on the line counts, and the call is answered only when somebody outside picked up.
  - **First and last calls** counted calls between colleagues. They are left out, also in the CSV, which loses its _Internal calls_ column.
  - **A dialled extension or other short number** (6 digits or fewer) that the phone system reports as an outgoing call is now a call between colleagues.
- An incoming three-way call no longer shows a colleague's extension as the customer's number, and a call with several customers no longer shows the second one's number beside the first one's name. An incoming call forwarded to a customer outside is no longer filed under that customer.
- The rule is applied when a call ends. Calls stored before keep their old figures; on this installation they are recalculated together with the release, by a one-off script outside the repository.
- **Migration required:** `447_call_work_times_outside_only.sql`. It only restates the function `pbx_call_work_times`; the previous build works with it. Safe to run twice; re-running 397 undoes it.

### Checked: OpenWA 0.39.2

- **The CRM works the same on OpenWA 0.39.2 as on 0.32.1.** Every call it makes was compared on both, errors included. From 0.33.0 on OpenWA reads WhatsApp's new login page, so a new number shows its QR code at the first try.
- Self-hosters: before an update past 0.36, keep a copy of OpenWA's data volume (an older version cannot read it afterwards) and give the container more room in `/tmp`. See _Updates_ in `docs/openwa.md`.
- No migration.

### Added: the Submissions report (**Migration required: 445**)

**Reports → Submissions** (owners and admins) shows where every submitted case stands and how long bank approval takes:

- **Open cases by the submission tracker's own status** (To Submit, In-house review, Bank review, …), with how many days they have sat in it, the longest, and the amount when the tracker sends one. A case the tracker has sent no status for shows its CRM stage.
- **Submission to approval**: the average and median days from the moment a case left _To Submit_ to bank approval, and **opening to approval** from the day the case was opened in the CRM. The first only counts from the day 445 is applied (the CRM did not keep the tracker's status history before); the second covers every approval.
- **By coordinator**: open cases, cases in To Submit, stuck cases (choose 3, 5, 7, 14 or 30 days in one status), the oldest, approvals and days to approval in the period.
- **Stuck cases**, longest first, with a link to each.
- It has room for the coordinators' answers to reminders too; that part stays hidden until such reminders exist in the CRM.
- By bank, and approvals by week, to see whether the time to approval is going down.
- **Migration required:** `445_submission_dashboard.sql`, as a superuser or BYPASSRLS role. It adds a log of every tracker status change (seeded with each group's current status) and the report function. Safe to run twice.

### Added: a banner for cases in _Returned to RO_ (**Migration required: 444**)

- **Each person sees their own cases in _Returned to RO_ in a banner at the top of the CRM**: _You have 3 cases in Returned to RO, waiting for you to act._ _Show cases_ lists them with a link to each. It cannot be closed, and goes within 5 minutes after the cases move on.
- **Settings → Staff alerts has a new card, _Cases in Returned to RO_**, which switches the banner on and off, shows who has such cases now, and lets you edit the words. It is off until an admin switches it on. No WhatsApp message is sent.
- **Migration required:** `444_returned_cases_banner.sql` (apply after 443, as a superuser or BYPASSRLS role, before the new build is started). It is safe to run twice. It adds the table `staff_alert_returned` and the functions `returned_cases_banner`, `staff_alert_returned_get` and `staff_alert_returned_save`.

### Fixed: scanning a WhatsApp number no longer hangs without a code

- **When WhatsApp shows no code, the CRM tries again by itself**, for a new OpenWA number and for _Scan again_. WhatsApp sends about one new browser in four to a new login page that the gateway cannot read, and a session that got that page never shows a code, however often it is started. The CRM now gives a start 15 seconds and then opens a new session, about five within 80 seconds. The window says meanwhile that it can take a while. A start that the gateway itself reports as failed is tried again too, at most three times.
- **_Scan again_ keeps the number, its chats and who may use it**: only the session behind it is new. A session that still holds a phone's login is never replaced.
- If no session shows a code, the window says so and asks to try again in a few minutes. OpenWA 0.33.0 and later can read the new page (`docs/openwa.md`).
- No migration.

### Fixed: picking a time in the calendar, _Try again_, and numbers that are not on WhatsApp

- **Calendar: clicking or dragging over a free time in the Day and Week views works.** It used to stop the page with an error. The picked time is now marked on the grid, and the new event opens with it. The start and end times in that window can be read in full: their boxes were too narrow and hid the hour or the AM/PM.
- **_Try again_ works on the error pages.** The button did nothing since an update of the framework renamed what it calls.
- **A message to a number that is not on WhatsApp says so**: _The number you are writing to does not seem to be on WhatsApp. Check it, or call the person._ An OpenWA number used to answer with "message it once from the phone, then retry".
- No migration.

### Changed: work goes on while a WhatsApp number is disconnected (**Migration required: 441**)

When a Whapi or OpenWA number is logged out, everything new goes out from another connected company number instead of failing. A chat that has begun never moves by itself: the CRM asks.

- **New chats** start from another connected number the person may use, their own first. _Send message_ on a contact now starts from the person's own number whichever kind it is; people on an OpenWA number used to start those chats from the default number.
- **Automations, flows and the public API** writing to somebody new, and a campaign that is starting or that you resume, use another connected company number. A campaign that is already running waits for its own number; _Resume_ continues it from another one.
- **Automatic messages to your staff** (staff alerts and the case follow-up) go out from another number too.
- **Automations and flows that write in a chat stay on that chat's own number**, Whapi or OpenWA, whichever of the two they are set to. Those set to the Meta number still go out on Meta.
- **A submission group that is being created** is created on another Whapi number.
- **In an ongoing chat the CRM asks before it changes the number.** When a message is refused because the chat's number is disconnected, a window offers the connected numbers you may use: _Switch and send_, or _Not now_. The warning above the message box has _Use another number_. The customer would see a different number, so nothing is switched without that click.
- **Automatic messages in an ongoing chat wait for the chat's own number** instead of failing: the rating request after a case (tried again every hour, for up to 3 days) and the HR automated messages (for up to 24 hours; the history says _Waiting: the chat's WhatsApp number is not connected_).
- **WhatsApp groups.** Only a number that is in the group can write there, so nothing can stand in: the group pages now say that its number is disconnected and to write to the customer in their own chat meanwhile. A Compass update for a submission group whose number is disconnected goes to the customer directly on the Meta number; if that is not possible either, Compass gets `group_number_disconnected` (503) and tries again with the same key.
- Nothing stands in for the Meta number, and a personal number never stands in.
- A number that is scanned again counts as connected at once, not after the next five-minute check.
- **Migration required:** `441_submission_group_stand_in.sql` (apply after 438, as a superuser or BYPASSRLS role, before the new build is started). It is safe to run twice. It restates 267's `submission_groups_guard` and adds `sg_move_create` (service role only): if you ever re-apply 267, apply 441 again after it.

### Added: one WhatsApp number only for automatic messages (**Migration required: 443**)

- **Settings → Staff alerts has a new card, _Number for automatic messages_.** Scan one WhatsApp number there, and every automatic message to your staff goes out from it alone: the staff alerts and their tests, the _To submit_ summaries, and the case follow-up's questions and digest.
- **That number does nothing else.** It is not offered for chats, campaigns, automations or groups, and it is not in Settings → WhatsApp. What people write back to it stays on that phone.
- **While it is disconnected** these messages are not sent, admins get a notification, and the card has _Scan again_. Switch on _If this number is disconnected, send from another company number_ to let the others send meanwhile (off by default).
- Use a phone whose WhatsApp is not connected to the CRM yet. Until it is linked, nothing changes.
- **Migration required:** `443_automation_number.sql` (apply after 442, as a superuser or BYPASSRLS role, before the new build is started). It is safe to run twice. It adds `whatsapp_config.automation_only` and `automation_fallback` with a policy that hides that number from every login, and restates 190's `refuse_personal_number_config` and 314's `can_use_channel`: if you ever re-apply 190, 285 or 314, apply 443 again after it.

### Changed: the To submit summaries link to each chat, show in its history, and can be reworded (**Migration required: 442**)

- **Each case in the WhatsApp summary names its chat and has a link to it**: the case's WhatsApp group if the person can open it, else the customer's chat, else the case. A long list comes in several messages.
- **The reminder shows in the chat's history**: _WhatsApp reminder sent to Kabita: the case has been in To submit for 5 days_, in the customer's chat, on the submission group and on the case's Conversation tab. Only staff see it. Nothing is sent to the customer or the group.
- **You can edit both messages**: _Edit the message_ on the card _Cases waiting in To submit_, with a preview. (Each alert rule already has its own message in its editor.)
- **Migration required:** `442_to_submit_chats.sql` (apply after 441, as a superuser or BYPASSRLS role, before the new build is started). It is safe to run twice. It adds two columns to `staff_alert_to_submit`, one to `staff_alert_sends`, the history line `to_submit_reminder`, and the functions `staff_alert_to_submit_text_save`, `staff_alert_to_submit_sent` and `to_submit_reminders` (the last two service role only). It restates 438's `staff_alert_to_submit_claim` and 221's `privacy_strip`: if you ever re-apply 438, apply 442 again after it.

### Added: each chat shows its open case or deal, and what it needs next

- In the inbox, a chat whose customer has an open bank case shows a chip with the case number, the bank and its next action. In order of urgency the actions are: **Bank query**, **N documents missing**, **Customer waiting** and **Overdue**. A case with nothing pressing shows its status, the same one as on the case page (_To Submit_, _Bank Review_…). With no open case, the chip shows the customer's open deal and its stage. **+N** means more open cases or deals.
- The chat header lists every open case and deal as a link. A case opens its page, on the Documents tab when documents are what it needs. A deal opens Pipelines.
- Each person sees only the cases and deals they may already open. No migration is needed.

### Fixed: _Ask to unlock_ did nothing

- **When a Team activity rule stops a message, _Ask to unlock_ works again.** Since 25 November the card showed several times over the message box, and the button on those copies did nothing, so no request reached anyone. There is one card again; the request goes to the team leader and the admins, and once it is approved the message can be sent. The card closes when it has gone out.
- No migration.

### Added: reminders for cases that stay in To submit (**Migration required: 438**)

- **Settings → Staff alerts has a new card, _Cases waiting in To submit_.** Three steps, each for as long as the cases stay in that status:
  - after **24 hours**, every coordinator of the case's bank gets a WhatsApp summary once a day, and sees a banner at the top of the CRM;
  - after **3 days**, the people you choose get a WhatsApp summary once a day on their own number;
  - after **10 days**, Superadmins and admins see a banner at the top of the CRM.
- It is always **one summary**, never a message per case: the cases by bank, with how long each has waited. It goes out at 10:00, Monday to Saturday, from whichever company WhatsApp number (Whapi or OpenWA) is connected; when one refuses it the next is tried. The limits, the time, the days and each message or banner can be changed.
- **Send now** sends today's summaries at once to everyone who has not had theirs. Nobody gets the same one twice on one day.
- The banner cannot be closed; it goes when the cases move on. _Show cases_ lists them by bank with a link to each case. A coordinator sees only their banks' cases.
- The card shows how many cases are over each limit now, who would be told, and who has no WhatsApp number saved (add it in Settings → Members). _Recent messages_ lists every summary with its number of cases per bank; it keeps no customer names.
- Everything is **off** until an admin switches the card on.
- **Migration required:** `438_to_submit_alerts.sql` (apply after 437, as a superuser or BYPASSRLS role, before the new build is started). It is safe to run twice. It adds the table `staff_alert_to_submit` (no client or service-role grants), the column `staff_alert_sends.automation`, and the functions `staff_alert_to_submit_get`, `staff_alert_to_submit_save`, `to_submit_banner` and (service role only) `staff_alert_to_submit_claim`.

### Added: a "Funded or unfunded" section on Work groups and Submission groups

- **Submission groups has a new tab, _Funded or unfunded_**, between Active and Ended. It holds the cases the bank approved that still wait for Funded or Unfunded. A group moves there by itself when its case is approved, and leaves Active. When Compass says Funded or Unfunded it moves to Ended, as before.
- The tab shows how many groups are in it; the number follows the search and the bank filter, so a customer who moved there is still found. A green dot on Active or on _Funded or unfunded_, while you are on another tab, says there are new messages in it.
- **Work groups is in two sections: _Work groups_ and _Funded or unfunded_.** A group moves to the second by itself while a customer in it has an approved case waiting for Funded or Unfunded, and comes back when the case is done. A work group has no case of its own, so this goes by the customer's phone number in the group, and only by cases you can see. The number of groups at the top is that of the open section, and the same green dot shows on _Funded or unfunded_ when a group in it has new messages.
- Opening an approved case or a group from a notification or a link shows the list at its own tab.
- _My groups_ on Submission groups is now beside the count, above the search.
- No migration.

### Fixed: team chat search showed nothing on a phone

- **Searching team chat on a phone now shows the results.** They opened behind the list of chats, so nothing seemed to happen. They now fill the screen, with an arrow back to the list and its search box, and the keyboard's Enter key says Search.
- Nothing changes on a computer.
- No migration.

### Added: the deal room summary agent (**Migration required: 436, 437**)

- **Deal room summaries** (phase 3b of Agent work): every 5 minutes, for each open deal room with at least 20 new group messages since its last summary (or since it opened), the agent proposes one "Summarise the deal room into Team notes" to a manager of the room (an admin of the room's chat, else the staff owner of its customer, if they can open the room). The proposal holds the room and the count, never message text; the **Agent work** row links to the room. Nothing happens until that person approves: then, as them, the new group messages are masked (if masking fails, nothing goes to the AI), one AI summary is made, and it is posted **only** into the room's Team notes, which bank guests never read. Nothing is ever sent to the WhatsApp group, a guest or a customer.
- A room is not proposed again while its proposal is open, and not for 24 hours after one was rejected, failed or expired; after an approved summary, only messages after it count. One summary reads the newest 200 messages, and says so when there were more.
- **On by default**: Superadmins and admins switch it off per workspace with **Deal room summaries** in **Settings → AI → Agent tools → Case agents**. Its failures are its own: the case agents still run.
- Erasing a customer (Privacy) now also empties the AI summary notes in their deal rooms' Team notes, with any copy someone forwarded, and their export lists them. Deleting a customer empties those of the rooms opened for them.
- _Settings → AI → Usage_ has a tile for deal room summaries, and one for case questions, whose tokens were only in the total.
- **Migration required:** `436_deal_room_summary_agent.sql` (apply after 435, as a superuser or BYPASSRLS role, before the new build is started). It is safe to run twice. It adds `deal_room_summary` to the agents' switches and to the AI usage modes; `agent_deal_room_summary_since` / `agent_deal_room_summary_rooms` (service role only; ids, counts and times, never message text); the index `agent_proposals_one_open_record` (one open proposal of an action on a record with no case; the file refuses to apply, changing nothing, while two such open proposals exist: reject or expire the extra one first); and the privacy hooks for the summary notes. It restates 433's `agent_keys()`: if you ever re-apply 431 or 433, apply 436 again after it.

### Fixed: an agent's action cut off by a restart blocked its case for good (**Migration required: 437**)

- When the app restarted in the middle of an approved action, the proposal on **Agent work** said _Running_ for ever, and the agent never proposed that action on the case again. After an hour it now says it failed because it was cut off part way. It does not run again by itself: look at the case first. The agent can then propose it again.
- **Migration required:** `437_agent_run_lost.sql` (apply after 436, before the new build is started). It is safe to run twice. If you ever re-apply 428, apply 437 again after it.

### Changed: Sign out is on your profile card, and your name opens your profile

- **Sign out is an icon on your profile card** at the bottom left, beside the gear, and no longer in the top right corner. It asks once before it signs you out, because anything you have typed but not sent is lost.
- **Click your name to open your profile**, in the top right corner or on the card. There is no menu in between any more. (A bank guest's name opens Workspaces.)
- On a phone, the dark/light switch that was in that menu is at the top of the side menu, which is a little wider.
- No migration.

### Changed: who can message whom in team chat (**Migration required: 435**)

- **HR can message everyone, and everyone can message HR.** HR is anyone in the HR department, whatever their role. The rules that keep agents apart used to keep HR away from them too. _Settings → Team chat → Direct messages_ now has an HR group.
- **Team leaders message their own team and the people above them, not other team leaders.** Two leaders still reach each other when they share a team.
- **Agents still message only the people above them** (their own team leader, HR and admins) and coordinators, not other agents. Viewers are treated the same way.
- _Use recommended_ now sets exactly these rules. A workspace that already keeps its agents apart gets the ones it was missing, once; a workspace without rules stays open. A direct message a rule hides is not deleted: change the rule and it is back.
- No change to channels: these rules are about direct messages.
- **Migration required:** `435_chat_dm_hr_and_leaders.sql` (apply after 434, as a superuser or BYPASSRLS role, before the new build is started). It is safe to run twice. If you ever re-apply 143, apply 435 again after it.

### Fixed: team chat showed people you cannot message

- **The search in team chat lists only the people you may message.** It listed every colleague by name, each with _Message_, whatever the rules above said. _Message_ now also works: it opens the chat with that person, where before nothing happened.
- **Typing @ in a direct message offers only the people in it**, not the whole company.
- **New message no longer lists everyone when it can't check the rules.** It says so and offers _Try again_.

### Fixed: a Compass message that was sent could be marked failed

- When a first try had stalled for two minutes and a second one sent the message, the first could still mark it **failed** if both finished in the same millisecond, and the next retry from Compass would have sent the customer the same message again. Very rare; it no longer can.
- No migration.

### Changed: Settings opens from a gear icon

- **Settings is one click from every screen:** a gear in the top right corner, beside your name, and the same gear on your profile card at the bottom left. It is no longer the last row of the side menu, below everything else, or an entry inside the two profile menus. Those keep Profile and Sign out (for a bank guest: Workspaces and Sign out).
- Ctrl+K still finds Settings and each of its sections.
- No migration.

### Fixed: Case questions was offered to departments that cannot open it

- **People in a restricted department (HR, unless you changed it) no longer see _Case questions_ in the menu.** The screen could only show them an error, because its questions are refused to them. Its address now takes them to their own inbox.
- No migration.

### Added: the bank pack agent (**Migration required: 433**)

- **A new case agent, Bank pack, proposes building a case's bank file** on Agent work, every 5 minutes: when an open case in **Review** passes its Ready check (every required document passed and still valid for the bank, and, with the case file reviewer on, a person's sign-off) and has no case file yet, it proposes "Build the case file" to the case's coordinator while they still hold that bank, else to the case's team leader. Approving builds the case file (the required documents that passed their checks, as one PDF or an index, as the bank's file list says) as you, exactly as _Assemble case file_ on the case page does, with the same rules on who may build and when. The file is stored on the case and **never sent anywhere**: you or Compass still submit it. It leaves alone a closed case and one with a withdrawal under way, proposes once per case until the case changes (a new stage entry or a newly passed file), and a ready case with no coordinator or team leader who could build it gets no proposal. No AI is used.
- **Settings → AI → Agent tools → Case agents** has a **Bank pack** switch (on by default). A new agent tool, `case_file_build` (build the case file), is listed with its level.
- **Agent work says in words why an approved action could not be done**, for every agent tool, instead of a code such as `FORM_NOT_FLATTENED`.
- **Migration required:** `433_bank_pack_agent.sql` (apply after 431, as a superuser or BYPASSRLS role, before the new build is started). It is safe to run twice. It adds `bank_pack` to the agents' switches and `agent_bank_pack_cases` (service role only). It restates 431's `agent_keys()`: if you ever re-apply 431, apply 433 again after it.

### Fixed: case agents, and approving a case task, failed on their withdrawal check (**Migration required: 434**)

- **The case agents (Missing documents, SLA at risk, Bank pack) and the tasks you approve on Agent work now run.** Before they act they check whether the case has a customer withdrawal under way, and the database refused that check: an agent with something to propose logged an error and proposed nothing, and an approved task could only answer "Something went wrong". A case with a withdrawal under way is left alone, as before.
- **Migration required:** `434_case_live_withdrawals.sql` (apply after 433, as a superuser or BYPASSRLS role, before the new build is started). It is safe to run twice. It adds `case_live_withdrawals` (service role only): which cases have a live withdrawal request, never why.

### Fixed: times shown four hours early on about 30 screens

- **These screens now show UAE time.** They wrote times in the server's clock zone (UTC), so each was four hours early: the due time of a task proposed on Agent work, HR tasks, reminder pop-ups, the clock and chat in a meeting, team chat (when a message was edited, forwarded, played or saved, and until when someone cannot post), deal rooms, the inbox Assistant's due time, the daily digest, Team activity's blocks and unlock requests, Recycle, a flow's save conflict, and in Settings the audit log, AI, team chat, privacy, send protection, Meta health, phone system and System pages. The stored times were always right; only how they are written changes.
- The reason on an _SLA at risk_ proposal no longer repeats the due time as a raw timestamp; the proposed task beside it says it.
- No migration.

### Added: AI drafts a reply when a chat's owner hasn't answered (**Migration required: 432**)

- **The AI can draft a reply for a chat's owner.** In Settings → AI, set _Draft a reply for the chat's owner_ to a waiting time (off by default). When a customer in a chat someone owns has waited that long with no answer, the AI writes a draft and the owner gets a bell: "The AI drafted a reply for …".
- **Nothing is sent by the AI.** The draft waits in the chat for the owner to send, edit or discard; any reply in the chat removes a draft that is no longer needed.
- **The draft answers the way the bot would**, from the same knowledge and instructions. When the bot would hand the chat to a person instead (an escalation word, no matching knowledge), no draft is written.
- **One try per wait.** Personal, HR, IT and accounts chats, opted-out customers and messages older than 24 hours are left alone. Their AI spend is counted as _Drafts for chat owners_ in the AI usage panel.
- **Migration required:** `432_ai_owner_drafts.sql` (apply after 431, before the new build is started): the waiting-time setting, the draft's source, the `owner_draft` usage mode, the `ai_owner_draft` bell, and the service-role functions that find waiting chats and store a draft.

### Added: the first case agents (**Migration required: 431**)

- **Two case agents now propose work on Agent work**, every 5 minutes, for the case's agent (else its coordinator) to approve. **Missing documents:** when the change checker finds a case moved to Approved or Funded with checklist documents still missing, it proposes one internal task per document still missing ("Collect Passport copy"). **SLA at risk:** when a running SLA timer has less than a quarter of its time left, it proposes a task "Act before the SLA is missed: customer reply", due when the timer is. Approving creates the task on the case, as you. They never message a customer, move a stage or touch a closed case or one with a withdrawal under way; they skip a document that already has an open task (the case's own or the desk's), never propose the same thing twice for the same finding or timer, and keep at most 3 open proposals per case each. No AI is used.
- **Settings → AI → Agent tools** has a **Case agents** card: a Superadmin or admin can switch each agent off and on for the workspace. Both start on. A new agent tool, `case_task_create` (create an internal case task), is listed there with its level.
- **Migration required:** `431_case_agents.sql` (apply after 430, before the new build is started). It is safe to run twice. It adds the agents' switches (`agent_settings`, written only through `agent_set_enabled`), `case_task_create_titled` (a case task with its own title, service role only) and `agent_sla_risk_timers` (service role only).

### Security: four fixes from the 2026-12-14 security check

- **Note taker:** saving a new Vexa server address now removes the saved key; type the key again with the new address. Before, the key stayed and the next _Test connection_ or bot call sent it to whatever address was saved. The settings screen warns before you save.
- **WhatsApp numbers:** a staff member's personal number is linked again only by that person, from their own Settings → Profile. The company _Scan again_ no longer restarts a personal number, even through a hand-made request, and Settings → WhatsApp numbers never shows its QR code. Admins still see whether it is connected and can still remove it (a leaver's number, or before withdrawing the permission).
- **Public API:** the customer-withdrawal sync (`GET /api/v1/case-withdrawals`, `POST /api/v1/case-withdrawals/{id}`) needs a new scope of its own, **`case_withdrawals:sync`**, instead of `submission_groups:read` / `submission_groups:write`. Give it only to Compass's key: a key with it can mark a withdrawal done. A key's scopes cannot be changed, so make a new key for Compass with this scope added (then revoke the old one) when Compass starts reading withdrawals.
- **Contact search:** a search text over 100 characters now finds nothing in the database search, and the screens cut what they send at 100 characters, so a long pasted text can no longer keep the database busy.
- **Migration required:** `430_contact_search_term_cap.sql` (restates the contact search function from 350 with the limit; apply in order, once).

### Added: change-check findings on the case page

- A case's **Overview** tab now shows a **Change checks** strip when a rule check found a problem with a change on the case: which check, what was wrong (the stage, the missing documents by their checklist names, the open-task count, the file's dates), who made the change and when, and who checks it. The maker, the checker, a Superadmin or an admin can **Dismiss** an open finding. Findings resolved or dismissed in the last 30 days are folded under a toggle. Cases with no findings look as before.
- No migration (uses 427).

### Added: the Agent work screen and Agent tools settings

- **Agent work** (new in the sidebar, agents and up): the changes agents propose on your cases, waiting for you to approve or reject. Each row shows the agent, a link to the case, what it would do in words (move the case from one stage to another, or add an internal note), why, and how long is left before it expires. Approving runs it at once, as you, through the same safety check as the case Assistant; the result shows under the row. Team leaders and up also get a **My team** tab. A tool set to *Suggest only* shows "Suggestion only" instead of Approve: make the change by hand. Proposals decided in the last 7 days stay on the list. If you approved one and the safety check stopped it before anything ran, its row shows **Run again** (only to you) until it expires.
- **Settings → AI → Agent tools** (Superadmins and admins): each agent tool with its level (*Suggest only*, *Ask every time*, *Do it and report*), how many of its proposals were decided in the last 90 days, the share approved, and why *Do it and report* is not available yet (not enough decided proposals, too few approved, or never allowed for that tool). Lowering a tool is always allowed. *Do it and report* still works as *Ask every time* for now.
- Agent work is a sales area: a department restricted from sales areas does not get the screen, as with cases. An approval whose tool was lowered to *Suggest only* before it ran does not run ("make the change by hand"). A customer's access request now includes the proposals on their cases. Moving a case through Agent work reads one history row instead of the whole history.
- No migration beyond 428.

### Added: the database layer for Agent work (**Migration required: 428**)

- **Groundwork for Agent work**: agents that propose CRM changes for a person to approve. An agent proposes one exact action on a record (for a case: move its stage or add an internal note), with a short reason; the case's agent, else its coordinator, approves or rejects it. Superadmins and admins, and anyone who can read the case, see it too. A proposal not decided within 7 days expires. Nothing is sent to a customer, and nothing runs without a person in this release.
- **Trust per tool, per workspace:** *suggest* (shown only; the person makes the change by hand), *ask* (the default: a person approves the exact action) or *auto*. A Superadmin or admin can lower a tool at any time, and raise it to *auto* only once it has a track record: at least 20 proposals with a settled outcome in the last 90 days (rejected, or approved and run), at least 95% of them approved and run; an approval that has not run, or never ran, counts neither way. Tools that send or are dangerous (sending messages, deleting or exporting contacts, changing roles, ending groups) can never be *auto*. *auto* is stored but behaves as *ask* until a later release.
- **An approved action runs at most once.** Approving claims the proposal (it shows as *running* while it runs), so two clicks or two open tabs never run it twice. If the safety check stops it before anything ran (for example the rate limit), it goes back to approved and the person who approved it can run it again; an approval that never runs expires at the proposal's 7 days, like an undecided one. An assignee who can no longer read the case no longer sees or decides its proposals. A proposed note is stored with personal identifiers masked, as the reason is.
- **Migration required:** `428_agent_work.sql` (apply after 427, before the new build is started). It is safe to run twice. It includes `agent_proposal_claim` and `agent_proposal_release` (service role only), which the app uses to run an approved proposal at most once.

### Added: the change checker runs

- **The four change checks now run**, every 5 minutes from the automations cron, on case stage moves and documents filed to a case in the last 48 hours. When one fails, the person who made the change and the person who checks their work each get one bell (and push, if they have it on), which opens the case. A deactivated person or a bank guest is never told. A finding is marked resolved by itself once its problem is gone (the document comes in, the task is done, the file is checked again). No AI, no customer text in a finding or bell. See `docs/change-checks.md`.
- **Stage checks judge the case as it was at the move.** A task done when the case was closed and reopened later no longer counts against the person who closed it, and a document missing when the case reached Approved or Funded still counts after it is requested again. Migration 427 records, at each move to Approved or Funded, which documents were missing (codes only); moves made before 427 was applied are judged as before.
- **Push settings:** a new choice, "A case change of mine, or one I check, fails a check", under Team & system.
- **Settings → Cases → Change checks:** a Superadmin or admin can turn each check on or off for the workspace. Every check starts on; turning one off leaves its open findings as they are. Other members see the switches read-only.
- No migration beyond 427.

### Added: the change checker's database layer (**Migration required: 427**)

- **Groundwork for the change checker**: rule checks that look at a change someone made to a case (a stage move, a document filed) and, when something is wrong, tell both that person and the person who checks their work (the case's coordinator, else the agent's team leader) at once. v1 has four checks: a stage reached with documents missing, a case closed with open tasks, a document filed under the wrong customer, and an expired document passed. No AI is used and no customer text is sent or stored: a finding records ids, codes, stage names and dates only.
- **Every check starts on.** Superadmins and admins will be able to turn each one off and on per workspace. The screens come with a later build; this release adds the tables, the switch, the dismiss action and the new bell type, which opens the case.
- **Migration required:** `427_change_checks.sql` (apply after 426, before the new build is started). It is safe to run twice. Re-running 308 or 391 later puts an older bell link back: re-run 427 after either.

### Added: pipeline hygiene in the sales plugin's deal-signals

- **deal-signals** (`taamul-sales` plugin) now also flags three pipeline-hygiene red flags on open deals: **negative sentiment** (a clear negative turn in the customer's recent WhatsApp messages, or a Taamul call analysis with negative sentiment, each quoted with its time), **champion left** (departure wording, a "no longer with" auto-reply or someone else writing in their place in the champion's chat or the deal's notes; silence alone stays "champion silent"; a job-change check through a connected enrichment tool runs only when you turn it on) and **no meeting booked** (no future meeting-like task on the deal and, when a calendar is connected, no event with the contact). Say "run pipeline hygiene", or schedule it on weekday mornings. No API or MCP change.

### Fixed: the public API's rate limit holds across instances

- The 120-requests-a-minute limit per API key is now counted in the database (the edge store of migration 084), so it holds however many instances of the app run. Before, each instance (every Vercel instance, every replica) counted on its own and granted its own 120. If that store cannot be reached, each instance falls back to counting on its own, as before. The other in-app limits (AI drafting, admin actions and the like) are still counted per instance.
- No migration.

### Added: bank application cases for the sales plugin, through the public API and the MCP server

- `GET /api/v1/cases` lists cases (bank, product, amount, stage, open or closed, agent, SLA, how many required documents are missing), open only unless `include_closed=true`, filtered by bank, stage, agent or `documents_missing`; with `contact_id`, a customer's cases in full. `GET /api/v1/cases/{id}` adds the outcome and the document checklist: which required documents are still missing.
- A new **`cases:read`** scope. **A key reads cases as the member who created it**: only the cases that person can open in the app today, through the case screens' own reads. A key whose creator was removed reads none, and neither does one whose creator's department is kept out of the sales areas (as the case screens refuse them). Never notes, the bank contact log, document files or the audit trail.
- The MCP server (0.13.0) gains `list_cases` and `get_case`. In the `taamul-sales` plugin, **forecast**, **pipeline-review**, **deal-signals** and **win-loss-review** count bank applications as well as deals (Approved waiting for funding, Funded, Unfunded), and **account-context** and **call-prep** show a customer's case and its missing documents.
- No migration. A key cannot gain a scope: create a new key with `cases:read`.

### Added: customer withdrawals need approval, and a daily 9:00 follow-up agent (**Migration required: 429**)

- **A customer withdrawal is approved in the CRM before Compass records it.** On a case's Overview the coordinator presses **Ask to withdraw** with a reason. An agent reads the coordinator's WhatsApp chat with the customer (a sales chat only: never a personal, HR or other department's chat; redacted first; with AI switched off, no AI key, or the AI transfer refused, it asks a fixed set of questions; its calls show on the AI usage screen as `case_withdrawal`) and puts up to three questions to the coordinator; once answered, it asks the RO handling the case and the RO's team leader. When every question is answered the team leader approves or rejects (a rejection needs a note; the person who asked can never decide, nor the case's own RO or coordinator, whatever their role). The coordinator then presses **Submit to Compass**, and Compass records Customer Withdrawn within minutes, acting as the coordinator. Agency withdrawals are not covered.
- **Daily follow-up at 9:00 (Dubai).** Every open case that has not changed stage for 7 days gets a check: the agent looks for an answered call or a WhatsApp from us to the customer in the window, asks the RO and the team leader what they have done and what is next, asks the RO why when there was no contact, and asks the team leader to listen to the recording and verify a call that was made. If the customer is not in the UAE, the RO or leader gives the expected return date: the case is not chased before it and is chased on that day. A digest of every stalled case goes to the chosen person's WhatsApp, at most once a day.
- **Case questions** (sidebar): every question the agents put to you, answered there, with the return date and call verification on follow-up questions. New questions are also sent to the person's WhatsApp number (Settings → Members) on the chosen number: one message per person per run listing the cases (up to 10), each question at most once; only questions from the last 24 hours, and a message that did not go out is tried again (up to 5 times). Someone with an unanswered daily question on a case is not asked again about it until they answer.
- **Off until switched on:** `PUT /api/withdrawals/settings` (owners/admins) sets the switch, run time, idle days, the WhatsApp number staff messages go out on (a company linked-device number of the workspace; personal and Meta numbers can't be chosen) and the digest person (a member of the workspace). The withdrawal approval works without it; the follow-up, the digest and the WhatsApp nudges need it.
- **Public API (v1), for Compass:** `GET /api/v1/case-withdrawals` (scope `submission_groups:read`) lists submitted withdrawals; `POST /api/v1/case-withdrawals/{id}` (scope `submission_groups:write`) acks one. Documented in `docs/public-api.md`.
- **Migration required:** `429_case_withdrawal_agents.sql`, as `postgres` or another role that bypasses row-level security, with `psql -v ON_ERROR_STOP=1`. Re-runnable.

### Changed: an application ends at Funded or Unfunded, not at Approved (**Migration required: 421-426**)

- **A submission group is deleted only once it is Funded or Unfunded.** Compass's `APPROVED` no longer ends the group or closes its WhatsApp group: the group stays active until Compass sends `FUNDED` or `UNFUNDED`. `TERMINATED` is read as a withdrawal and ends the group; `DECLINED`, `WITHDRAWN`, `CUSTOMER WITHDRAWN`, `AGENCY WITHDRAWN` and `CLOSED` work as before. The WhatsApp group is still closed 2 days after the group ends.
- **A "Not funded" tag** shows on a group the bank approved while it is still active, until Funded or Unfunded ends it: in the Submission groups and Groups lists, on the group page and in its details card. A case at stage Approved that is still open shows it in its header. Groups and cases that closed at Approved before this release show none.
- **Case stages:** new final stages **Funded** and **Unfunded** follow Approved in the default list and every bank's list (each bank list must hold Approved, Funded, Unfunded, Declined, Withdrawn and Closed). **Approved is now an open stage**; the final stages are Funded, Unfunded, Declined, Withdrawn and Closed. Staff close a case as Funded or Unfunded like any final stage. Closing at Funded sets the outcome Approved (the win); Unfunded is an outcome of its own and has no reason list. Every approval before 2026-12-12 stays a closed win at stage Approved. Case macros accept the outcome Unfunded. The "approved" customer survey is sent once, when a case reaches Approved, not again at Funded.
- **Nothing moves a case into Approved or a final stage by itself:** the Compass status map (Settings → Cases) can no longer target them, and rule automation and "File ready" never do.
- **Reports:** the funnel, commission per bank, agent results and the bank dashboard label the win **Funded** (they count the outcome Approved, so an application waiting for funding is not counted until it is Funded) and show **Unfunded** as its own figure next to Declined; the rate is funded ÷ (funded + declined + unfunded). The bank dashboard reads "open" from the case's close date, so an approved case waiting for funding is in the pipeline.
- **Public API (v1), for integrators:** `GET /api/v1/case-stages` returns `final: ["Funded", "Unfunded", "Declined", "Withdrawn", "Closed"]`; the submission-group `PATCH` treats statuses as above (`APPROVED` moves an open case to the open stage Approved and a later non-final status never moves it off Approved); the outcome `Unfunded` is new; the `case.stage_changed` webhook for a won case now reads `"to_stage": "Funded", "outcome": "Approved"`. Documented in `docs/public-api.md` and `docs/compass.md`.
- **Migration required**, in this order, once each: `421_sg_keep_approved_groups.sql` (keeps the WhatsApp group of a group ended on Approved; already applied on production on 2026-12-12, ahead of the rest), `422_sg_approved_at.sql` (adds `submission_groups.approved_at` and the trigger that stamps it; stamps open groups already at Approved), `423_case_funded_unfunded.sql` (the case model: stages, outcomes, final statuses), `424_case_funded_followups.sql` (follow-ups: status map, rule automation, case files, the Unfunded reason, macros) and `425_reports_funded_unfunded.sql` (reports). Apply 421-425 before the new build is started (the screens read 422's new column). Then start the new build, and only then apply `426_funded_one_time_fix.sql` (a one-time data fix: it reopens the groups that ended on Approved and still have their WhatsApp group, back to active with the Not funded tag, staff access restored and their cases reopened at Approved, and ends the active groups at Terminated, closing their cases as Withdrawn).
- **Apply each file with `psql -v ON_ERROR_STOP=1`**, as `postgres` or another role that bypasses row-level security. 423 and 424 check first and refuse without changing anything when a function they replace belongs to a role whose rights the applier does not hold (hint `FUNCTION_OWNER`; on production `case_final_stage_for_status` belonged to `supabase_admin`): hand it over as that owner (`ALTER FUNCTION … OWNER TO postgres`), then apply again.
- **Re-running an older file restores an older body:** after re-applying any of 122, 130, 134, 151, 162, 181, 186, 214, 246, 281, 303, 411 or 419, re-run 423-425; 166 refuses once 423 is applied (re-run 423 instead); after re-applying 170, re-run 421.

### Added: the staff assistant, questions answered from the CRM (**Migration required: 420**)

- **Ask the staff assistant** from the Ctrl+K command bar: a question box that answers from CRM data, for example *which documents is this customer's case still missing?*, *what are my tasks today?* or *what did this customer last say?* It looks things up the way the screens do, so it never shows a person more than they can already open, and it changes nothing: it cannot send, tag, assign, note or move anything.
- **What it can look up:** customers (search and details), a customer's case status and missing documents, the person's own tasks, the latest messages of a customer's sales chat (never a personal chat, never an HR line's messages), approved answers, and a customer's notes.
- **Its own switch, off by default.** Turned on and off in its panel, separately from the Assistant panels in chats, cases and calls; turning those on does not turn it on. Superadmins and admins change it; agents and up may use it while it is on, except in a department whose sales screens are restricted.
- **Limits:** at most six look-up rounds and 50 seconds a question, the AI spend cap, and the Assistant's own rate limits. An answer cut short says so.
- **Nothing is kept** of the questions or answers. Reports → Agent activity lists each look-up (who, which, the outcome), and AI usage gets a line of its own, *Staff assistant*.
- **Migration required:** `420_staff_assistant.sql` (needs 343 and 413). Apply it before the new build is started. It is safe to run twice. It also makes the older migrations that change the AI usage list (154, 202, 290, 343, 359, 369) safe to re-run: a re-run no longer narrows or reorders the list.

### Added: staff alerts, automatic WhatsApp warnings to staff

- **Settings → Staff alerts** (superadmins and admins): rules that send a WhatsApp message to a staff member's personal number (the one recorded in Members) when a condition holds at a set time. For example, *every working day at 10:30, everyone who has made no call yet gets a warning*.
- **What a rule can check:** too few calls (choose which count: outgoing, internal, incoming answered, dialled but unanswered), too few WhatsApp messages sent to customers, or not having used the CRM (an open tab left unused doesn't count). Each counts from a start time that day until the check.
- **Everything is chosen per rule:** the time, the days, the minimum, who it covers (roles, teams, departments, chosen people, people to leave out, only people with a phone extension, only people who used the CRM that day), the sending number and the message, with placeholders such as `{first_name}`, `{count}` and `{time}`. Company Whapi or OpenWA numbers send your text; the Meta number sends an approved Utility template (one whose variables are all in its text).
- **Check who would get it now** lists the people the rule covers and their counts without sending anything. **Send me a test** sends the message to your own number. **Recent messages** shows 90 days of what was sent, failed or skipped, and why.
- **Safe by default:** new rules start off. A rule runs once a day, and up to an hour late if the server was down. A message is never sent twice. Nothing appears in the inbox. Team activity's daily new-chat limit for a number still applies.
- **Migration required:** `415_staff_alerts.sql` (needs 414), then `417_staff_alert_rules_session_rows.sql` (the size and date check of 332 on the rules table). Apply them as a superuser or a role with BYPASSRLS. The automations cron sends the messages.

### Added: a personal WhatsApp number for each member

- **Settings → Members:** superadmins and admins enter a person's own WhatsApp number when adding them (*Add person*, optional) and add, change or remove it with *Edit details* on the person's row. It shows under the person's email. They can set anyone's, their own included: on a row where they may not change the name or login email (their own, or someone of their rank or above), *Edit details* shows only the number. Saving an empty field removes it.
- **Not on Profile:** a person does not see or change their own number there, and colleagues never see it. (Until 2026-12-12 Profile showed it read-only and the row menu had its own *Personal WhatsApp number* item.)
- **Used only by staff alerts.** The CRM sends nothing else to this number and never calls or connects it. It is separate from *My WhatsApp* (Settings → Profile), a personal number connected to the CRM.
- When someone is removed from a workspace, their number there is deleted.
- **Migration required:** `414_member_whatsapp_numbers.sql`. Apply it as a superuser or a role with BYPASSRLS. Until it is applied, the Members page shows no numbers and saving one fails.

### Added: list broadcast campaigns through the public API and the MCP server

- `GET /api/v1/broadcasts` lists campaigns, newest first, with their status, schedule and total, sent, delivered, read, replied and failed counts. Filter by `status` and `since`. It never lists who a campaign went to.
- A new **`broadcasts:read`** scope reads campaigns without being able to launch one. `broadcasts:send` keys read them too, and `GET /api/v1/broadcasts/{id}` takes either scope (it now also answers `scheduled_at`).
- The MCP server (0.12.0) gains `list_broadcasts`. In the `taamul-sales` plugin, **weekly-wrap** reports the week's campaigns and their reply rates.
- No migration.

### Added: OpenRouter and Ollama as AI providers

- **OpenRouter.** Settings → AI Agents → Assistant → Provider can now be **OpenRouter**: one key (`sk-or-v1-…`) for hundreds of models, many far cheaper than the first-party ones. The default models are `deepseek/deepseek-v4-flash` (Small), `moonshotai/kimi-k2.6` (Standard) and `deepseek/deepseek-v4-pro` (Large); any OpenRouter model id works. Customer chats are routed only to hosts that do not store or train on them, so most free models will not answer. The daily AI spend cap counts what OpenRouter actually charged for each call.
- **Ollama (your own server).** Pick **Ollama** to run the assistant on a self-hosted Ollama server: chats stay on that machine and calls cost nothing against the spend cap. There is no key to enter. The server is set in the environment: `OLLAMA_BASE_URL` (e.g. `http://ollama:11434`) and optionally `OLLAMA_API_KEY`, then restart. Every tier defaults to `gemma4:9b`; pull it first (`ollama pull gemma4:9b`). Switching to Ollama forgets the key saved for the previous provider.
- Both are logged in the privacy transfer register under their own names (`openrouter`, `ollama`). Neither reads pictures, and Ollama has no embeddings (use the separate embeddings key for meaning search). See `docs/ai-agent.md`.
- **Migration required:** apply `supabase/migrations/418_openrouter_ollama_providers.sql` (needs 390 and 395).

### Changed: the Owner role is now called Superadmin

- **Everywhere people see it.** The top role of a workspace shows as **Superadmin** (Arabic المسؤول العام, Korean 슈퍼관리자): next to people's names in Members, Workspaces, team chat and the reports, and in the help texts and error messages that say who may do something. It can do exactly what Owner could.
- **Unchanged:** the stored value is still `owner` (database, public API `role` fields and errors, API keys), so integrations and the MCP server need nothing. "Owner" still means the person a contact, chat, task, call or company belongs to, and the vault's own *super admin* role keeps its name.
- No migration.

### Added: automatic AI reviews of new agents' calls

- **What it does.** Every day the app takes each new agent's three longest calls (at least a minute of talk) from their first 30 days, turns the recordings into text on your own server, and has the workspace's AI score the agent out of 10, with coaching and the usual call report. **Team → Agent reviews** shows each new agent's average, their last 7 days and every reviewed call with its report and recording.
- **Switch it on there:** *Review new agents' calls automatically* (owners and admins; off by default). It starts with the last 7 days. The page says what is missing, and later what stopped the reviews and since when; they go on by themselves once that is put right.
- **Who sees the scores:** owners, admins, HR, and team leaders for the agents of their teams. Never the agent. A report or recording opens only for someone who can open that call.
- **A speech-to-text service of your own.** `scripts/speech-server` is new: English, Arabic, Hindi, Urdu, Malayalam, Tamil and calls that mix them, on the server's processor, in a container with no way out to the internet. Its README has the commands. Recordings never leave your network: automatic reviews refuse a service outside it.
- **What the AI gets:** the text, without the customer's name or number from the CRM, and with phone and ID numbers masked, now also when they are read out in words; amounts, rates and dates stay readable. The same masking applies to **Summarise and suggest tasks** and **Analyse call**.
- **Call analysis itself is better.** A long call's report was cut off and refused; it now has the room it needs. The score follows one fixed scale, and a call with nothing to judge (a voicemail, a wrong number) gets no score.
- **AI usage** has a new line, *Call reviews*. They count towards the daily AI spending limit.
- **Migration required:** `413_agent_call_reviews.sql` (needs 384, 402 and 403). Until it is applied the page shows only the team leaders' reviews. It also stops an erased recording from getting a new transcript. Then set up the speech service and `CALL_TRANSCRIBE_URL` / `CALL_TRANSCRIBE_API_KEY` (`.env.local.example`, `docs/agent-reviews.md`).

### Added: when a deal entered its stage and when it closed (**Migration required: 416**)

- **Migration required:** apply `supabase/migrations/416_deal_stage_dates.sql` before the new build: the public API reads the two new columns, and a deal list answers `500` until they exist.
- Taamul now records when a deal arrived at its current stage (`stage_entered_at`) and when it was marked won or lost (`closed_at`, cleared if it is reopened). A database trigger writes both, for every change from the app, an automation or the API, and nobody can set them by hand.
- Deals that already exist have no record: their dates stay empty until they next move stage or close. Nothing is guessed from the last edit.
- `GET /api/v1/deals` and `/deals/{id}` carry both. The list filters by `stage_entered_before` (deals stuck in a stage since then) and `closed_since` (won or lost since then). The MCP server (0.11.0) `list_deals` takes the same filters.
- In the `taamul-sales` plugin:
  - **crm-hygiene-check** measures stage age.
  - **deal-signals** flags deals stuck in a stage 30+ days.
  - **forecast**, **deal-slip-scenario**, **team-pipeline** and **rep-context** count closed-won by the real close time.
  - **win-loss-review** reads the close time and days in stage.
  - Each one says when a deal has no recorded date.

### Fixed: a WhatsApp history upload whose link expires mid-file renews instead of failing

Supabase Storage refuses an expired upload link with `"exp" claim timestamp check failed`, which the uploader did not read as an expired link, so a backup or media upload that outlived its link failed instead of fetching a new one. Checked end to end against a local Supabase stack, the extractor image and a real browser, with 30-second links and a slowed upload.

### Added: Agent results report, outcomes before activity

- **Reports -> Agent results** (owners and admins) shows each person's results for a period: cases **submitted**, **approved** and **declined**, the approval rate, the **approved amount** and the **expected commission** (AED), ranked by approved amount.
- **Activity stays beside it, not in front of it.** Messages sent and calls made are shown muted to the right, as context for the results, never as the score.
- **Busy, no results.** A person whose activity is at or above the team's median but who has nothing submitted and nothing approved in the period is flagged, so busy work is not mistaken for progress.
- A case is credited to the agent on the case; submitted counts a case once, at its first move out of the pre-submission stages. CSV export included. See `docs/agent-results.md`.
- **Migration required:** `419_agent_results_report.sql`. Apply it after 411, as a superuser or a role with BYPASSRLS, before the new build is started.

### Changed: agent reviews include calls without a transcript

- **Team → Agent reviews** now offers a new agent's calls that have a playable recording, not only those with a transcript, so it works in a workspace without call transcripts. Picking a call shows its recording player; listen, then give your score and notes.
- Calls of under a minute come last in the list, and each call shows its exact length.
- An empty list no longer says that nobody has joined: a team leader sees only the new agents of their own teams.
- **Analyse with AI** is offered for a call only when it has a transcript; a call without one is marked *recording only*. A review that carries the AI report still needs the transcript.
- In Arabic, English names and the lists of a call's analysis stay beside their own lines.
- **Migration required:** apply `supabase/migrations/412_agent_review_calls_without_transcript.sql` (needs 403).

### Changed: adding a contact asks for a name, and the phone starts with +971 5

- **Name is required** when adding a contact (Contacts -> Add contact, and a new caller saved from the call card), like the phone number. Editing a contact cannot clear its name; a contact saved without one (from an inbound message) can still be edited without adding one.
- **The phone starts as "+971 5"**, since most numbers are UAE mobiles: type the rest of the number after it. Delete the 5 for a landline or a service number, or the whole code for another country. Pasting a whole number replaces the "+971 5"; a UAE number written locally (e.g. "050 123 4567") gets its +971, unless the code was deleted.

### Added: expected commission on the funnel report

- **Rates.** Owners and admins can set Taamul's commission rate (%) per bank in Settings -> Cases. Agents and bank guests never see it.
- **What it shows.** Reports -> Funnel adds **Expected commission (AED)** beside the approved amount, in every breakdown table and the bank table, and two CSV columns (**Expected commission**, **Approved without commission rate**). Each approved case's amount times its bank's rate, rounded per case to 2 decimals. It is revenue, not profit.
- **Cases with no rate** (no bank, or a bank with no rate) add nothing; the page says how many. While that leaves the expected commission at 0.00 (before any rate is set, for instance), the page shows that count instead of the figure and the column, and a table row whose 0.00 means the same shows a dash, so a 0.00 is not mistaken for a real answer.
- **One current rate per bank.** No history of rates is kept, so changing a rate also changes the expected commission shown for past periods.
- **Before migration 411** the rate fields show "Commission rates need migration 411" and the report is unchanged.
- **Migration required:** `411_bank_commission_rates.sql`. Apply it after 409, as a superuser or a role with BYPASSRLS.

### Added: approved amount on the funnel report

- **What it shows.** Reports → Funnel now totals the financing amount (AED) of the Approved cases in the period's cohort: beside the funnel, in a new **Approved amount (AED)** column in every breakdown table and the bank table, and in two new CSV columns (**Approved amount**, **Approved without amount**).
- **Per case, not per customer.** A customer with two Approved cases adds both amounts. The bank filter applies, so choosing a bank totals only that bank's cases.
- **Cases without an amount** (empty or 0) add nothing; the page says how many ("3 approved cases have no amount") so a low total is not mistaken for a full one.
- **Before migration 409** the report is unchanged: the amount, the note and the column stay hidden and the CSV cells are empty.
- **Migration required:** `409_funnel_report_amounts.sql`. Apply it after 261, as a superuser or a role with BYPASSRLS, before the new build is started.

### Added: My worklist shows customers ready for a next product

- **A new section, Ready for a next product,** lists customers whose last application was approved at least 30 days ago and who have no application open, longest-waiting first, so existing customers are offered another product instead of only chasing new numbers.
- Each row shows the customer's name, the product and bank of the approved application, how many days ago it was approved, and opens the customer's chat (or the customer page when there is no chat).
- A customer whose latest application was declined or withdrawn, or who opted out or is marked do not contact, is not listed. A customer with a newer application held by a colleague (open or declined) is not listed either, even to an agent who cannot see that application. Agents see their own customers; team leaders and up use the usual **Assigned to** filter.
- **Migration required:** `410_worklist_next_product.sql`. Apply it after 407, as a superuser or a role with BYPASSRLS. Until it is applied the section stays hidden.

### Fixed: My worklist said a list was complete when a filter was on

- Customers waiting for a reply, Gone quiet and Ready for a next product each read at most 100 rows. When more were there, a note said so, but only while no filter was on: filtered to one agent or a team, the note disappeared and a cut-off list looked complete. The note now shows whenever the list was cut off, under a filtered list too, and now reads "This list checks only the 100 …".

### Added: name who gets a broadcast's replies through the public API and the MCP server

- `POST /api/v1/broadcasts` takes an optional `reply_assignee_id`: the staff member each recipient's first reply is assigned to, as **Who gets the replies** does in the broadcast wizard. It must be an active agent, team leader, admin or owner; anyone else is refused with `400` and nothing is created. The answer and `GET /api/v1/broadcasts/{id}` carry `reply_assignee_id`.
- The MCP server (0.10.0) `send_broadcast` takes `reply_assignee_id` (a `user_id` from `list_members`).
- Needs migration 404, which ships with the wizard's own **Who gets the replies**.

### Added: broadcasts skip customers who are already being talked to

- **A new box in the audience step:** *Skip numbers with an active chat or an open application*. It is ticked for every new campaign.
- **What counts.** A customer is left out when a chat of theirs had a message in the last 1, 2, 3 or 6 months (you choose; 3 months unless you change it), or when they have an application that is not closed. A customer whose last chat went quiet before that, and who has no open application, is sent the broadcast as before.
- **Being sent a broadcast does not make a chat active.** A broadcast writes no message into the chat, so it does not hold the customer back from the next one. A customer who replies to a broadcast does have an active chat.
- **The count shows it.** Under the estimated recipients, the audience step and the send confirmation say how many customers this rule leaves out.
- **Checked again when the campaign is sent.** A customer who starts a chat or opens an application after the campaign was built is skipped too, and the campaign's page shows the reason beside that recipient.
- **Untick the box** and the campaign is sent as before. A draft keeps the choice. Campaigns already scheduled are not changed, and broadcasts created through the public API are not affected.
- **Migration required:** `408_broadcast_skip_active.sql`. Apply it before the new build is started.

### Changed: the WhatsApp inbox is My chats and Team

- **My chats.** For owners, admins and team leaders the inbox's first tab is now **My chats**: the chats assigned to you, your own personal chats, and chats shared with you as a coordinator. Nothing else. Before, an owner's or admin's first tab was **Company** (every company chat), and a team leader's also held every chat they had started and every chat on a number allocated to them, whoever it was assigned to.
- **Team.** The second tab is as before: everyone's chats for an owner or admin, the team's for a team leader, personal chats included. A chat nobody is assigned to is found here (the agent filter, **Unassigned**).
- **Agents** keep their one list; nothing changes for them.
- **A chat follows its assignment.** Assign one of your chats to someone else and it leaves My chats at once; a chat assigned to you appears there without a reload. After a lost connection the list catches up the same way, and a chat you have open stays open and shows who it now belongs to.
- **The numbers on the side menu.** The Inbox number counts My chats. When the team has more unread than that, the team's figure stands beside it as a second, outlined number. Owners and admins now get that second number too (their two figures used to be the same).
- **Links that count everyone's chats** (the "Needs your attention" tiles on the home page, the WhatsApp inbox rows and shared chat cards in team chat) open the Team tab for owners and admins, as they already did for team leaders, so the list matches the number.
- **An empty My chats says why:** "No chats are assigned to you. The other chats are under Team." A search there looks only in My chats; when it finds nothing it says so and points to Team, where the customer's chat may be.
- **The Campaign inbox has no switch.** It is neither view: the chats there are the ones the bot is answering, assigned to nobody. It lists them for owners and admins as before.
- No migration. Who can open which chat has not changed: this is only about which list shows a chat, and a link to a chat that is not yours still opens it.

### Changed: adding a person takes one step

- **One screen, one click.** Settings → Members → Add person asks for everything at once: full name, email, role, team, department and a ready-made password. Press Add person once and the person is added, put in the team and given the department. Before, the name and password only appeared after a first try had failed, and the team and department were set on two other screens.
- **The login details, ready to send.** After adding, the dialog shows the sign-in page, the email and the password, with a **Copy login details** button. No email is sent and the password is shown only this once, so copy it then. If the email already had a login, the dialog says so: their name and password stay as they were.
- **A name is required.** The full name is no longer marked optional, in Add person or on the new-workspace screen, and the server refuses to create a login without one: people added without a name showed as "Unnamed" in chats, tasks and reports. Anyone added earlier without a name still shows as "Unnamed" until an owner or admin names them with **Edit details** on their row.
- **When an email cannot be added,** the answer stays on the form, with a button to create an invitation link instead.

### Added: Server monitor (Settings → System)

- **What the server is doing, for owners and admins.** Settings has a new group, System, with one page, Server monitor. It shows the server's CPU, memory and disks now, CPU and memory over the last 24 hours, what each service uses, and, for a self-hosted OpenWA gateway, the memory each WhatsApp number's browser takes and roughly how many more numbers fit. It only shows; nothing on it changes the server. English, Arabic and Korean.
- **Off until whoever runs the server switches it on.** The figures come from a small collector service on the host (`scripts/systemd/wacrm-server-monitor.service`), and the page opens only for the workspaces listed in `SERVER_MONITOR_ACCOUNT_IDS`: it shows the machine, not a workspace, so being an admin is not enough. An admin of any other workspace on the same server is told the page is not switched on, and nothing else. `docs/server-monitor.md`.

### Fixed: customer files and contact pictures that opened slowly

- **A picture, voice note or document opens at once.** Before a customer's file is shown, the app checks that the person can see the chat it belongs to. For agents and team leaders that check took about a second a file (980 ms on average on 2026-12-08, most of it for the contact pictures of the inbox list). It now takes a few milliseconds. Who can open which file has not changed.
- **Migration required:** `407_customer_media_lookup.sql`. Apply it as the role that bypasses row-level security (`postgres` on Supabase), as with 087 and 088; otherwise it refuses before it changes anything. It adds a schema, `private`, for a function no client may call: never list `private` among the API's exposed schemas (`PGRST_DB_SCHEMAS`). `382_chat_media_per_chat.sql` changed with it (once 407 is applied, 382 no longer defines the check); a database that already has 382 needs only 407.

### Fixed: a customer's file that showed "unavailable"

- **Files that reach the gateway late.** A document, photo, video or voice note can reach the app before the Whapi gateway holds the file (on 2026-12-07 two forwarded PDFs were held half an hour after their messages). The chat showed "Document unavailable" and stayed that way, because the app asked for the file once. It now asks again: every five minutes in the message's first hour, every half hour until it is six hours old, every two hours until it is a day old. A file that turns up is stored, appears in the chat and is filed in the customer's documents as if it had arrived on time.
- **A file found by its id.** Asking Whapi for a file by its id failed for every file the gateway did hold: the gateway answers with the file itself and the app read that answer as an error. It went unnoticed because almost every message carries a direct link. Such a file now opens through the app.
- **What the bubble says.** When a customer's file has not come through, the bubble says what to do: "Document did not come through. Ask the customer to send it again." (English, Arabic and Korean). Before, it said "Document unavailable".
- **For the administrator:** `scripts/repair-whapi-media.ts` looks for customer files that are still missing and fetches the ones the gateway holds now (it only looks unless run with `--apply`). It covers the last day unless told to go further back, up to 30 days (`--hours`): the app covers the last day by itself, so the tool is for older files and for checking. See `docs/whapi.md` → Media.

### Fixed: WhatsApp numbers on OpenWA that would not link again

- **Scan again shows a fresh code.** After WhatsApp logged a phone out, the gateway kept that number's session waiting, and a code scanned from a session that had waited failed at once (three of three in our records, against ten of ten that linked from a session under three minutes old). Scan again now restarts a waiting session before it shows the code.
- **A number nobody is scanning is put to sleep.** A logged-out number kept a browser running on the gateway and asked WhatsApp for a new code about every 35 seconds until someone scanned it or the gateway restarted (54 hours for three numbers in December 2026). The app now stops such a session after ten minutes. The number stays listed as logged out and Scan again wakes it; a number with a linked phone is never stopped.
- **For whoever runs the server:** if Scan again never shows a code for one number, see **If Scan again never shows a code** in `docs/openwa.md`.

### For whoever runs the server: numbers on OpenWA that kept being logged out

- **Keep at least 10 GB of disk free.** Nothing in the app changed. Numbers linked through an OpenWA gateway were logged out again and again (six times in four days, 4–7 December 2026) because the server's disk ran under 2 GB free: below that line Chrome deletes a site's saved data, WhatsApp Web's link to the phone included, and the number is logged out at its next page reload or gateway restart. `docs/openwa.md` (**Keep at least 10 GB of disk free**) has the rule, how it was traced and what to set up; `docs/monitoring.md` has a new **Free disk space** section.

### Changed: small things that were in the way

- **One clock in a chat.** Notes, tag notes, pin notes and the "number changed" line showed the time as "01:20 PM" while the messages around them showed "13:20". Everything in a chat thread now shows the 24-hour time.
- **Contacts on a phone.** The three buttons above the list (Custom fields, Import, Add contact) wrap onto a second line instead of pushing Add contact off the screen.
- **Second brain switched off.** Where a screen says the second brain is off, an admin now gets an "Open Settings → Cases" button that goes to the switch; other people see the message only.
- **Screen titles on a phone.** The top bar's title was cut short ("WhatsApp inb…"). On a phone the dark/light switch now sits in the account menu (tap your initial), which leaves the title room; on a computer nothing moved.
- **Notifications you can read.** A notification's title and text wrap onto a second line instead of ending in "…", in the bell and on the Notifications page.
- **Pickers say what is chosen.** Thirteen pickers showed an internal value until they were opened: `__none__` under "Start a flow" in the broadcast wizard; `keyword`, `handoff`, `QUICK_REPLY` and the like in the flow builder and the template form; a bare number for the period in AI usage and WhatsApp costs and for how long an invitation lasts. They now show the same words as their list.
- **A broadcast's funnel.** Each step's count and percentage now stand beside its bar instead of on it, where they were hard to read on the coloured fill.
- **Assign and Handled in the chat list.** The two small buttons on a chat's row are now 24 pixels tall (they were 20 and 22), so they are easier to hit on a touch screen without opening the chat by mistake.
- **Today's agenda on the dashboard.** A meeting that is over is shown in grey instead of faded, so its time stays readable.
- **Numbers on a selected filter.** On the case desk's "My cases" filters and on the HR lists' tabs, the number on the selected (filled) button is no longer faded; in light mode it was hard to read.
- **Red banner in a submission group.** When a WhatsApp group could not be created or closed, the reason under the message is shown at full strength instead of faded.
- **Meta webhook address.** The read-only address in Settings → WhatsApp is tied to its label, so a screen reader announces what the field is.

### Changed: Settings → Members

- Each person's actions (coordinator banks, own WhatsApp, reviewing all calls, edit details, change password, hand over work, deactivate or reactivate, remove) are now in one **Actions** menu at the end of the row, each with its icon and a name; the two switches show a check mark when they are on. Who is offered which action is unchanged.
- A person's name now has its own line, with their badges on the line below it, so long names and several badges no longer squeeze the name away or run over the Joined date. The role and department pickers are now announced with the person's name.

### Fixed: screen readers, contrast and untranslated labels

- **Names for controls.** The role and department pickers and the Actions menu in Settings → Members, the period picker in WhatsApp costs, the status picker in approved answers, the currency picker in Deals and the two webhook fields are now announced by name; a column of row buttons in Phone system has a heading. Thirty more pickers inside dialogs and builders (flows, automations, templates, the broadcast wizard, invitations, teams, banks, AI settings) are announced by name as well.
- **Names for pop-ups and the Add Deal form.** Nine pop-ups are now announced by name instead of as an unnamed dialog: the Views menu, the chat tag, source and columns menus in Contacts, the person picker in Settings → Phone extensions, the meeting info and reactions in a meeting, "seen by" in team chat and the reaction picker on a message. In the Add Deal form every field is tied to its label, so a screen reader says which field it is on (title, contact, value, currency, close date, stage, assigned to, notes).
- **Headings in order.** The case desk's day headings, the HR panel in a chat and the broadcast funnel no longer skip a heading level, and the sign-in, forgot-password, join and public form pages have a main region and a top heading. The "page not found" page has a main region too, and the smallest captions in the call report are a size larger.
- **Readable colours.** The "Missed" pill on a reminder alarm and (in light mode) the Marketing, Utility and Authentication badges of the template picker now meet the contrast rule. Links inside the consent text are underlined, so they do not rely on colour alone.
- **Arabic and Korean.** Twenty-eight labels and messages that were written in English only (move up/down in the automation builder, the template preview, the AI playground, the invite and broadcast screens, two composer messages) now come from the language files.

### Fixed: public API

- A task set on a staff member's **personal WhatsApp chat** is no longer readable through the API: `GET /api/v1/tasks` never lists it, and its id answers `404` to a read or a change, as the chat itself does. Its title and note carry the chat's subject.
- Creating a deal or a task with links that name **different customers** (a `contact_id` that is not the chat's or the deal's contact, or a chat and a deal of different contacts) is now refused with `400 bad_request` instead of saving a record that mixes two customers.
- `expected_chat_tag_id` on `PUT /api/v1/conversations/{id}/chat-tag` is now judged inside the write itself, so a tag someone changed between your read and your write is never overwritten (the answer is `409 conflict`, as documented).
- `GET /api/v1/conversations?status=` with a value other than `open`, `pending` or `closed` now answers `400` naming the three. It used to answer an empty page, so a typing mistake looked like "no chats"; `status` or `contact_id` given twice is refused too, like every other filter.
- A call that an older version linked to a chat on a **personal WhatsApp number** no longer names that chat: `conversation_id` is `null` in `GET /api/v1/calls` and `GET /api/v1/calls/{id}`, and filtering calls by such a chat's id answers an empty list.
- A message's `media_url` or a contact's `avatar_url` that is neither one of the workspace's own files nor a public `https` address is now `null` instead of being passed through as stored.

### Fixed: the inbox Assistant stays out of personal chats

- The inbox **Assistant** panel is no longer offered in a personal WhatsApp chat, and the server refuses it there too (summary, ask, draft, restart, suggest, and confirming or editing a suggested action), so nothing from a personal chat is sent to the AI provider. Company chats are unchanged.
- A tag the Assistant suggests now says, on its card, that the automations set for that tag will run when you confirm (as when you set the tag yourself) and that they may message the customer.

### Fixed: privacy

- **Team chat cards of an erased customer.** When a customer is erased, a Team chat card that shared their chat no longer keeps their name, masked number, company or the two message excerpts: the card stays in the channel and says "This customer's details were erased.", with no open or task button. The customer's export now lists those cards too. A card is also emptied when its chat is deleted (deleting the customer deletes the chat), so no copy outlives the chat. Cards of customers erased before this update, and cards whose chat was already deleted, are cleared when the migration is applied.
- **Migration required:** apply `supabase/migrations/406_privacy_shared_cards.sql` (needs 087, 221 and 229). It must run as a superuser or BYPASSRLS role, like 335; it is safe to run twice.

### Fixed: conversion chance

- A chat whose messages came in on an HR line is never scored (409 `not_sales_chat`), even without an HR chat record, and the card's state agrees. A connection to the model server that dropped after it was made is no longer refunded against the daily AI spend limit; only a request that provably never reached the server is.

### Fixed: the meeting note taker keeps a meeting's notes with the person who sent it

- Sending the note taker to a meeting where one is already taking notes now says "A note taker is already in this meeting. The person who sent it, or an admin, has the notes." instead of giving the second person the first person's transcript; only the person who sent it (retrying after a timeout) picks it up again. Freeing an interrupted notes run can no longer write the notes twice, and Refresh on Meeting notes is limited to 6 a minute per person.

### Fixed: MCP server

- The MCP server now refuses a plain `http://` base URL (the API key would travel unencrypted) unless it points at this machine or `TAAMUL_ALLOW_INSECURE_HTTP=true` is set for a private network you trust. A base URL with a password, query or fragment is refused too.
- An id given to a tool is always one path segment: `.`, `..` and an empty id are refused before any request, so they can no longer reach a different endpoint.
- An error page from a proxy is no longer passed to the assistant: it sees only the HTTP status. Answers over 5 MiB are cut off with a "response too large" error.
- Text arguments have length limits (matching the API's own where it has one), and `record_opt_out` is now marked destructive so assistants ask before running it.

### Changed: the rep 1:1 prep reads the rep's calls and their coaching

- In the `taamul-sales` plugin, **rep-context** (a leader's prep for a 1:1) now adds the rep's last 14 days of phone calls: answered and missed, talk time, missed calls not called back.
- It reads up to 10 of their analysed calls for recurring themes (customer sentiment, pain points, competitors, our promised next steps). With a `calls:coaching` key it adds the coaching range and the improvements that repeat across calls, offered as 1:1 questions, never as one call's score. Each analysis read is written to the call access log, as before.
- No API or migration change.

### Added: a broadcast can send its replies to one person (**Migration required: 404**)

- The broadcast wizard's last step has **Who gets the replies** in the "When they reply" card. An admin picks one staff member (an agent, team leader, admin or the owner who is not deactivated), or leaves it on "No one in particular". The confirm dialog and the broadcast's page name the person.
- Each recipient's first reply to that broadcast is assigned to the chosen person, so it shows in their Inbox and they get the usual "assigned to you" notification. The AI agent does not answer a chat that is assigned to a person.
- A chat that an active colleague already holds stays with them, and a chat the customer's last caller gets through the call rule stays with that caller. A chat still assigned to someone who has left (deactivated, or made a viewer) goes to the chosen person, and so does an unassigned chat, even when someone replied in it before. As with every assignment, the customer's contact moves to the person with the chat.
- The chosen person comes ahead of the turn-taking in Settings → Chat assignment ("Assign the first reply to a broadcast") and does not need that switch on. If they have been deactivated or made a viewer since, the reply follows the usual rules instead. The person cannot be changed once the broadcast is sent or scheduled; a saved draft that names someone who has since left reopens with nobody chosen and says so.
- **Migration required:** apply `supabase/migrations/404_broadcast_reply_assignee.sql` before the new build (needs 236, 256, 286 and 331).

### Added: read call analyses through the public API and the MCP server

- `POST /api/v1/calls/{id}/analysis` (scope `calls:transcripts`) reads a call's saved sales analysis: sentiment, engagement, key phrases, pain points, opportunities, competitor mentions and next steps.
  - It is opened like the transcript: each read is written to the call access log against the key's creator and the key, and refused when the recording can no longer be opened.
  - `GET /api/v1/calls/{id}` now says whether a call has an analysis.
- The coaching about our agent (score, strengths, improvements) is included only for a key that also holds the new **`calls:coaching`** scope, and never for a call the key's creator took. Analysing a call stays in the app (**Analyse call**).
- The MCP server (0.9.0) gains `get_call_analysis`. In the `taamul-sales` plugin, **call-summary** starts from a call's saved analysis (checked against the transcript, coaching never in the follow-up), and **deal-signals** picks up competitors named on analysed calls (at most 10 reads per run).
- No migration. Grant `calls:coaching` to a key only where staff coaching may leave the app.

### Added: WhatsApp history import from a phone backup

- **Migration required:** apply `400_wa_history.sql` once, after 262 (it restates 262's `privacy_objects_unreferenced`; re-applying 262 later needs 400 re-applied).
- **Migration required:** apply `405_wa_history_upload_heartbeat.sql` after 400, in order, once (it restates 400's `wa_history_import_fail_stale`; re-applying 400 later needs 405 re-applied). Each upload-token request now keeps a queued import alive, so an upload on a slow line can take up to about 24 hours instead of being failed after 3.
- **Migration required:** apply `401_chat_wa_history_cards.sql` after 400 (needs 087, 157 and 276). It adds the database side of a Team chat card for an imported history: someone who can see the customer shares a finished import into a team or private channel (never a DM or a channel with a bank guest), once per client id; a reader who cannot see the customer sees only that a card is there.
- Adds the tables, access rules, private storage buckets and privacy export/erase for importing a customer's full WhatsApp history from an Android backup, plus the locked-down extractor container in `scripts/wa-extractor/`. The customer page has a WhatsApp history card: **Import** takes an Android backup (crypt15, crypt14, crypt12 or plain) with its key, the history shows in a viewer with search and media, owners and admins can export it as JSON (lossless) or CSV, and **Share to Team chat** posts a card (never into a DM or a channel with a bank guest). Owners and admins import and export; anyone who can see the customer can view. Needs the extractor container (`docs/wa-history.md`); not yet tested against real encrypted backups. Nothing is dropped: contact cards and media thumbnails are kept, a sent and a received message with the same WhatsApp id are both kept, and re-importing the same backup adds nothing twice. A refused or abandoned import is closed at once instead of blocking the customer for 3 hours. Files from a backup that are not pictures, video or audio download rather than open in the browser.
- The automations cron now runs an hourly clean-up: an import that stops reporting for 10 minutes, runs for more than 6 hours or waits 3 hours to start is marked failed, the uploaded phone backup, key file and media zip of a finished import are deleted, the media of a deleted contact's history is removed (never while an import for that contact is open), and the import run's own leftover work folders are cleared after 6 hours.
- One import runs at a time on a server: a second one started meanwhile ends with "The backup reader is busy with another import" and has to be uploaded again later. A media file that cannot be stored is skipped and counted, and the import still finishes; only Storage failing five times in a row stops it. Before reading a backup the server checks its work disk and refuses (`no_disk_space`) when the answer would not leave 2 GiB free, and checks again against the answer's real size before storing it (a well-compressed media zip unpacks to more than its own size): self-hosters with a small root disk set `WA_HISTORY_WORK_DIR` to a folder on a bigger volume (`WA_HISTORY_DISK_RESERVE_BYTES` changes the reserve). A run whose import has been closed meanwhile (failed as stale, or its customer erased) stops at its next heartbeat, and no run lasts more than 6 hours, so one slow import cannot keep the next ones waiting as busy.
- Closing the tab, reloading or pressing Cancel while a backup uploads cancels that import, so the customer is free for a new one at once; a start that fails on the server, gets an error page from a proxy or no answer within a minute no longer leaves the import waiting. A cancel can only ever end an import that has not started: one that is already running is left alone.
- The extractor container: when the app runs on the host (not as a compose service) it reaches the extractor at a fixed address on the internal network, `WA_EXTRACTOR_URL=http://172.31.91.2:8091` (`WA_EXTRACTOR_SUBNET` / `WA_EXTRACTOR_IP` / `WA_EXTRACTOR_IP_RANGE` move it, all three together). Start it with `docker compose --env-file .env.local --profile wa-extractor up -d wa-extractor`: without the service name, compose would also start its own copy of the app. The container runs without swap and core dumps, a job that runs out of time takes its helper processes with it, a backup whose layout the reader does not know is refused as "not a valid backup" within two minutes instead of searching for twenty (a wrong key is refused at once), and the upload has its own 15-minute limit beside the 20 minutes for reading.
- The extractor is locked down further: its backup reader can no longer start any other program, and a host name is refused before it is ever looked up, so not even a DNS query can leave the container from Python code.
- The import dialog uploads a phone backup or media zip of 6 MB or more in resumable 6 MB pieces, with a live progress bar and automatic retries, so multi-GB files survive a dropped connection. Self-hosters: raise Storage's global file-size limit (`FILE_SIZE_LIMIT`) to at least 4 GiB; see `scripts/wa-extractor/README.md`.
- A backup or media zip upload that takes longer than its 2-hour upload link now renews the link and carries on instead of failing partway.

### Added: agent reviews for new agents

- **Team → Agent reviews**: for their first 30 days, each new agent's team leader reviews up to 3 of their calls or WhatsApp chats from that time. The leader can ask the AI for its report on the conversation (the same report as a call's analysis, with its own score), then gives their own score out of 10 and notes.
- HR (anyone with an HR role), admins and owners read every review's scores and notes. A review's AI report opens only for someone who could open that call or chat themselves, and opening a call review's report is recorded like opening its analysis. The agent does not see theirs.
- A saved review can't be changed or deleted by anyone. A customer's erasure, or the end of a recording's retention period, removes only the AI report made from the customer's words; scores and notes stay. See [docs/agent-reviews.md](docs/agent-reviews.md).
- **Migration required:** apply `supabase/migrations/403_agent_reviews.sql` (needs 044, 200 and 357). It also builds an index on `messages` without blocking writes, which can take a minute on a large workspace.

### Added: sales call analysis

- Under a call's transcript, **Analyse call** gives a sales report on the call: the customer's mood and engagement, pain points, key phrases, opportunities, other banks or providers they mentioned, and next steps for both sides. It is saved with the call, and **Analyse again** makes a fresh one.
- Team leaders and up and call reviewers also see **coaching**: a score out of 10 for how the call was handled, what went well and what to change. Agents see the rest of the report, not their own score, and a call reviewer does not see the score of their own call.
- It uses the Assistant (the same switch and AI key as **Summarise**, agents and up). The model sees the transcript with numbers and IDs masked and no customer name or number. A report is removed with its transcript (retention, erasure, a deleted call), and a customer's data export includes it without the coaching. See [docs/call-transcripts.md](docs/call-transcripts.md).
- **Migration required:** apply `supabase/migrations/402_call_analyses.sql` (needs 357).

### Added: the team roster through the public API and MCP

- `GET /api/v1/members` (new scope `members:read`) lists the workspace's active staff: user id, name, role, team with its leader, and the teams each person leads. No emails, phone numbers or other profile details; bank guests and deactivated people are left out. Filters: `team_id`, `role`.
- If the server cannot read the whole roster it answers an error, never a partial list.
- The MCP server (0.9.0) adds `list_members`. In the `taamul-sales` plugin, **team-pipeline** finds a leader's team from the roster, **rep-context** finds the rep by name, and **route-lead** finds the new owner by name, instead of guessing from deal owners and chat assignees.
- No migration. A key cannot gain a scope, so create a new key with `members:read` to use it.

### Added: date filters on the public API's deal and task lists

- `GET /api/v1/deals` filters by expected close date (`close_from`, `close_to`, inclusive) and `updated_since`.
- `GET /api/v1/tasks` filters by `due_before` and `due_after`. `due_before` set to now lists the overdue ones.
- Dates are read strictly: a date that does not exist, or a range the wrong way round, is a 400.
- The MCP server (0.8.0) takes the same filters on `list_deals` and `list_tasks`. The `taamul-sales` plugin's **daily-briefing** asks only for the deals closing in its window and the tasks due by the end of today, instead of paging through all of them.
- No migration, no new scope.

### Changed: setting a member's password signs them out everywhere

- When an owner or admin sets a member's password (Settings → Members), every session that login has is ended: each browser and device has to sign in again with the new password. Deactivating a member whose login no other workspace opens ends their sessions too, so reactivating them later does not bring old sessions back.
- A page already open keeps working until its sign-in token expires (an hour by default); it cannot renew it.
- **Migration required:** apply `supabase/migrations/399_end_member_sessions.sql`. It needs the role that runs it to be able to delete from `auth.sessions` and `auth.refresh_tokens` (a Supabase project's `postgres` can); where it cannot, it prints a notice, and the reset or deactivation still works without ending the sessions (the server logs it).

### Fixed: the public API reads times strictly in the calls list and on tasks

- `GET /api/v1/calls` (`since`, `until`) and a task's `due_at` (`POST /api/v1/tasks`, `PATCH /api/v1/tasks/{id}`) now take only a full ISO 8601 date and time with its zone, as the conversation and contact filters already do.
- Before, a value such as `x+0400` was read as the year 400: a calls filter then listed everything, and a task was saved due in the year 400. A date that does not exist (30 February) rolled into March. Such values are now a 400 and nothing is saved.

### Added: an admin can clear a customer's opt-out

- Customer page → More (⋯) → **Clear opt-out** takes back a customer whose opt-out was recorded by mistake (by the AI bot, a STOP message or an API key). It shows only while the customer is opted out, to owners and admins only, and asks to confirm first.
- From then on the customer receives broadcasts and bot replies again, so do it only when the customer asked to be messaged again.
- No migration.

### Added: filters on the public API's conversation and contact lists

- `GET /api/v1/conversations` filters by `assigned_to` (a user id, or `none` for unassigned), `chat_tag_id` (or `none` for untagged), `chat_sub_tag_id`, `last_message_since` and `unread`.
- `GET /api/v1/contacts` filters by `opted_out`, `lead_source` and `created_since`.
- A filter value that is not valid is a 400, never an unfiltered list.
- The MCP server (0.7.0) takes the same filters on `list_conversations` and `list_contacts`. The `taamul-sales` plugin's **inbox-sweep** and **daily-briefing** ask only for chats with a message inside their lookback (and the user's own, when known) instead of paging through every open chat.
- No migration, no new scope.

### Added: record a customer's opt-out through the public API and the MCP server

- `POST /api/v1/contacts/{id}/opt-out` (new scope `contacts:opt_out`) records that the customer asked not to be messaged, as the AI bot does.
  - From then on broadcasts leave them out, a single send is refused, and the `contact.opted_out` webhook fires.
  - One way only: no API clears an opt-out. Taking a customer back stays an admin's decision in the app. A repeat is safe.
- The MCP server (0.6.0) gains `record_opt_out`. The `taamul-sales` plugin's **inbox-sweep** spots a customer who clearly asks to stop, quotes their words, and records the opt-out when you agree. Scheduled runs only report it.
- No migration. Grant `contacts:opt_out` to the key in Settings → Integrations → API keys.

### Tooling: rehearse migrations on a copy before applying them

No migration. The "Apply migrations" Action has a new **rehearse** mode,
and **apply** now runs it first: the live database's structure (no
customer rows) is copied into a throwaway Supabase in Docker on the
runner, the range (plus any `reapply` numbers) is applied there and the
chosen verify files run against it; the live database is touched only
if that passes. `docs/docker.md`.

### Added: missed calls in the sales plugin's daily briefing

- With a key that has `calls:read`, **daily-briefing** shows the calls nobody answered since the previous working day: who called, how often, and whether each was called back, answered on WhatsApp, or is still waiting, with the open missed-call task's holder.
- It offers a call back or a short WhatsApp message for the ones still waiting, sent only when you ask. It never reads call transcripts.

### Added: phone calls and call transcripts through the public API and the MCP server (**Migration required: 398**)

- `GET /api/v1/calls` and `GET /api/v1/calls/{id}` (new scope `calls:read`) list your calls with customers: direction, missed or answered, the agent, the outcome they picked, times, and the customer, chat and deal.
  - Never the recording, the agent's call note, calls between colleagues or erased calls.
- `POST /api/v1/calls/{id}/transcript` (new scope `calls:transcripts`) reads a call's transcript, exactly as the app opens one.
  - Each read is first written to the call access log, naming the member who created the key and the key itself.
  - It is refused when the recording can no longer be opened (held, erased, past retention).
  - A key reads transcripts only while its creator is an active owner, admin or call reviewer.
- The MCP server (0.5.0) gains `list_calls`, `get_call` and `get_call_transcript`. The `taamul-sales` plugin's **call-summary** works from a Taamul phone call: it finds the call and reads that one transcript.
- Self-hosting: apply `supabase/migrations/398_call_access_api_key.sql` (adds `call_access_log.api_key_id`; re-runnable). Grant the new scopes to a key in Settings → Integrations → API keys.

### Added: chat tags through the public API and the MCP server

- `GET /api/v1/chat-tags` (scope `conversations:read`) lists the workspace's chat tags with their sub-tags and each tag's "when does this tag apply" hint.
- `PUT /api/v1/conversations/{id}/chat-tag` (new scope `conversations:tag`) sets or clears a chat's tag and sub-tag, as an agent does from the chat header.
  - A change runs your chat tag automations, which may message the customer, exactly as in the app.
  - `expected_chat_tag_id` refuses the change (409) if someone retagged the chat meanwhile.
- The MCP server (0.4.0) gains `list_chat_tags` and `set_chat_tag`. The `taamul-sales` plugin's **inbox-sweep** suggests a tag where one of your tags clearly fits a chat, and tags the chats you pick.
- No migration. Grant `conversations:tag` to the key in Settings → Integrations → API keys.

### Added: complete and change follow-up tasks through the public API and the MCP server

- `GET /api/v1/tasks/{id}` reads one task. `PATCH /api/v1/tasks/{id}` (scope `tasks:write`) marks it done, cancels or reopens it, or changes its title, note, due time or assignee.
  - Only the fields given change. A task's contact, chat, deal and kind never change.
  - `if_updated_at` refuses the change (409) if someone changed the task meanwhile.
  - A new assignee must be an active agent, team leader, admin or owner, and gets the usual notification.
- The MCP server (0.3.0) gains `get_task` and `update_task`. The `taamul-sales` plugin's **log-activity** skill offers to mark an open task done when the call or chat you log answers it, on your go-ahead.
- No migration. Keys that already have `tasks:write` can use it.

### Changed: chat tests are not started while the knowledge search is failing

- **Run chat tests** now tries the knowledge search first. When it is failing (for example the embeddings key is refused or out of credit) and the workspace answers only from its knowledge (strict grounding or a minimum match score), the run is refused with a message that says where to fix it, and nothing is queued or counted against the daily limit. Before, such a run played all its tests, every one ended in the same hand-over, and each was still graded by the large model.

### Changed: the bot always hands STOP and unsubscribe to a person

- When a customer's message is only an opt-out word (STOP, unsubscribe, إلغاء, إيقاف), a chat the bot answers now always goes to a person, whether or not the model ended its reply with the hand-off marker. Before, a small model that left the marker off kept the chat and would have answered the next message.
- The customer gets the bot's own closing line and nothing else. When there is no such line (the model wrote none, the provider failed, the reply cap or the account-wide rate limit is reached, a safety check held it, an escalation keyword or an ID or card number came in the same message, or the mode is approved answers only) nothing is sent: the hand-off message, the message for complaints and threats and the sensitive-data warning no longer go to someone who asked us to stop.
- The contact is marked opted out, so every broadcast skips them and the bot does not write to them again. Before, on the bot's chats only a TypeSafe opt-out decision marked a contact, and a STOP that arrived while the account-wide rate limit was spent was left unanswered and unmarked. The app has no control to clear the mark yet.
- No knowledge search runs for such a message. The chat tests and the playground make the same decision.
- Deal-room groups and the bot now read one list of opt-out words.

### Added: first and last calls in the Call report (**Migration required: 397**)

- The Call report (Calls → Call report) has a new section, **First and last calls**, which shows when each person starts and finishes work: their first call, their last call, when their calls ended, the time from first to finish and how many calls. Over a week, a month or custom days it shows each person's usual first and last call and a cell for every day.
- Every kind of call counts, calls between colleagues too. A call counts for whoever placed it and whoever answered it. A call that only rang somebody's phone does not count for them.
- The headings sort the list, and **Export times (CSV)** saves a line per person and day.
- Who sees whom is the report's own rule: owners, admins and call reviewers everyone, a team leader the teams they lead, everyone else themselves.
- Apply `supabase/migrations/397_call_work_times.sql`. Until it is applied the section says so and the rest of the report works as before.

### Changed: a chat test is graded again when the judge's answer can't be read

- When the judge model's answer holds no readable verdict, the test is graded once more before it counts as an error. A test that still can't be graded keeps the start of the judge's answer, so you can see what came back. No migration.

### Added: the knowledge-base embeddings key can be an OpenRouter key (**Migration required: 395**)

- The embeddings key now records whose key it is: OpenAI (as before) or OpenRouter. OpenRouter serves the same OpenAI model (`text-embedding-3-small`, 1536 dimensions), held to OpenAI and Azure, so knowledge already indexed stays searchable without a re-index.
- Texts embedded through OpenRouter are recorded in the AI transfer register under their own destination, `openrouter`. An OpenRouter key (`sk-or-…`) is never sent to OpenAI, and any other key never to OpenRouter.
- To switch: Settings → AI Agents → **Embeddings key**, choose **OpenRouter**, paste an `sk-or-v1-…` key, press **Test key**, then **Save**. Switching provider always needs a newly typed key: a key saved for one provider is never sent to the other. Documents that could not be embedded while the old key failed are kept for keyword search only: press **Reindex** on the knowledge base to embed them.
- The Arabic and Korean hint under the embeddings key no longer calls it an OpenAI key.
- AI voice (the voice library) and the conversion score still need an OpenAI key: they never use an OpenRouter embeddings key, and say an OpenAI key is needed.
- Apply `supabase/migrations/395_openrouter_embeddings.sql` after 390. It adds `ai_configs.embeddings_provider` (default `openai`, so every existing key keeps working) and widens the transfer register's destination list. Re-runnable.

### Added: complaints and threats get their own hand-over line (**Migration required: 396**)

- Settings → AI Agents → Auto-reply has a new **Message for complaints and threats**. When a customer's message contains an escalation keyword (complaint, police, lawyer, court, newspaper, and their Arabic forms), the chat still goes to a person at once, and the customer now gets this line instead of the general hand-off message. Every other hand-over keeps the hand-off message; empty keeps today's behaviour.
- The brain can manage it (`bot.escalation_message`), like the other bot texts. The chat tests and the playground send the same line.
- Self-hosting: apply `supabase/migrations/396_escalation_message.sql` before starting this build (the AI settings read the new column). It restates 384's `brain_sync_snapshot()` and `brain_apply_bundle()`: apply 384 and 396 in order, once, and re-run 396 after any re-run of 384.

### Changed: chat tests and the playground answer exactly as the live bot

- **Run the chat tests** (Settings → AI Agents → Brain) and the AI playground now make the same decisions as the live auto-reply, through the same code: the sensitive-data warning, model routing across the small, standard and large tiers (with the same escalation and retry rules), the knowledge gates (a failed knowledge search under strict grounding hands over, reason "error") and the partner-banks line in the prompt. Before, they always used the workspace's one model and skipped these steps, so a test could pass or fail differently from a real chat.
- Each chat-test result's note says which tier answered. Usage is counted under the model that made each call.
- When the knowledge search itself fails (most often a wrong embeddings key), the playground now says so ("Knowledge base search failed. Check the embeddings key in AI settings.") instead of showing an ordinary hand-over.
- Still not simulated: Jev's safety checks, "approved answers only" mode and real chat history. No migration.

### Added: Jev spots re-scans of a case's documents (**Migration required: 394**)

- Jev asks whether a new file is the same document as an earlier version, re-scanned. It checks files filed onto a case, which is where re-scans arrive, and uploads waiting to be sorted that name a case and a document. It compares with up to three earlier PDF versions of the same document, never with a file that has the same bytes.
- In mode On, the case's **Files** shows "Jev: v3 looks like a re-scan of v2" with its band. Whoever may change the case answers **It is a re-scan** or **It is not**, and those answers are what Jev's daily precision check measures for this question. Nothing is filed, removed or replaced.
- Off until Jev is switched on for the workspace and the case's bank is in Shadow or On. Set a Possible threshold for J9a-c first; Strong is only checked once people have answered.
- Apply `supabase/migrations/394_desk_judge_previous_files.sql` after 367 and 383. It is re-runnable and restates nothing.

### Added: groups from staff members' personal WhatsApp numbers (**Migration required: 388, 389**)

- WhatsApp groups that a staff member's personal number (OpenWA) is in now show on **Groups**, with a **Personal** badge. All personal numbers take part automatically.
- Who sees them: the number's owner, the owner's team leader(s), and owners/admins. The same people may reply in them.
- In the CRM they are **read + reply only**: adding or removing people, the invite link, the picture, managers, join requests, the name and description, leaving and deleting are hidden ("Personal number group: manage it on the phone.") and refused by the server.
- Each group's earlier text messages are imported once (up to 2,000 per group); files sent before the import show as a placeholder.
- Creating a group on a personal number is still not possible.
- Self-hosting: apply `supabase/migrations/388_personal_number_groups.sql`, then 389, in order, once (re-applying an earlier groups migration afterwards undoes part of 388; re-apply 388 after it). This build needs 388 before it starts: group reads select `personal_owner_id`.

### Added: DeepSeek as an AI provider (**Migration required: 390**)

- Settings → AI Agents → Assistant → Provider now offers **DeepSeek**, next to OpenAI and Anthropic. It is the cheapest choice: per 1M tokens, `deepseek-flash` (the default Small and Standard model) costs $0.30 in / $1.20 out at peak and half that off-peak, `deepseek-v4-pro` (the default Large model) $1.32 / $3.96 at peak; peak is 01:00–04:00 and 06:00–10:00 UTC, Monday to Friday (DeepSeek's prices, read 2026-12-04). The bot always uses its non-thinking mode.
- **DeepSeek processes and stores data in China.** The screen says so when it is picked: customer chats sent to the AI go there. The privacy transfer register logs it as its own destination.
- DeepSeek has no embeddings: knowledge-base meaning search still needs the separate OpenAI embeddings key (without one the bot searches by keywords), and text-to-speech and transcription still use an OpenAI key.
- Switching provider now also swaps a DeepSeek default model for the new provider's default.
- Switching provider now asks for the new provider's key: Test key and Save refuse to send a key saved for one provider to another (this could already happen between OpenAI and Anthropic).
- Self-hosting: apply `supabase/migrations/390_deepseek_provider.sql` before the new build.

### Added: reminders to reconnect your own WhatsApp (**Migration required: 391**)

- Staff who linked their own phone (Settings → Profile → My WhatsApp) and whose number has been disconnected for 30 minutes or more get a reminder at 10:00 and 15:00 workspace time (the team activity time zone, else Asia/Dubai) until it is connected again. Each is sent within 2 hours of that time, and only for a number that was already down then and has been down for 30 minutes or more: a bell notification and, where push is on, a push that opens Settings → Profile. Company numbers and numbers never linked are not reminded.
- Inside the CRM the reminder also opens a "Your WhatsApp is disconnected" card with the steps to link the phone again (WhatsApp → Settings → Linked devices → Link a device). **Reconnect now** goes to the My WhatsApp card; **Later** closes it. Either marks the reminder read, and so does linking the phone again. The card waits while you are on a call, and it never takes the keyboard from what you were typing.
- Self-hosting: apply `supabase/migrations/391_whatsapp_reconnect_reminders.sql` before the new build. If you re-run 308, re-run 391 after it.

### Fixed: the AI bot's hand-off message and retrieval threshold

- When the bot hands a chat to a person without writing its own closing line, the customer now gets the configured hand-off message instead of silence (the playground and the chat tests show the same); Settings → AI Agents keeps the retrieval threshold, hand-off message and escalation keywords editable while auto-reply is off, since the playground and the chat tests use them. No migration.

### Fixed: the sales plugin's Taamul connection

- The `taamul-sales` plugin started its Taamul server with `npx taamul-connect-mcp`, but that package was never published to npm, so the connection always failed. The plugin now carries the server as one file (`plugins/taamul-sales/server/taamul-connect-mcp.mjs`) and runs it with `node` (Node 22 or later, nothing to install).
- `docs/mcp.md` and the server README show the same file, or a build from `mcp-server/`, for other MCP clients. The server is now version 0.2.0.
- CI rebuilds the bundled file and fails when it differs from `mcp-server/src`.

### Added: the second brain knows when a fact was replaced (**Migration required: 392, 393**)

- A bank pin edit or a stage change now replaces the earlier version in the second brain instead of sitting beside it as an equal. Search shows the current version first, with older versions folded under **Older versions**, and finds the current version even when only the old wording matched your search.
- If you can see an older version but not the newer one (a bank pin a colleague changed), the older one shows **Replaced** and the date, never the newer text, so nobody acts on it as current.
- Case and bank summaries on the Brain tab leave replaced items out from their next rebuild. The inbox Assistant labels replaced excerpts and is told never to give them as current.
- **Mark outdated** and **Replace…** on each search result on `/brain` (agents and up): mark an item replaced, or write its newer version as a note in the same case, which then replaces it. Whoever marked it, or an owner or admin, can **Undo**.
- The inbox Assistant's **Remember** suggestion can replace an earlier fact about the chat's customer: the card shows the old fact struck through, and confirming saves the note in the same case and marks the old one replaced.
- Fixed: clearing a bank pin left its old text searchable, plus a bare "product_rules:"-style item. It is now stored as "<kind>: (cleared)" and replaces the old text.
- Pin versions and stage changes stored before this update are linked too (393), from the pin and stage records they came from; the case and bank summaries they feed are marked for a rebuild. Nothing is deleted, and forgetting the newest version makes the one before it current again.
- Self-hosting: apply `supabase/migrations/392_brain_supersedes.sql` **before** deploying the new build, which searches through its new `brain_search_candidates_v2`; without it, second-brain search fails. It adds two columns to `brain_items`, a `brain_item_replacements` table (hand marks) and new functions only, changes nothing in 194–196, and is re-runnable. Then apply `supabase/migrations/393_brain_supersedes_backfill.sql` straight away, which links the existing items once (re-running it changes nothing; it refuses, changing nothing, if 392 is missing). Afterwards an owner or admin can press **Rebuild summaries** on a case's Brain tab to refresh the marked summaries.

### Added: conversion chance for a chat (**Migration required: 387**)

- In the inbox's side panel, under the customer insights, agents and up can **Check conversion chance**: a sales model (DeepMost, MIT) reads the chat and estimates how likely the customer is to go through, then Taamul adjusts the estimate with what it knows of the customer's progress. The card shows the chance with its band (Low, Medium, High), the model's own estimate beside the adjusted one, every adjustment that applied ("Documents received +10", "No reply for 16 days −15", "Submitted to a bank: at least 50%"), a turn-by-turn line, who checked and when, and earlier checks. It is an estimate, and the card says so.
- Nothing runs on its own: a check happens only when someone asks. Off until an owner or admin switches it on in Settings → Smart insights → **Conversion chance**, which also shows whether the model server and an OpenAI key are there.
- The model runs on your own server (`scripts/conversion-server`, CPU, Docker) on the workspace's OpenAI key. The chat's last 60 turns are sent with identifiers masked; Arabic turns are translated into English first with the inbox's Translate (saved translations are reused). Each check goes through the AI transfer register (purpose `conversion_score`) and counts against the daily AI spend cap. Personal chats and HR chats are never scored.
- Scores keep numbers and codes only, never message text; they are visible to whoever can see the chat, and are exported and erased with the customer. A score that a bank case moved (approved, submitted, declined, withdrawn) is shown only to people who can open that case.
- Self-hosting: apply `supabase/migrations/387_conversion_chance.sql` (re-runnable). Build and run the sidecar (its README; the image is marked unverified: it was not built where it was written), then set `CONVERSION_SERVER_URL` (use `https://` across hosts; plain http only to a private address) and `CONVERSION_SERVER_TOKEN`. The image build needs the model pinned: `MODEL_REVISION` and `MODEL_SHA256` (the README says how to get them). Guide: `docs/conversion-chance.md`.

### Added: assign chats through the public API and the MCP server

- `POST /api/v1/conversations/{id}/assign` (new scope `conversations:assign`) hands a chat to an active agent, team leader, admin or owner, or releases it.
  - It works like the inbox's Assign menu: the assignee is notified, the AI bot stands down, and the contact's owner follows the chat.
  - `expected_assigned_to` refuses the change (409) if someone reassigned the chat meanwhile.
- The MCP server gains `assign_conversation`. The `taamul-sales` plugin's lead routing can now hand a chat to its owner on your go-ahead, instead of leaving you a note.
- Chat notes stay out of the public API, as before.
- No migration. Grant `conversations:assign` to the key in Settings → Integrations → API keys.

### Added: reading the text of customer documents (**Migration required: 386**)

- Settings → Cases has a **Reading customer documents** card (owners and admins change it; everyone sees it). Off until switched on. When on, every new document or photo a customer sends (PDFs and pictures) is read: a PDF's own text, else OCR on your server (Tesseract, English and Arabic).
- Jev judges whether the text is readable and what kind of document it is (Emirates ID, passport, trade licence, bank statement, residence visa); the details each kind needs (ID number, name, expiry, IBAN, …) are found by fixed rules. Without Jev the text is kept as **Read, not checked** and nothing more is tried.
- Two further steps, each off until switched on, run only when Jev says the text is unclear: **AI vision** (the picture goes to your own AI provider, through the AI transfer register and the daily AI spend cap) and **enhancement** (your own self-hosted Kandinsky ImageSR server makes a sharper copy; never the public demo). Text read from a sharper copy is shown as **Needs checking** until an agent compares it with the original and confirms it, correcting it if needed. A document that stays unreadable says **Ask the customer for a clearer copy**. The original file is never changed.
- On the customer page, each document shows its reading: a status badge, the text, the details found and missing, how it was read and the sharper copy beside the original. Owners and admins can read a document again, or read an older one.
- Scanned PDFs are not read yet (no page renderer); they show **Not read** with the reason.
- Self-hosting: apply `supabase/migrations/386_doc_reading.sql` (re-runnable). Optional environment: `TESSERACT_LANG_PATH` (your own `eng`/`ara` language data; otherwise the copy shipped with the app is used, so no internet route is needed), `TESSERACT_CACHE_PATH`, and `IMAGE_SR_URL` + `IMAGE_SR_TOKEN` for the enhancement server (`scripts/image-sr-server`, marked unverified: it needs a GPU and was not run here). Guide: `docs/doc-reading.md`.

### Added: list message templates through the public API and the MCP server

- `GET /api/v1/templates` (new scope `templates:read`) lists the workspace's templates, one per name and language. Each comes with its body, header, footer and buttons, and its variables in the order a send fills them.
  - By the same rules the inbox composer uses, each template says whether the Meta number can send it now, or why not: in review, paused, or not approved.
- The MCP server gains `list_templates`. The `taamul-sales` plugin now picks an approved template itself when a chat is outside the 24-hour window, instead of asking you for its name, language and variables.
- No migration. Grant `templates:read` to the key in Settings → Integrations → API keys.

### Added: Jev's line on the case desk Overview

- Under the Overview table, team leaders and up see the banks Jev is on and in shadow for. Beside them is its Strong precision over the last 7 days: of the Strong answers a sorter has since decided, how many matched. The workspace's target is shown with it, in green at or above the target and amber below.
- Owners and admins get **Turn off**, which switches Jev off for the workspace and keeps the target. Switch it back on in Settings → Case desk.
- No migration: it reads what migration 367 already stores.

### Added: create deals through the public API and the MCP server (**Migration required: 385**)

- `POST /api/v1/deals` (scope `deals:write`) opens a deal.
  - The pipeline may be left out when the workspace has one, and the stage defaults to the first.
  - A deal about a chat takes the chat's customer and agent.
  - An `Idempotency-Key` means a retry never opens a second deal.
  - The stage, the links and the owner are checked as the app checks them.
- The MCP server gains `create_deal` (writes on). The `taamul-sales` plugin now opens deals itself, after showing you what it will create, instead of giving you a checklist.
- Fixed: a task created through the API could be assigned to a deactivated member. A task about a chat whose agent has left now stays unassigned.
- Apply `supabase/migrations/385_deal_api_ref.sql`. It adds `deals.api_ref` and a guard so only the API sets it, and it is re-runnable.

### Added: Brain sync, the bot's content from the brain repository (**Migration required: 384**)

- Settings → AI Agents has a **Brain** tab for owners and admins of allowed workspaces. It shows where the content comes from (repository, branch, commit, last check), a preview of every change, and **Apply**. History keeps the last 50 applies; **Roll back** re-applies an older one. If the workspace drifts from the applied version (someone edited the prompt or deleted a brain document), the tab says so and **Re-apply** repairs it.
- The brain manages the bot's system prompt, strict grounding, hand-off message, escalation keywords, sensitive-data reply, partner banks, its knowledge documents and its approved answers. The CRM keeps auto-reply on/off, which numbers answer, the answer mode and Jev's safety checks. Things the brain manages show a **From the Brain** badge or a **Managed by the brain** notice; a hand edit is replaced at the next apply. Documents you upload are never touched.
- **Chat tests**: run the applied bundle's tests (today 100) through the bot's own reply path, graded by a judge model. Nothing is sent on WhatsApp. One run at a time, 10 a day. Their cost shows in AI usage as **Chat tests**.
- Self-hosting: apply `supabase/migrations/384_brain_sync.sql` before the new build; the old build runs on it. Set `BRAIN_BUNDLE_DIR` (normally `/var/lib/wacrm-brain`) and `BRAIN_ACCOUNT_IDS` (workspace ids, comma-separated); with either empty the feature is off. Enable `wacrm-brain-mirror.timer`, which copies the verified bundle every 5 minutes. Guide: `docs/brain-sync.md`.

### Changed: Taamul Connect is Taamul's own project

- The repository no longer points at the open-source template it started from: a new README with today's features, a contributing guide for Taamul's team, issue and pull-request templates, the security and conduct contacts, the MCP server's listing and the package metadata are Taamul's. `LICENSE` keeps the original MIT notice next to Taamul's, as the license requires.
- Invitations: when the app cannot tell its own address (no `NEXT_PUBLIC_SITE_URL` and no usable host), creating an invite link is refused, instead of falling back to the old project's website. No migration.

### Changed: received files up to 100 MB are kept (**Migration required: 379**)

- A WhatsApp file someone sends you (in a chat, a WhatsApp group or a submission group) is now kept in the workspace's own storage up to 100 MB, not 16 MB. Larger files used to stay only on the gateway's link and stopped opening after about 30 days. What you send keeps WhatsApp's own limits per kind.
- Phone-linked (OpenWA) numbers: the gateway itself hands over files up to 50 MB by default (`MEDIA_DOWNLOAD_MAX_BYTES`).
- Self-hosting: apply `supabase/migrations/379_chat_media_100mb.sql`, and raise Storage's own `FILE_SIZE_LIMIT` to at least `104857600` (the Supabase docker default is 50 MB), then recreate the storage container. 023 and 039 set the old 16 MB limit: apply in order, once (re-apply 379 after them).

### Fixed: file recovery on personal chats with many files

- A personal chat whose newest messages hold many files could time out three times while its files were being fetched back, and got none. Each retry now asks for fewer messages (100, 100, 40, then 15), so even those chats get their newest files; chats given up on before this get one more try. No migration.

### Changed: HR staff see only HR templates

- Members of the HR department now see and send only templates whose name starts with `hr_`; everyone else never sees those, and owners and admins see every template. A send outside this rule is refused before anything goes out. No migration.

### Fixed: files in personal-number chats, WhatsApp groups and submission groups (**Migration required: 378**)

- Personal WhatsApp numbers: a photo, video, document, voice note or sticker the person sends from their own phone now shows as the file in their chat, not as "[voice note]" or "[document]". The chat history imported when the number was scanned gets the files of the newest 100 messages of each chat, fetched in the background; older files stay as labels, because WhatsApp Web hands out recent files only. A disconnected number gets its files once it is connected again.
- WhatsApp groups: sending a photo, video, document or voice note from the group chat no longer fails ("media.url must be an upload of this workspace"), and a file received in a group is kept in the workspace's own storage instead of only the gateway's link, which stops working after about 30 days. Both failed on any install whose Supabase address has a path, such as `https://<host>/supabase`.
- Submission groups: a file received in a group is copied into the workspace's own storage as it arrives, so it keeps opening after the gateway's 30 days.
- Files received before this update: run `npx tsx scripts/repair-group-media.ts` (a dry run) and then with `--apply` on the host, soon: it copies the WhatsApp-group and submission-group files that still point at the gateway's link, while the gateway still has them. Needs 378.

### Added: "WhatsApp disconnected" in the top bar

- A person whose own WhatsApp (a personal number) is no longer linked sees a red "WhatsApp disconnected" pill in the top bar on every screen, with a pulsing dot and a short nudge every few seconds (still for people who turned animations off). Clicking it opens the QR code to scan again; it goes away once the phone is linked. People without a personal number never see it. No migration.

### Changed: no outreach limits on personal numbers

- A chat on a staff member's own WhatsApp no longer shows the outreach limits or "the next message will be blocked until they reply". Those restrictions are for company numbers only, and the server never applied them to personal numbers.
- Self-hosting: OpenWA's own send pacing (`SEND_PACING_ENABLED`) covers every number on the gateway and counts from the scan, so a freshly scanned personal number could send only 20 messages on its first day. With personal numbers, turn it off; company numbers stay protected by the Team activity restrictions. See `docs/openwa.md`.

### Added: HR-only templates

- A WhatsApp template whose name starts with `hr_` is offered only to members of the HR department, owners and admins (the template picker in the inbox and on the contact page, and deal rooms). A send of one by anyone else is refused ("This template is for the HR team only."). Settings → Templates still lists every template for admins; the public API (`/api/v1`), which acts for a key rather than a person, is unchanged. No migration.

### Added: database support for repairing expired chat files (**Migration required: 378**)

- Submission groups: a file a customer sent into a group is stored with WhatsApp gateway's link, which stops working after about 30 days. A repair can now point the message at a copy in the `chat-media` bucket: only the file's link changes, only to a `chat-media` address in the workspace's own folder, and only if the message still has the link the repair read.
- Personal history import: each imported chat keeps the state of its file recovery (status, attempts, files recovered and the chat it was imported into).
- Personal history import queue: a number with chat text still to import goes before one that is only fetching files, so a newly scanned number never waits behind an older one.
- Apply `supabase/migrations/378_chat_media_repair.sql` after 377. It restates 267's submission group message guard and 191's import queue claim: apply in order, once (re-apply 378 after re-applying 267 or 191).

### Security: a customer's attachment opens only for people who can see its chat

Until now any staff member of a workspace could open any customer
attachment (passport scans, trade licences, statements) if they had its
link, even from a chat they are not allowed to see. Now a customer's file,
voice note or contact picture opens only for someone who can see a chat,
customer document, group message or contact that uses it, or who uploaded
it. The case desk, case-file downloads, a case's conversation tab and an
ended submission group's archive keep working for the people those
screens admit: their links carry a 15-minute pass for that person.
If something legitimate stops opening, set `CHAT_MEDIA_ACCESS=workspace`
and restart to go back to the earlier rule, and tell us what it was (the
log says `[media] per-chat check refused a …/ file`).

**Migration required: 382** (`382_chat_media_per_chat.sql`, after 381).
Either order is safe: until 382 is applied the app keeps the earlier rule
(any staff member of the workspace) and logs `[media] per-chat check
failed: PGRST202` (or `42883`); any other failed check refuses the file and
logs its error code. Apply it with `psql -f` in autocommit (as
`scripts/apply-migrations.sh` does): it builds an index on `messages`
without blocking the inbox, and refuses to finish if an interrupted earlier
run left that index INVALID (it says how to drop it and apply again).

### Added: change deals through the public API and the MCP server

- `PATCH /api/v1/deals/{id}` (new scope `deals:write`) changes the fields given: title, status (open / won / lost), stage (or pipeline and stage), value, currency, expected close date, notes and owner.
  - It checks what the app checks for a person: the stage must belong to the deal's pipeline, and the owner must be staff of the workspace.
  - `if_updated_at` refuses the write (409) if someone changed the deal meanwhile.
- The MCP server gains `update_deal` when writes are on. The `taamul-sales` plugin uses it to apply a stage, amount, close-date or owner change after showing you the before and after, instead of handing you a checklist.
- No migration. Grant `deals:write` to the key in Settings → Integrations → API keys.

### Added: pipelines, deals and tasks in the public API and the MCP server (**Migration required: 381**)

- New read endpoints with the `deals:read` scope:
  - `GET /api/v1/pipelines`: pipelines with their stages in order.
  - `GET /api/v1/deals`: filter by status, pipeline, stage, contact or owner.
  - `GET /api/v1/deals/{id}`.
  - Each deal names its stage and its owner.
- Tasks:
  - `GET /api/v1/tasks` (scope `tasks:read`).
  - `POST /api/v1/tasks` (scope `tasks:write`) creates a follow-up task. It defaults to the chat's assigned agent and contact, and notifies the assignee. An `Idempotency-Key` means a retry never creates a second task.
- The MCP server (`taamul-connect-mcp`) gains `list_pipelines`, `list_deals`, `get_deal` and `list_tasks`, plus `create_task` when writes are on. The `taamul-sales` plugin uses them, so deals, forecasts and follow-ups work on Taamul without another CRM.
- Apply `supabase/migrations/381_task_source_api.sql`. It allows the task source `api` and is re-runnable. Grant the new scopes to an API key in Settings → Integrations → API keys.

### Fixed: Jev's bands in the sorting queue follow the current thresholds (**Migration required: 383**)

- When the daily precision check switched a question's Strong band off,
  uploads already waiting in the sorting queue kept showing "Strong"
  until someone sorted them, and a threshold changed in Settings → Case
  desk left older answers at their old band. The band shown is now the
  one the answer earns under the thresholds as they are now: a demoted
  Strong answer reads Possible, or is not shown. An answer that earned no
  band when Jev gave it is still never shown.
- Self-hosters: apply `383_desk_judgments_band_now.sql` after 373, as a
  superuser or BYPASSRLS role. It restates 373's read: apply in order,
  once (re-running 373 afterwards brings the stored band back; re-run
  383 after it).

### Added: a WhatsApp-first sales plugin for Claude (`plugins/taamul-sales`)

- A Claude Code / Cowork plugin with 36 sales skills: call prep and follow-up, WhatsApp inbox sweep, outreach, deal and pipeline reviews, forecast, renewals and more. It is adapted from Anthropic's sales plugin (Apache-2.0) so that every customer email is a WhatsApp message through Taamul Connect's MCP server.
- The skills respect the 24-hour window (an approved template outside it), never message an opted-out or do-not-contact customer, keep messages short and in the customer's language (including Arabizi), and send only when you ask.
- Install with `claude plugin marketplace add bhoopal66/whatsapp_crm` and `claude plugin install taamul-sales@taamul`, then set `TAAMUL_BASE_URL` and `TAAMUL_API_KEY` (and `TAAMUL_ENABLE_WRITES=true` to send). See `plugins/taamul-sales/README.md`. No migration.

### Added: "Gone quiet" on My worklist (**Migration required: 380**)

- My worklist has a new **Gone quiet** section under the waiting customers. It lists the chats where we wrote last and the customer has not replied for two days to a month, most recent first, with who holds each one and whether the customer ever replied. Customers who opted out or are marked do not contact are never listed, nor closed or personal chats. Agents see their own chats and unassigned ones; team leaders and up can filter by person or team, as for the waiting customers.
- Clicking a row opens the chat with the Assistant already drafting a message that restarts it (**Reply or restart**). You read, edit and send it; nothing is sent for you. If the Assistant is off, the chat simply opens.
- Apply `supabase/migrations/380_worklist_quiet_chats.sql` (one new function, re-runnable). Without it the section stays hidden.

### Added: "Reply or restart" in the inbox Assistant

- The inbox Assistant panel has a new **Reply or restart** button. It reads the chat and tells you where it stands: when the customer is waiting, it drafts the answer; when the chat has gone quiet (we wrote last and the customer has not replied for two days or more), it drafts a short, friendly message that picks up what was last discussed and asks one easy question. When we wrote recently it suggests waiting, with **Suggest one anyway**. If the customer said no or asked not to be contacted, it suggests nothing. On Meta, once the 24-hour window is closed, it points you to the templates instead of the reply box. Nothing is sent: the text goes to the reply box for you to edit and send.

### Added: invite a whole team when scheduling

- Meetings (schedule or edit a meeting) and Calendar (new or edited event) have an "Add a whole team" option next to the people search. It lists your workspace's teams; choosing one invites the team's leader and members in one step. People already invited, deactivated members and the host or organiser are skipped, and a meeting or event never goes past 100 invitees (the option says how many were left out).
- No migration.

### Added: customer documents on the NAS are named by their type

- The NAS copier now reads each new file on the server (no AI, nothing leaves it) and puts the document's type in the file name: Trade licence, Emirates ID, Passport, Residence visa, Bank statement, VAT certificate, Corporate tax certificate, Memorandum of association, Power of attorney, Ejari or No objection certificate. For example `2026-11-30 1432 Trade licence.pdf`, `2026-11-30 1433 Passport - Ahmed passport.pdf`, `2026-11-30 1433 Emirates ID - front.jpg`, `2026-11-30 1436 Bank statement - Oct 2026.pdf`. A generic camera or scanner name (IMG_..., "WhatsApp Image ...") is left out after the type.
- When the type is not clear, or a file holds several documents, or it is not a PDF, JPEG or PNG, the file keeps the name it had before. Reading a file never blocks or fails a save. Only files saved from now on are named this way; files already on the NAS are not renamed.
- Self-hosting: no migration. On the host that runs `wacrm-customer-docs`, install `sudo apt install poppler-utils tesseract-ocr tesseract-ocr-ara`, re-copy `scripts/systemd/wacrm-customer-docs.service` (it now caps memory with `MemoryMax=2G` and sets `OOMPolicy=continue`, so an out-of-memory kill of an OCR child no longer stops the service), run `sudo systemctl daemon-reload` and restart the service. Without the tools names stay as before. `CUSTOMER_DOCS_DETECT=off` turns it off; `CUSTOMER_DOCS_OCR_LANGS` (default `eng+ara`) sets the OCR languages. See `docs/customer-documents.md`.

### Fixed: a retried group file shows why it was not filed (**Migration required: 375**)

- Case desk: when an automatic retry of a group file that had failed found a real reason it cannot be filed (the sender's number is not saved, there is no copy of the file, the file type is not accepted, or the desk refused it), the Group wall kept showing a generic failure and the file was retried for nothing. The wall now shows that reason and the retries stop; a refusal gets the same group reply a first-time refusal gets. Apply `supabase/migrations/375_group_intake_failed_gives_way.sql` after 372 (restates 355's `desk_group_intake_record`: apply in order, once).

### Fixed: the call Assistant no longer logs a transcript read when there is none

- Asking the call Assistant about a call whose transcript was still working, had failed or did not exist wrote a "transcript" entry in the call access log although nothing was read. It now logs a read only when there is text, as opening the transcript does.

### Fixed: call transcription no longer stalls after 50 recordings

- With call transcripts switched on, the worker looked only at the 50 oldest recordings of the last 14 days, including ones already transcribed or given up on, so a workspace with more than about 50 recordings in two weeks stopped transcribing new calls. Finished and given-up recordings are now left out, and a run pages past recordings playback refuses (held, no announcement, a bank number), checking at most 500 a run. Still one transcription per run, oldest first.
- Failed transcripts waiting for a retry could also stall the worker: 50 whose recording had been erased, had aged past the 14 days, or could not be played kept the front of the retry list for good. Those whose recording is erased or too old are now given up on; one that cannot be played is checked again an hour later, behind newer failures, and a new recording that cannot be played is no longer re-checked by every run. A held recording is still transcribed once it can be played.

### Fixed: time-based automations message a customer at most once a day

- A time-based automation could be set to run every hour (or every minute), and its messages are not covered by the daily sending limit or quiet hours, so it could message every customer at its chat tag again and again, day and night, putting a WhatsApp number at risk of a ban. A schedule now runs at most once a day: the minute and the hour must each be one number, the "Every hour" choice is gone from the builder, and such a schedule is refused when you save. One saved earlier is skipped (and noted in the server log) until it is changed.
- Closed chats are no longer included; only open and pending chats at the tag get the automation.
- A chat that this automation already ran for in the last 20 hours is skipped, so moving the time later on a day that already ran no longer messages the same customers twice.
- An unknown time zone is refused when you save, instead of quietly being read as Dubai time.

### Fixed: the case desk's Ready check no longer locks a case's build for good (**Migration required: 376**)

- With "Build the case file only when ready" on, a case whose files passed before the case file reviewer was switched on, or whose review was rejected, never got a new review, so every case file build was refused. Under Ready on the company's case desk page, **Request review** now asks the reviewer for a fresh draft, and the refusal message points there.
- A review approved after a newer file passed no longer counts as the sign-off: only a review made after the newest file covers it (the Ready check shows "Sign-off is older than a newer file" and offers Request review).
- Apply `supabase/migrations/376_ready_gate_signoff.sql` after 366, as a superuser or BYPASSRLS role; it restates 366's Ready rule, so apply in order, once.

### Fixed: interview reminders after a time moves back, and unconfirmed digests count toward the daily cap (**Migration required: 377**)

- HR: moving a candidate's interview to a new time and then back to the original one left the candidate with no reminder, because the original time's reminder had been cancelled by the first move and was never queued again. It is now queued again (once). A reminder already sent, or cancelled for another reason such as an opt-out, is left as it is.
- Case desk: a reminder digest whose send timed out or hit a server error at the WhatsApp gateway was marked failed, so it did not count toward the shared limit of 3 automated messages a day to that customer even though it may have arrived. It is now marked unconfirmed: it counts toward the limit and is never sent again. A definite refusal is still marked failed.
- Apply `supabase/migrations/377_reminder_digest_fixes.sql` (restates 365's `hr_automsg_enqueue_interview_reminders` and 234's `desk_digest_mark`: apply in order, once). Until it is applied, an unconfirmed digest stays "sending" and the desk marks it unconfirmed after 10 minutes, as before.

### Fixed: note-taker refreshes no longer overlap

- The meeting note taker's background refresh (every 2 minutes) could start again while a slow run was still waiting on the Vexa server, repeating the same requests. A tick now skips while the previous run is still going.

### Fixed: setting an interview time no longer counts as moving the chat (**Migration required: 371**)

- HR: changing a recruitment chat's interview time was recorded like a stage move, so after many changes a real move could be refused with "This chat was moved many times in the last hour". Interview times now have their own limit (10 changes per chat and hour, since each new time can queue a reminder to the candidate) and no longer count toward the 20 moves. Both limits now show a plain message in the HR panel instead of "Something went wrong". Apply `supabase/migrations/371_hr_interview_rate.sql` (restates 336's limit: apply in order, once).

### Fixed: call transcription through OpenAI shows in AI usage (**Migration required: 369**)

When call transcripts are sent to OpenAI (`CALL_TRANSCRIBE_URL` set to
`https://api.openai.com`), each call is now recorded in AI usage as
*call_transcribe*, with its model and its cost from the audio length
(whisper-1 at $0.006 a minute; another model, including the gpt-4o
transcribe models, which report tokens rather than seconds, is counted at
$0), and Settings → AI usage shows the calls and their cost. A transcription OpenAI refused
is not billed and is not recorded. Your own speech-to-text service is
not an AI provider and is still not recorded.
**Migration required: 369** (`369_transcribe_usage.sql`, after 359;
apply in order, once): it adds the mode and an `ai_usage_log.cost_usd`
column.

### Added: Jev suggestions shown while sorting uploads

When a bank's Jev mode is **On** (Settings -> Case desk -> Jev
suggestions on uploads), the Sorting queue now shows, for the upload in
focus, how Jev reads it (what it is, which bank, which document, whether
it is legible ...) with a Strong or Possible badge. Only answers that
reached a threshold are shown; nothing appears in Shadow or Off. It is
advice only: nothing is filled in, filed or rejected for you. The same
settings card now lists each question's Strong / Possible thresholds,
editable by owners and admins.

**Migration required:** apply `373_desk_judgments_read.sql` (after 367).

### Fixed: number-protection decisions older than 90 days are deleted daily (**Migration required: 370**)

Apply `370_send_protection_retention.sql` as a superuser or BYPASSRLS
role, before the build. It restates 360's
`send_protection_decisions_append_only()`: apply in order, once.

- The send guard records one decision for every guarded send (each
  broadcast recipient, automation template, CSAT request, desk digest,
  HR automated message and call service details), in watch mode too,
  and nothing removed them. The automations cron now deletes decisions
  older than 90 days once a day, in batches, through
  `send_protection_decisions_purge`. The log stays append-only for
  everything else: no update, and no other delete.

### Fixed: a group file that could not be filed is retried automatically (**Migration required: 372**)

A file posted in a WhatsApp group linked to the Case desk whose
processing failed (storage, the database, the network) used to stay *not
filed* until WhatsApp happened to deliver it again. It is now retried
automatically up to three times within the hour (after 5, 15 and 40
minutes) through the normal path; one that still fails stays *not filed*
on the Group wall. A retry never sends the group a second reply. Apply
`supabase/migrations/372_group_intake_retry.sql`; files that failed
before it is applied are not retried.

### Added: the group wall

**Group wall** (under Conversations) shows up to 8 WhatsApp groups side
by side, live and read-only: reading it never marks a group read. For a
group linked to a bank, the column shows the bank, its primary and
second coordinator, *Filed today* and *To sort* (red with the oldest
wait once the queue alerts, or *No coordinator*), a word-and-colour tag
under each file saying what became of it (filed to a case, new case,
waiting to be sorted and why, duplicate, could not file, not filed), a
*wacrm replied* note where the desk answered, and a link to the bank's
sorting queue. Team leaders and up link a group to a bank from its
column and switch filing and replies on; replies stay off by default.
See "Group wall" in `docs/whatsapp-groups.md`. Uses migration 355 (below);
re-apply `355_desk_group_intake.sql` if you applied an earlier copy of
it, for `desk_group_link_for_group`.

### Added: WhatsApp groups linked to a bank for the case desk (database)

The groundwork for the CC group wall. Owners, admins and team leaders can
link a WhatsApp group they can see to one of the workspace's banks
(several groups may feed one bank), with file intake and, only with
intake, replies in the group switched on separately; a submission group
is never linked. Each file a staff member posts in a linked group will
record what became of it (filed, new case, queued, duplicate, refused,
sender not recognised, and so on) against the desk upload it became, so
a queued file reads as filed once a coordinator files it. The sender is
the one live staff member with that saved number; two people sharing a
number are nobody. The wall's per-group figures (files of the bank filed
today, the bank's sorting queue and the same 2 h / 4 h queue alerts as
the desk overview) read only groups the person can see. Files posted by
staff in a linked group with intake on now go through the desk like
their own WhatsApp uploads (PDF, JPEG or PNG; a Whapi number needs
inbound media mirroring on), and with replies on the desk answers each
file once in the group, within its 20-a-minute limit (see "Files posted
in linked WhatsApp groups" in `docs/case-desk.md`).

**Migration required: 355** (`355_desk_group_intake.sql`, after 348; needs 114, 232 and 299).

### Security: fixes from the 28 Nov security scan

- Only agents and up can upload, change or delete WhatsApp and flow media
  from the app; a viewer could upload before. The rule also holds if an
  older migration is re-run.
- Uploaded media is stored with a safe file type, whatever the browser
  claims.
- The phone system webhook answers 200 instead of 429 when flooded (over
  100 pushes a second); those pushes are dropped, not replayed.

**Migration required: 342** (`342_media_upload_role.sql`, after 083).

### Added: Arabizi (Arabic typed in Latin letters)

- Messages like "abi afta7 7sab tejari" or "shlonak, wayed zain" are now
  recognised as Arabic: **Translate** is offered on them, AI drafts and
  automatic replies read them as Gulf Arabic, and the knowledge-base
  search finds the right documents for the banking words in them
  (account, loan, salary, card, fees, statement, trade licence and
  more). Replies stay in clear English unless your AI instructions ask
  for Arabic. No migration.

### Added: sources under an AI draft

- An AI draft in the inbox now says which knowledge-base documents it
  was based on ("Based on: Pricing FAQ · ADCB checklist"), so you can
  check them before sending. Only documents you can open are named; the
  customer never sees it. No migration.

### Added: meeting note taker (open source, self-hosted)

**Migration required:** apply `359_meeting_notetaker.sql` (after 343;
apply in order, once: re-running 154, 202, 290 or 343 afterwards drops
'meeting_notes' from the AI usage log list again).

- **Meeting notes** in the sidebar: paste a Google Meet link and press
  **Send note taker**. A bot from your own [Vexa](https://github.com/Vexa-ai/vexa)
  server joins the meeting (admit it from the lobby) and transcribes it.
- When the meeting ends, the CRM's AI writes the notes: a summary, key
  points, decisions and action items with owners, with the transcript
  under them. **Stop note taker** ends it early; **Refresh** checks now.
- Settings → **Note taker** (owners and admins): the Vexa server address,
  its key (saved encrypted, never shown again), the bot's name and a
  connection test. Off until switched on.
- The person who sent the note taker sees their meetings; owners and admins
  see all. Notes written count under AI usage → Meeting notes.
- Set-up guide: `docs/notetaker.md`.

### Added: case desk Ready check and team-lead overview (**Migration required: 366**)

- Companies → Banks and documents now ends its merged checklist with a
  **Ready** row: per bank case, Ready, or what is missing (a document,
  one expiring before the bank's minimum, or the case review sign-off).
  Ready means every required document is accepted and valid long enough,
  and a person approved the case review after the newest file passed its
  checks (with the reviewer off, the documents alone decide).
- **Settings → Case desk → Build the case file only when ready** (owners
  and admins, **off by default**, needs the case file reviewer on): the
  case file of a desk case is then built only once it is ready.
- **Desk → Overview** (team leaders and up) adds each bank's primary /
  second coordinator, files waiting for checks (*To verify*), cases
  ready to build (*Ready*), and a *No second coordinator* status.
- **Jev suggestions on uploads, shadow first** (**Migration required:
  367**): Settings → Case desk, off by default; per bank Off / Shadow /
  On. In Shadow, Jev answers each upload waiting to be sorted and the
  answers are kept, unseen, beside the person's own choice, to measure
  how often it is right before anything is shown. No document text is
  stored with them; text sent to Jev has passport, Emirates ID and IBAN
  numbers and dates of birth masked. A daily check switches a question's
  Strong band off when it falls below the target (at least 20 decided
  answers in 7 days) and gives the desk lead a task.
- Self-hosters: apply `366_desk_ready_overview.sql` as a superuser or
  BYPASSRLS role, after 316. `182_case_file_builds.sql` carries the same
  build-gate body (behind a guard); re-applying it is safe and keeps the
  gate. Without 366 the Overview shows its old columns and nothing is
  gated. Then apply `367_desk_judgments.sql` the same way.

### Added: call summary and suggested follow-ups

- Under a call's transcript, **Summarise and suggest tasks** gives a
  short summary of the call and up to two follow-up tasks our side
  promised, each a card: **Create task** (on the customer's page and
  your worklist), **Edit** its title first, or **Dismiss**. Nothing is
  created until you confirm. Uses the workspace's Assistant (same switch
  and AI key); the transcript is masked before the AI sees it. No
  migration beyond 335.

### Added: call transcripts (**Migration required: 357**)

- Recorded calls can be turned into text: **Transcript** under a call's
  recording (customer page and Calls list) shows what was said, to
  anyone who may play that recording. Each read is logged like a play.
- Off until both: the operator runs a speech-to-text service of their
  own (any OpenAI-compatible transcription server, e.g. Whisper; see
  `docs/call-transcripts.md`) and sets `CALL_TRANSCRIBE_URL`, and an
  owner or admin switches it on in Settings > Phone system.
- A transcript is erased with its recording (retention period, a
  customer's erasure) and included in a customer's export.
- Apply `supabase/migrations/357_call_transcripts.sql`.

### Changed: "AI colleagues. Natural collaboration."

- The login page shows Taamul Connect's tagline under the logo, and the
  inbox and case Assistants and the Copilot introduce themselves as your
  AI colleague ("Nothing happens until you confirm"; the Copilot only
  reads and drafts).

### Added: Case brief on a case's Overview

- While the workspace's Assistant is on, a case's **Overview** tab has a
  **Case brief** card. **Write a brief** gives a short summary: where the
  case stands, what is holding it up, the next step and the risk. It uses
  the same facts as the Assistant (stage, documents, timers; never the
  chat, notes or the customer's name) and changes nothing. A brief is
  written only when you ask, and is not saved.

### Added: @mentions in group chats

- In a work group or a submission group, type **@** in the message box to
  pick a member from the group's list; the name goes into the message.
- The message goes out as a real WhatsApp mention, so that person is
  notified on their phone (Whapi numbers; on an OpenWA number the
  `@number` is sent as plain text).
- A mention in the chat shows as **@Name**, or the number when the person
  is not known.
- Submission groups keep no member list, so it is read live from WhatsApp
  the first time you type @. Your own number and members whose number
  WhatsApp hides are not offered. No migration.

### Changed: WhatsApp groups in two kinds in the sidebar

- One **WhatsApp groups** heading in the sidebar holds **Work groups** and
  **Submission groups**.
- Each row shows how many groups have unread messages, in brackets after
  its name, e.g. "Work groups (3)"; nothing is shown at 0.
- The Work groups page lists only work groups.
- The Submission groups number now counts groups, not messages.

No migration.

### Added: the Copilot (owners and admins)

- **Reports → Copilot**: ask about the workspace in plain words ("who has
  waited longest for a reply?", "which cases look stuck?") and get an
  answer from the CRM, with starter questions to begin. It is read-only:
  it never messages a customer or changes anything. It remembers each
  person's own working preferences and lessons between conversations,
  never customers' details.
- It runs as a separate service (`copilot/`, Node 24; eve + Anthropic +
  Supermemory) reading through the public API with a read-only key.
  Self-hosters: see `docs/copilot.md`; set `COPILOT_URL` and
  `COPILOT_JWT_SECRET` on the app. Without them the screen says the
  Copilot is not set up. No migration.
- Every Copilot message passes the workspace's AI transfer rule
  (Settings → Privacy) as purpose `copilot`.

### Added: edit a suggestion before you confirm it

- On an Assistant suggestion card (inbox and case page), **Edit** lets
  you change the wording of a suggested note, or a suggested task's
  title, then **Save and confirm**. The edited version is what runs; the
  original is set aside, and Reports → Agent activity marks the action
  "Edited before approval". Other suggestions (a tag, an assignment, a
  stage move) are confirmed or dismissed as they are.

### Added: the Assistant on the case page

- A case's header has an **Assistant** button (while the workspace's
  assistant is on): **Brief me** (where the case stands, what blocks it,
  the next step, the risk), a question about the case, and **Suggest
  next steps**: a stage move or an internal note, each a card that
  changes nothing until you confirm it. It reads only the case's facts
  (stage, documents, timers), never the chat, notes or the customer's
  name, and never messages the customer or closes a case.
- The assistant switch now reads "Assistant for this workspace": it
  covers chats and cases. Reports → Agent activity names the case actions.

### Added: agent activity and two new worklist signals

- **Reports → Agent activity** (owners and admins): every Assistant
  proposal and action in the workspace, one line each, showing who asked,
  what they decided (approved, declined, expired) and whether it ran, with
  totals for 7, 30 or 90 days. No message text is shown or kept.
- **My worklist** now lists a case when a **customer is waiting for a
  reply** or when **nothing has happened on it for 7 days**, so a missed
  follow-up or a stalled case is caught in time.

### Fixed: review fixes for migrations 256-299 (**Migration required: 368**)

Apply `368_review_fixes_2.sql` as a superuser or BYPASSRLS role, before
the build. It restates `member_handover` (266),
`response_escalation_sweep` (263), `chat_edit_message` (307), the
broadcast-draft privacy hooks (263), `describe_meta_failure` (292),
`kb_learn_record_draft` (318) and `privacy_retention_failed` (282):
apply in order, once.

- **Webhook endpoints are switched on only through the API.** A
  dashboard session can switch an endpoint off and nothing else; turning
  it on, or changing its URL or events, needs `/api/v1/webhooks` and a
  live key, as documented. `docs/security.md`, `docs/public-api.md`.
- **Handing over a leaver's contacts** now also moves their unassigned
  chats, so the new holder sees the conversations, not only the
  customers. Work is no longer handed to someone in a department with its
  own inbox (HR) from another department, unless they are an owner or
  admin.
- **Response-time bells:** a wait that had escalated rings "nobody is
  assigned" again if its assignee leaves.
- **Team chat:** editing a mention out of a message removes that
  person's bell. `docs/internal-chat.md`.
- **Privacy:** queued inbound webhooks are in a customer's export and
  erase, and a draft's CSV row is matched to a customer only when no
  other contact shares the number. `docs/privacy.md`.
- Meta failure reasons ignore stray tabs and newlines the same way in the
  app and the database; learned answers made only of white space are
  refused; deactivated owners no longer get the retention-failure bell.

### Changed: cleaner Cases screens

- **Cases list:** rows no longer repeat "No coordinator" and "No due
  date" on every case, and the Lead chip is dropped where the NEW- number
  already says the case has no submission. On a phone the line under the
  title no longer squeezes into a narrow column.
- **A case:** the page lines up with the list, the header shows priority
  only when it is high or urgent and the coordinator only when there is
  one, and on a phone the actions are one row that scrolls sideways.
  **Move stage** is the header's main button, and the Overview's **Next
  step** card carries its own button (Move stage, or Request missing
  documents when documents are what is missing). Memory and Audit sit in
  a card like the other tabs.
- **Tasks and Documents** no longer ask you to set a bank that is already
  set: they say the bank has no task templates or document checklist yet,
  and that an admin adds them in Settings → Cases.

### Changed: smoother screens from the UI audit

- **Chat actions** that fold behind the ⋮ button (every phone, and a
  laptop with the contact panel open) open as a list with each action's
  name, not a row of bare icons.
- **Inbox and Contacts:** for owners and admins the first tab is called
  **Company** (it has always shown the whole workspace for them); team
  leaders and agents keep **Mine**.
- **On a phone,** the Contacts filters share one line so the list starts on
  the first screen, and the Pipelines figures are one row that scrolls
  sideways.
- **Dropdowns** that used the browser's own style now look like the other
  fields, in dark mode too.
- The sidebar's foot fades out when the menu is longer than the screen;
  the inbox list's scrollbar shows only while you hover or scroll it.
- Compass and OpenDesk no longer tell staff to read developer docs when
  their lists are empty.

No migration.

### Added: case numbers that show new or submitted, and cases per team member

Every case now has a number. A new case (no submission yet) is
`NEW-26-00012`; when the submission arrives the same case becomes
`SUB-26-00012`, so the prefix tells you at a glance where it is and the
running number stays the same. The number shows on the Cases list and the
case page, and the search box finds it with either prefix. Existing cases
are numbered once, in the order they were opened. The desk number
(`TC-…`) and its caption codes are unchanged.

Team leaders and up get a **New cases by team member** card on the home
dashboard: for each person, cases opened and cases submitted today, in 7
days or in 30 days, and the open cases they hold now. A team leader sees
their own team; an admin sees everyone.

**Migration required: 356** (`356_case_ref_numbers.sql`, as a superuser or
BYPASSRLS role; it numbers the existing cases).

### Fixed: three inbox screen bugs

The Assistant panel's workspace switch turns on with one click (it used to
switch straight back off). In the chat list, the Assign button no longer
covers "Unassigned". In the contact panel, a deal's value reads like the
pipeline board ("$0", not "USD0") and its stage chip is readable in dark
mode. No migration.

### Health checks: shutdown drain and an SBOM

- **`/api/readyz` answers 503 once the server is shutting down**
  (`SIGTERM`/`SIGINT`), without asking the database. Next closes the
  server at the same moment, so only requests already open see it; it is
  not a drain window. Next still owns the exit. `docs/monitoring.md`.
- **CI keeps a CycloneDX SBOM** of the npm dependencies as the
  `sbom-cyclonedx` workflow artifact; it never fails the build.

- **Case desk: suggestion agreement (migration 358).** Each case
  suggestion shown on a tray document is recorded with what the sorter
  finally did (same case, different case, a case opened since, or
  dismissed), read from the tray item itself. Owners and admins read the
  last 7 days through `GET /api/desk/suggestion-agreement`, shown as a
  card in Settings, Case desk (share filed on the suggested case, and
  counts for same, different, new case and rejected). The
  suggestion stays advice only; recording is best-effort and never
  blocks filing or dismissing. **Migration required: 358.**

### Added: the gaps from the package releases 030-034

**Migration required:** apply `360` to `365` in order, as a superuser
or BYPASSRLS role (`scripts/apply-migrations.sh 360 365`). 361, 362, 363
and 365 restate earlier functions: apply in order, once. Apply them
before deploying this build.

- **Number protection can hold sends** (package 017b). Settings →
  WhatsApp → Number protection has an owner-only **Enforce** switch, off
  by default. While it is off every send goes ahead and each decision is
  only logged. When it is on, broadcasts, automation templates, HR
  automated messages, desk reminders, CSAT requests and call service
  details are checked first: an opted-out customer is never sent to, and
  a banned or restricted number, a paused template, a customer who
  ignored 3 marketing messages or whose messages failed twice in 30
  days, the daily marketing limit (Meta's tier, capped by the owner's
  daily count) and a daily marketing spend cap hold or skip the send.
  Replies typed by staff in the inbox are never held. Whapi and OpenWA
  numbers get the opt-out, no-reply, failure and spend checks only. The
  card shows the last 50 decisions. What to do if Meta restricts the
  number: `docs/runbook-meta-restriction.md`. **Migration required: 360.**
- **A daily AI spend cap** (in USD, on the same card). When it is set,
  an AI call that would go over it does not run and the feature reports
  AI as unavailable. Claude model prices are built in; any other model
  counts $0.001 a call.
- **WhatsApp service details after a phone call** (package 028; any
  customer, from Yeastar calls). Settings → Phone system: off by
  default; pick an approved utility template (customer name and service),
  the minimum talk time, inbound and outbound, and the service names by
  queue, dialled number or extension. It counts in the daily limit of 3
  automated messages, and opted-out customers never get it.
  **Migration required: 362** (apply in order, once).
- **The inbox Assistant can use the second brain**: it searches it to
  answer a question and can offer to save a note, which is saved only
  after you confirm. Only while the second brain is switched on. CRM
  memory still never goes to the AI.
- **HR**
  - Rules can have an Arabic task title, shown to Arabic users.
    **Migration required: 361** (apply in order, once).
  - A promotional HR template body is refused when it is saved, not
    only when it is sent. **Migration required: 363** (apply in order,
    once).
  - Recruitment chats take an interview time, and the interview reminder
    goes out within the 24 hours before it (template slot = the time in
    Dubai). **Migration required: 365** (apply in order, once).
  - An opt-out as a candidate's first message no longer opens a
    recruitment chat or sends "CV received".
  - AI drafts retry once after a short provider error (rate limit or a
    5xx).
  - Each department topic has its own colour, staff chats show the staff
    ring, and an empty staff inbox says so.
- **Applied migrations are recorded** (package 033a).
  `scripts/apply-migrations.sh` keeps a ledger of applied files with
  their hash, refuses a file that changed after it was applied (unless
  `ALLOW_DRIFT=1`), allows one run at a time, and `--status FROM TO`
  lists what is applied. The Apply migrations workflow's check shows the
  same. **Migration required: 364** (apply it through the script so the
  runs after it are recorded).
- **Case files are checked when read** (033b): a stored document whose
  fingerprint no longer matches is refused, and a bundle with one fails
  with `FILE_INTEGRITY`. Download links now last 5 minutes, the public
  API's case-file link included (`docs/public-api.md`).
- **OpenWA sends carry an idempotency key** (034a), so a retried send
  cannot reach the customer twice. `docs/openwa.md` now says to keep
  OpenWA's MCP server off, and spells out the ban risk.
- **API requests** (033d): every response carries an `X-Request-Id`;
  `/api` routes are rate-limited per person and per IP, per app
  instance, with no database call (webhooks, `/api/v1`, crons and health
  checks are exempt; `EDGE_API_LIMIT_PER_USER`, `EDGE_API_LIMIT_PER_IP`);
  `EDGE_REQUEST_LOG=1` writes one log line per API request without the
  query string, headers, tokens or bodies (`docs/security.md`).
- **Yeastar self-test**: `scripts/pbx-yeastar-selftest.mjs` sends signed
  sample call events to your app (`docs/yeastar.md`). Use a test number:
  the samples create real call records.

### Case desk: a friendlier upload

- **Upload in three plain steps** (what is it, which case, the file),
  with a one-line explanation under each kind, document-type chips for
  the common types, and a button that says what it will do ("Upload 1
  file to TC-26-04271-RAK", "Open a new case"). When an upload will
  wait in the sorting queue, the form says so beforehand; nothing new
  is required and filing is still the server's decision.
- **Results in plain words**, one card per upload, with a Copy code
  button for a new case and a link to fix a queued upload in My
  uploads. "Upload more" keeps the kind and bank. No migration.
- **My uploads, easier to scan.** A line at the top says how many
  files went up today and how many need your attention (waiting to be
  sorted or rejected); filter chips show their counts; a search box
  finds an upload by case number, company, file name or document type.
  Uploads are grouped under Today, Yesterday or the date, with the time
  (Dubai), and each card shows the case (or "No case yet"), the
  document type, the status as a word, why it waits in plain words, and
  one next step: Fix the details for a queued upload, Upload a new file
  for a rejected one (the Upload tab opens with the same kind and case
  filled in). No migration.
- **A friendlier sorting queue.** Two panes: the waiting items grouped
  by day (with the time, Dubai), and the item in focus ("Item 2 of 7")
  with why it waits in a plain sentence. The sorter chooses what it is
  from three buttons (none chosen to start), searches by case number or
  company name and picks the case from results that show its number,
  company and bank (never chosen for them, even when there is only
  one), and picks the document type from chips. **A company-name
  mismatch is now confirmed by typing the case number** (any case, in
  an amber box) instead of the word "confirm"; File stays disabled
  until it matches. Reject offers quick reasons (Wrong document, Not
  readable, Duplicate, Not for this bank, Other) that fill a reason you
  can still edit, and a reason is still required. After each action a
  confirmation line stays, the next item comes into focus, and an
  empty queue reads "All sorted". No migration.
- **Sorting queue keyboard shortcuts.** J / K move to the next /
  previous item, Enter files (only when File is enabled: every
  misfiling guard still applies), R opens Reject and N chooses New
  case. They never fire while you type in a field or with Ctrl, Cmd or
  Alt held; a hint line in the item pane lists them. While an action
  runs the item list is disabled, and an action that answers late no
  longer pulls you back if you have moved to another item; only the
  latest case search's results are shown. No migration.

### Closed: the open items from the 22 Nov release

- **Time-Based automations run.** Each one now names a chat tag and runs
  once per scheduled time for every chat at that tag (Dubai time unless
  set; a missed time is not made up; opted-out customers are skipped).
  Ones saved before this have no tag and keep saying "never runs" until
  one is picked. **Migration required: 344.**
- **A reply that fails after it was sent restarts the customer's wait**,
  from their first unanswered message. **Migration required: 345.**
- **One daily limit for automated messages**: HR messages, desk
  reminders and CSAT requests together send at most 3 a day to one
  customer. A CSAT request over the limit waits for the next day.
  **Migration required: 346** (apply in order, once).
- **Agents add, change and cancel their own leave** on the desk (My
  uploads tab). **Migration required: 347.**
- **Desk tray search** by the customer's name or number. **Migration
  required: 348** (apply in order, once).
- **Reactivating someone gives back their report access**; removing them
  from the workspace still ends it. **Migration required: 349** (apply in
  order, once).
- **Contacts: an "Unknown" lead-source filter.** **Migration required:
  350** (apply in order, once).
- **A deleted in-chat note disappears for everyone at once**, and its
  text is gone immediately. **Migration required: 351** (apply in order,
  once). Reload open tabs after deploying: an old tab cannot delete notes.
- **Owners and admins send to any active submission group** without being
  on its list (see its own entry). **Migration required: 352.**
- **Arabic and Korean screens show built-in stage names translated**
  ("New Lead", "Submitted"…); names your team typed or renamed, and
  exports, stay as stored. The translations still need a native reader.
- Live view: a team filter.
- Web-form refusals are counted on the monitoring page.
- Phones: a "Sort by" control in Contacts; the closed menu can no longer
  be reached with the Tab key. The home greeting is no longer a second
  page heading.

### Case desk leave and tray search; report access kept on deactivation

- **Agents add, change and cancel their own leave** on the desk (My
  uploads tab). **Migration required: 347** (`347_desk_own_leave.sql`,
  after 232).
- **Desk tray search** by the customer's name or number. **Migration
  required: 348** (`348_desk_tray_search.sql`, after 303; apply in order,
  once).
- **Reactivating someone gives back their report access**; removing them
  from the workspace still ends it. **Migration required: 349**
  (`349_report_access_reactivation.sql`, after 255 and 256; apply in
  order, once).
- **Contacts: an "Unknown" lead-source filter** finds contacts with no
  lead source recorded. **Migration required: 350**
  (`350_contacts_unknown_source.sql`, after 257 and 298; apply in order,
  once).
- **A deleted in-chat note disappears for everyone at once**, and its
  text is gone immediately. **Migration required: 351**
  (`351_note_tombstones.sql`, after 241 and 332; apply in order, once).
  Reload open tabs after deploying: an old tab cannot delete notes.

### Content-Security-Policy: a switch back to report-only

The page policy stays enforced. Should a deploy find a page it breaks,
`CSP_MODE=report-only` in the server's environment sends the same policy
as `Content-Security-Policy-Report-Only` after a restart, no rebuild; any
other value enforces, and there is no "off". A malformed nonce is never
put in the policy. `docs/security.md` › "Content-Security-Policy".

### Web form: allowed websites may be http:// as well as https://

Settings → Integrations → Web form → Allowed websites now takes
`http://host[:port]` too, for a website not yet on https or a local test
page (`http://localhost:3000`). Such a site can post the form and show it
in an iframe like an https one. Still refused: paths, credentials, other
schemes and wildcards.

**Migration required: 354** (`354_web_form_http_origins.sql`, after 249).
Apply it before this build: until it is applied, saving an http website
is refused by the database. Apply in order, once (re-running 249 after it
puts the https-only rule back).

### Web form: removing an allowed website stops its iframe at once

The list of websites that may show the hosted web form in an iframe is now
read on every load of the form instead of being kept for 30 seconds, so a
website removed from Allowed websites can no longer frame the form on its
next load.

### Compass marks the contacts it links as Compass leads

A Compass notification that names a synced Compass customer now sets that
CRM contact's lead source to Compass when it has none, as it already did
for contacts it created. A source someone already set is never changed.

### Security: an invitation link opens only by the link itself, for good

Since migration 321 the old way of opening an invitation by its stored
fingerprint (hash) was closed to signed-in people and visitors. It is now
closed to the server's own key as well, and re-applying an older
invitation migration no longer opens it again. Invitation links work
exactly as before; the app has used the new way since migration 287.

**Migration required: 353** (`353_invitation_hash_calls_closed.sql`, after
287 and 321). Safe to apply before or after this build.

### Customer attachments are private (chat-media)

Every WhatsApp attachment (customers' IDs, trade licences, bank statements),
the files staff send, contact pictures and voice notes sit in the `chat-media`
bucket, which was public: anyone who ever held a file's link could open it
without signing in, forever. It is private now. Nothing changes for staff:
the screens, the gateways, the public API, case files and the NAS copier
already read these files through the signed-in media route, short-lived
signed links or the service key.

A raw `…/storage/v1/object/public/chat-media/…` link handed out before this
release (copied from an old build, an old public API answer, a log) stops
opening. That is the point: it was a permanent key to a customer's file.
Stored rows are not rewritten; their URLs stay the files' names.

**Migration required: 341** (`341_chat_media_private.sql`). Apply it after
this build is live, not before an older build that still links the public
URL.

### Call recordings: jump anywhere, back and forward 10 seconds, more speeds

The recording player (customer page, Calls, team recordings) has a seek bar:
click or drag to any moment, or use the arrow keys (5 seconds), Home and End.
Back 10 s and forward 10 s buttons sit beside Play, and the speed menu offers
0.75x, 1x, 1.25x, 1.5x, 1.75x and 2x. Pausing for a long time and then
resuming or jumping elsewhere works: the player asks for a new link first.

### Owners and admins send to any active submission group

Owners and admins can send to any active submission group (the WhatsApp
group page and the case page's conversation tab) without being on its list;
their messages read "Name (Manager): …" (one label for owners and admins; on
the list, they keep their list label). The case page shows a message box only
to people who can actually send.

**Migration required: 352** (`352_sg_admin_send.sql`; apply after 173, once).

### Call report by hour, week and month, per person and team

The Call report (Calls → Call report) is new. A table of every employee with a
heat map: in each hour of a day, the calls they made and the minutes they
spoke, coloured by calls made, talk time, connected, incoming, missed or all
calls; totals, connect rate, first and last call beside it. Weekly (by day or
by hour, and the busiest times of the week), Monthly (by day or by week) and
Custom days up to 92, each compared with the period before. A view by team
with per-person averages, a team comparison, the most calls and talk time, who
needs attention, and a chart of calls and minutes. A click on a cell lists its
calls. Search, team filter, CSV export and printing. The old page is its
Analysis tab.

Owners, admins and call reviewers see everyone and every team, a team leader
their own people, anyone else themselves. A call counts in the hour it
started, its talk time in the hours it was spoken in.

**Migration required: 340** (`340_call_matrix.sql`).

### Fixed: "Scan again" shows a QR for a logged-out OpenWA number

"Scan again" now restarts a logged-out OpenWA number, so its QR appears (it
waited forever before).

### Fixed: a workspace alone gets the whole tick, and later series their reminders

A waiting automation run over five seconds holds up its workspace only until it
ends, and free places of a tick go to whoever still has work. Reminders of
recurring events go on where the last pass ran out of time. A recording the
phone system serves as plain text is stored again, and a WhatsApp group is
adopted for a submission only when our own number certainly made it.

### Security: HR SMS and RCS send for one named workspace

The SMS gateway and the RCS provider belong to one workspace, and only that
workspace's HR automated messages use them.

**Required:** where SMS (`DINSTAR_*`) or RCS (`RCS_BASE_URL`, ...) is set up,
set `SMS_WORKSPACE_ID` / `RCS_WORKSPACE_ID` to that workspace's id before
restarting. Without it sending switches off (the messages are held as "channel
not connected"), not only the delivery reports.

### Fixed: media links, a workspace switched in another tab, a device that slept

- Video and audio that a message holds as an outside `https://` link play
  again.
- A picture that claims more than 60 million pixels is offered as a download
  in a chat's thumbnail and viewer, not drawn.
- A request made while another tab switched workspace says that the workspace
  changed, instead of reading as a conflict (a campaign that polled for ever,
  a meeting that "had ended").
- A device that slept rejoins its meeting once when it wakes, instead of being
  put out of it.
- Wrong guesses at a person's password on the sign-in page no longer keep that
  person, signed in, from changing it.

No migration.

### Security: templates, customer ownership and bank checks are the server's

Message templates are written by the app's own routes only, a customer's owner
follows the chat, a bank check names who made it, and opening deal rooms and
moving HR chats is limited per person.

**Migration required: 336** (`336_server_rows_two.sql`), after the build.

### Fixed: a customer of a deal room can be erased

Erasing a customer who is in a deal room was refused as a whole; it now works
and takes the files they sent in the room.

**Migration required: 335** (`335_privacy_deal_rooms.sql`), before or after the
build.

### Security: bells, refusals, team chat posts and unlocks are bounded per person

One person can no longer ring a colleague thousands of times, use one approved
unlock again and again, or post without end; a chat file belongs to one message.

**Migration required: 334** (`334_session_limits.sql`), before or after the build.

### Security: every workspace's turn in the outbound webhooks

One workspace's webhook events, or its slow receivers, no longer hold back the
events of the others. Opting the same contact out again and again queues one
`contact.opted_out`, and a workspace holds at most about 20,000 undelivered
events. A workspace has at most 20 webhook endpoints (one with more keeps
them), and an endpoint's URL is `https://` and at most 2,048 characters.
A slow endpoint no longer drops the deliveries of the workspace's other
endpoints, queued events (cases, submission groups, opt-outs) do not wait behind
live ones, and an endpoint switched off while its deliveries wait gets no more.

**Migration required: 333** (`333_fair_webhooks.sql`, after 134 and 315).

### Security: a voice note cannot freeze the chat it is sent to

A small file can hold hours of silent audio, and drawing its waveform made the
tab of everyone who opened the chat unpack all of it. A note's real length is
now counted from its own frames first, and only a note of up to ten minutes is
unpacked, one at a time. A longer note, an M4A/AAC or a WAV shows its length
and a stand-in waveform, and plays as before.

### Security: nobody keeps listening to a meeting they left or were removed from

Joining a meeting again ends what the earlier join was receiving, a removal
ends every session that person opened, and a participant who disappears from
the list no longer keeps receiving the call.

### Security: what a person writes is of a sane size and date

Rows written straight into the database by a signed-in person are held to a
size, real dates and real numbers, and a person's task cannot pose as a
system task.

**Migration required: 332** (`332_session_rows.sql`).

### Security: every workspace's turn in the shared queues

A campaign's delivery lock, counters and status, and the sent and failed
stamps of its recipients, are written by the server only; a person's session
writes the campaign's own fields. Campaigns that are due, HR automated
messages, satisfaction questions and document reminders are shared out
between workspaces, so one workspace's backlog never holds up another's. A
campaign that cannot be started is tried again later instead of staying
first. HR automated messages take canonical time zone names only
(`Asia/Dubai`, `UTC`).

**Migration required: 331** (`331_fair_queues.sql`, after 302). Deploy the
build first: the one before it cannot send or resume a campaign after 331.

### Security: access ends when a person leaves

Removing somebody from a workspace ends their private team-chat channels, HR
inbox, bank, group and saved-number entries, so adding them again (also as a
partner bank's guest) starts fresh. A case's built file or a colleague's
upload is seen by that case's people only. Somebody taken off a submission
group comes back through an admin, not through the WhatsApp group's link. A
team leader chooses who receives a company's document reminders.

**Migration required: 330** (`330_leaving_access.sql`, after 312 and 316).

### Security: files are opened by people who may see them

Attachments, customer documents, pictures and voice notes are loaded through
the app's signed-in route (`/api/media`), sent to the WhatsApp gateways as
links that expire, and read on the server for one workspace. The public API's
`media_url` and `avatar_url` are links that work for 24 hours: download the
file rather than storing the link. The buckets themselves become private with
a migration of its own, once everything runs on this build.

### Security: every workspace's turn in the journey bot

One workspace's journeys that fail on every tick, or a long list of its held
messages, no longer keep the journeys of the others from running: due timers
and held messages are shared out between workspaces, and a journey whose timer
does not fire is tried again later (1 minute to 1 hour), not first every time.
A journey workflow key has to look like one, and the journey bot's own texts
hold at most 48 kB.

**Migration required: 328** (`328_journey_fairness.sql`, after 086).

### Security: chat records are written by the server

A person's own database session no longer records a message, so a message that
was never sent cannot appear in a chat or stop the customer's waiting clock. It
changes only the assignee, the unread counter, the tags and the AI fields of a
chat, not its owner, last message or number. Who may send is asked before the
message goes out.

A template is judged by the sending rules, and recorded, as the text that is
sent; an interactive message with its header, footer, button and list texts.

**Migration required: 323** (`323_session_message_writes.sql`, after 284;
deploy the build first. It waits 15 seconds before it takes the grants).

### Security: keys and provider messages

The encrypted AI keys, webhook secrets and API key hashes are read by the
server only. What the AI provider says about the account (its key,
organisation, limits) is shown to the admin who sets it up, not to everyone
who meets the error.

**Migration required: 329** (`329_secret_columns.sql`; deploy the build first).

### Security: every workspace's turn in the inbound retry queue

Messages whose first try failed were retried oldest first over all
workspaces, one at a time. One workspace's thousands of receipts, or one slow
automation, kept everybody else's waiting. Workspaces now take turns, messages
go before receipts, receipts have 30 rows a tick of their own, and an event
holds the next one back for 15 seconds at most.

**Migration required: 326** (`326_fair_inbox.sql`, after 264; apply it before
the new build).

### Security: one workspace's automations never hold the others

The jobs of every workspace are scheduled before the waiting automations run;
those take 25 seconds a tick, at most 10 runs of one workspace while another
waits, and a slow run no longer keeps the rest. A run stops, with its reason in
the log, after 100 steps or 10 webhook calls (a new automation over either is
refused), and a workspace has at most 5,000 runs waiting. No migration.

### Security: no row a person writes can stop the app

A repeat rule written past the calendar's own checks could freeze the whole
app; it is refused in the database and never parsed. A person has at most 300
running series and cancels at most 60 dates an hour. An automation step made
its own ancestor, a template with a `{{100000000}}` and a crafted text no
longer hold the server; the manual automation trigger takes 60 calls a minute.

Automations, flows and quick replies are written by the server only.

**Migration required: 324** (`324_calendar_limits.sql`, after 278) and
**327** (`327_server_rows.sql`, after 300).

### Security: sign-in and webhooks

Password attempts on one person are limited to 60 an hour from every address
together; a device that has signed in as them before is not kept out by
guesses from elsewhere. A deactivated login answers like any wrong password.
Inbound webhooks read at most a few megabytes before they are verified, an
API key subscribes only to events it may read, and an endpoint stops when its
key expires. A stranger's number is never matched to a customer stored
without a country code by its last eight digits.

### Security: WhatsApp numbers are written by the server only

Nobody's session can add, change or delete a connected number straight in the
database any more; the Settings screens work as before. A workspace holds at
most 200 numbers, a phone is refused as connected in another workspace only
while it really is, and a colleague's personal number is renamed only by them
or the workspace owner (an admin can still remove one).

**Migration required: 322** (`322_whatsapp_config_server_only.sql`, after 314;
start the new build first).

### Security: the NAS copier reads chat files as their own account

The customer documents worker no longer needs the `chat-media` bucket to be
public: it reads a customer's file with the service key, and only when the file
is in the account of the document it files. A gateway's link that leads to a
private address is refused when the connection is made, not only by its name.
Restart the `wacrm-customer-docs` service after the update (a running worker
keeps the old code, which a private bucket would refuse).

### Security: what a signed-in session may reach in the database

An invitation can be used only with its link (the stored hash opened it
too), a revoked API key stays revoked, people change only their own name and
picture on their profile, a login keeps its 20 newest push devices, and the
anonymous role holds no table rights.

**Migration required: 321** (`321_session_grants.sql`, after 287).

### Security: scripts run only with the page's own nonce

The Content-Security-Policy is enforced on every page (it was report-only):
no inline script, no `eval`, no plug-ins, and script files only from this
site. A custom reverse proxy must not cache pages or rewrite their HTML
(Cloudflare: switch off Rocket Loader, Email Obfuscation and Web Analytics
injection for the app's host).

### Security: a file somebody sends cannot stop the app

PDFs are read in a thread of their own with a time and memory limit, so a
crafted file is an unreadable document instead of an outage. A PDF over 2,000
pages fails its checks, and a case file holds at most 5,000 pages.

### Added: the Assistant panel in the inbox

An open chat gets an **Assistant** button among the chat header's actions
(on a phone, in the Chat actions menu). It opens a side panel that can
summarise the chat (who, what they want, what is pending, the last promise
made), draft a reply in the chat's language into the reply box for you to
edit and send, answer a question about the chat, and suggest actions: set a
chat tag, create a follow-up task, assign the chat, add an internal note.
Each suggestion is a card that changes nothing until you press Confirm. The
assistant never sends anything to a customer.

It is **off until an owner or admin switches it on** (the switch is at the
top of the panel, which owners and admins always see), and it is for agents
and up. It reads only the chats you can see, at most the last 60 messages,
uses the workspace's own AI key (AI Agents → Assistant) and its spend shows
as "Chat assistant" in Token usage. It is the first user of the assistant
safety layer (migration 120): every suggested change is a pending action the
person must confirm, rate-limited and audited.

**Migration required: 343** (`343_chat_assist.sql`, after 290; apply in
order, once: re-running 154, 202 or 290 afterwards drops the new usage
mode).



### Security: the RCS and SMS webhooks drop replays

- A delivery the RCS or SMS gateway pushes twice is processed once. A push
  answered with an error (for example the SMS webhook's 503 when a STOP
  could not be recorded) is processed again when the gateway retries, so
  the opt-out is not lost.
- Both webhooks share the WhatsApp webhooks' flood limit (600 pushes a
  second per address): over it they answer 200 and process nothing, never
  429. No migration (uses 084's tables).

### Security: six small fixes from the 28 Nov security scan

- Only agents and up can upload, change or delete WhatsApp and flow media
  from the app; a viewer could upload before. The rule also holds if an
  older migration is re-run.
- Editing or deleting a message template is refused for non-admins with a
  clear message; before, a refused delete said "deleted". A failed delete
  no longer shows database error text.
- Uploaded media is stored with a safe file type and a plain extension,
  whatever the browser claims.
- "Send test notification" is limited to 3 a minute per person.
- The phone system webhook answers 200 instead of 429 when flooded (over
  100 pushes a second); those pushes are dropped, not replayed.
- The Meta and OpenWA webhooks refuse an oversized request (over 3 MB and
  24 MB) before reading it.

**Migration required: 322** (`322_media_upload_role.sql`, after 321).

### Security: customer attachments are private

**Migration required:** `321_chat_media_private.sql`, **together with
this build** (not before: the previous build hands out the old public
links, which stop opening).
- Everything customers send on WhatsApp (IDs, licences, statements), the
  files staff send, contact pictures and voice notes used to be readable
  by anyone holding a file's link, without signing in, forever. They are
  now private.
- In the app nothing changes for staff: files open as before, through
  the app, for staff of the workspace only.
- WhatsApp still receives what you send: each send carries a link signed
  for a few hours.
- **Integrations:** a `media_url` or `avatar_url` from the public API is
  now a signed link valid for one hour (docs/public-api.md).
- The NAS copier, case-file downloads and the case desk preview read the
  files the new way.
- Re-applying migrations 023 or 039 no longer makes the bucket public
  again.

### Fixed: going back to an earlier case document had no effect

Attaching a good document again after a bad upload, or one whose expiry date
was mistyped, makes it the newest version, so the case becomes ready. Attach
and Upload now say when the document failed its checks or was replaced
meanwhile. File names carry the Dubai date. In Edit details an emptied amount
or product is refused instead of silently kept, an untouched due date is not
sent, and a bank list that could not be read offers Retry. The reviewer's
note keeps its buttons after a lost connection and says when it cannot load.

**Migration required: 320** (`320_case_file_versions.sql`, after 270).

### Fixed: a reminder kept ringing after it was done, moved or cancelled

The ringing card closes on every screen when its task is finished, moved,
cancelled or deleted, or its meeting or event is moved, cancelled or deleted.
Done on an old card no longer closes a task that was moved to a later time.

**Migration required: 319** (`319_stale_bells.sql`, after 268).

### Fixed: Settings no longer puts old values back or hides a failed read

Editing a member sends only what you changed, so fixing a name on an old
page cannot put back an old login email; saving your photo leaves your name
alone. The members list, invitations, My WhatsApp and the Meta connection
show an error with Retry when they cannot be read. The member buttons fit a
phone. A failed workspace read no longer signs a person out. No migration.

### Fixed: the whole-app check of 2026-11-25

Migrations 319 and 320 (their own entries); the rest needs none.

- **Inbox:** a link to a chat (a bell, a notification click, search)
  opens it while the Inbox is on screen; a notification click no longer
  reloads the page and loses half-written replies; on a phone Back
  returns to the list, and a tap on a bubble's first line no longer
  presses an invisible button; document captions are shown in full;
  pickers, uploads and AI drafts stay with the chat they belong to.
- **Calls:** a call the phone system says is over can be closed at once;
  Hold keeps the call window; missed calls get their task and bell when
  the end was lost, and a customer already spoken to leaves none open.
- **Campaigns:** a gateway outage pauses a campaign instead of failing
  everybody; one due without a connected number waits for it.
- **Groups, submission groups, cases, desk, deal rooms, team chat,
  contacts, settings:** failed loads are said (with Retry) instead of
  looking empty, changes by two people no longer undo each other (group
  managers, member details, group names), searches and lists no longer
  miss rows, and work that was lost on a tab switch is kept.

### Fixed: a PC with a slow clock lost the CRM for minutes every hour

A browser whose PC clock runs behind kept using a sign-in the server had
already ended ("JWT expired"): for that many minutes, every hour, nothing
loaded. Sign-ins are now renewed by the PC's own clock, and a refused
request is sent again with a renewed one. No migration.

### Fixed: calls that were over, or on hold, on the call panel

A call the phone system says is over goes to its wrap-up when you press
Hang up (it stayed open for 30 minutes and Hang up failed every time).
Putting a customer on hold no longer ends the panel, and a late event no
longer brings an ended call back. No migration.

### Fixed: WhatsApp groups lost managers, names and failed numbers silently

Saving a group's managers no longer drops a colleague added meanwhile. Sync
names the numbers it could not read and counts the groups it could not save.
Submission groups stay listed, with a retry, when they cannot be read. Groups
past 1,000 people show everyone. A missing group picture is asked for once an
hour, not on every open. No migration.

### Fixed: cases

No migration.

- A declined or withdrawn case whose reason was skipped now has an
  **Add reason** button.
- The open tab of a case follows a macro, a documents request and coming
  back to the page, without clearing what is shown or typed.
- Searching cases finds snoozed ones, unless a snooze mode is chosen.

### Fixed: an open chat could keep its unread count

When our own "read" and the next message reached the screen together, the
open chat's unread count stayed, and grew with each message, until the
tab was hidden or the chat reopened. No migration.

### Security: ready for the internet

No migration. **Check before upgrading:** the Docker app port, sessions,
and an on-premises PBX (below). `docs/security.md` now opens with a
checklist for exposing an install.

- **The app port is local by default.** `docker-compose.yml` publishes
  the app on 127.0.0.1, so only the proxy or tunnel on the same host
  reaches it. Before, anyone could reach port 3000 directly, sign in over
  plain http and forge the client-IP header the sign-in lockout counts
  on. A proxy on another machine: set `HOST_BIND=0.0.0.0` and firewall
  the port. The same when another container on the host (an OpenWA
  gateway of your own) posts to the app through the host address.
- **Cross-site requests are refused.** A change made through the
  dashboard's API from another site or subdomain (CSRF) gets 403.
  Webhooks, crons and the public API are not affected.
- **Sessions are `Secure` on https and end after 7 days without use**
  (they lasted 400 days). Everyone keeps their session until it next
  refreshes.
- **A workspace admin can no longer point the PBX at an internal
  address** (the cloud metadata service, the database host) and read the
  answers from the connection test. An on-premises PBX on a private
  address must be listed in `PBX_ALLOWED_HOSTS` by whoever runs the
  server; until then its connection test is refused. The check is made
  when the address is saved and tested, not on every later call.
- **Webhook secrets are looked up by hash.** A flood of requests with
  wrong secrets no longer makes every request read and decrypt every
  number's settings.
- A group picture is served only as a raster image (an SVG could run
  script on the CRM's own address); a media link from the gateway
  becomes a link only when it is http(s); template save and delete
  errors no longer show database text; no `X-Powered-By` header;
  `Cross-Origin-Opener-Policy` added; the PBX gateway container runs
  unprivileged and read-only; a production server without
  `EDGE_CLIENT_IP_HEADER` says so in its log.

### Added

- **Learn from team answers also learns from your reviews.** Each week it
  looks at which drafts admins approved, edited or rejected, and writes
  short general rules for the next drafts: at most 3 at a time, 24 in use.
  They are listed under the switch (**What it has learned**); **Retire**
  stops one, and it is not added again. Names and numbers are masked before
  the AI sees a review, and a rule holding an e-mail address, a long
  number, a link or a known name is refused. Rules only shape drafts; an
  admin still approves every answer. `npm run eval:kb-learn` runs the
  learner over a set of made-up chats and writes a report; the same
  check runs with `npm test` and fails on any leak. **Migration required:
  318** (`318_kb_learn_skills.sql`, before the build, as a superuser or
  BYPASSRLS role; re-run it after any re-run of 290).
- **An integration can send a message without the risk of sending it
  twice.** `POST /api/v1/messages` takes an `Idempotency-Key` header (or
  `idempotency_key` field): a repeat is answered as the first request was,
  and one whose outcome is unknown is never sent again by itself. Without a
  key nothing changes. The MCP server sends one with every message. See
  `docs/public-api.md`. **Migration required: 305** (before that, a request
  with a key answers 503 and sends nothing; apply it before updating the
  MCP server).
- **An integration can launch a broadcast without the risk of launching it
  twice.** `POST /api/v1/broadcasts` takes an `Idempotency-Key` too: a
  repeat is answered with the first campaign. The MCP server keeps one key
  per broadcast until it is answered, so a call repeated after its 30-second
  timeout creates no second campaign. Needs 305, as above.
- **A campaign can be stopped.** Stop on the page of a running or scheduled
  campaign ends it after the message being sent now; everyone who got it
  stays recorded, the rest stay pending, and Resume sends to them later.
  **Migration required: 301** (before the build).
- **A screen that breaks in someone's browser reaches the server log**
  (`[client-error]`), with the screen and the place in the code and nothing
  typed on it; and the browser's reports of what the Content-Security-Policy
  would block are logged by rule and origin (`[csp]`), so the policy can be
  enforced on evidence. See `docs/monitoring.md`. No migration.

### Fixed

- **Deal rooms survive a short outage.** A group message, receipt or
  membership change that met a database blip was lost (WhatsApp had its
  answer already), and so was a file whose download failed once. Each
  delivery now retries up to three times within about ten seconds.
- **Erasing or exporting a candidate also reaches their tasks.** A task an HR
  rule opens carries the chat and not the contact, and a missed call from a
  number nobody had yet carries only the call, so an erasure left both behind
  (a "Call back" task kept the number). A call linked to somebody else keeps
  its task.
- **An HR message template is saved only over the text the page showed.** Two
  admins editing the same template overwrote each other. A refused save keeps
  what was typed until Reload. **Migration required: 317** (before the build).
- Deal rooms: a manager can no longer let in somebody the room's own rule
  refuses (opted out, no consent, an officer still waiting for a team
  leader); the Members panel says why.
- Deal rooms: a second customer is refused when the room is created. The
  consent covers only the first, so the second was listed as invited and
  never was.
- Deal rooms: a join request approved automatically but not accepted by
  WhatsApp goes back to the managers instead of waiting for ever.
- Deal rooms: a manager can no longer let in somebody the room's own rule
  refuses (opted out, no consent, an officer still waiting for a team
  leader); the Members panel says why.
- Deal rooms: a second customer is refused when the room is created. The
  consent covers only the first, so the second was listed as invited and
  never was.
- Deal rooms: a join request approved automatically but not accepted by
  WhatsApp goes back to the managers instead of waiting for ever.
- **A settings page left open cannot switch customer reminders or WhatsApp
  routing back on.** Settings → Case desk saves the reminder and routing
  cards against the version they loaded: over another admin's save they show
  what is stored and keep what was typed until Reload. A tab opened before
  the update is refused until reloaded. **Migration required: 316** (before
  the build).
- **The assembled case file keeps what the customer filled in.** The values
  of a fillable PDF that its file leaves to the reader to draw are drawn into
  the bundle sent to the bank (a value that cannot be drawn, such as Arabic,
  stops the build and the document is named); what the file draws itself,
  ticks included, stays as it is. A photo sent as a document stands upright.
- **A copy to the NAS that failed for good shows in `/api/metrics`**
  (`wacrm_customer_documents_failed`, see `docs/monitoring.md`), and the
  case desk says when a list could not be read or is cut instead of showing
  it empty. A typed consent evidence can no longer become a revoke reason,
  and a double click no longer records leave twice.
- **API, smaller points.** A repeated submission call that names another
  number links only the group's own customer to Compass;
  `message.status_updated` no longer fires for chats on staff members' own
  numbers; a malformed id answers 404 (a malformed `contact_id` filter 400)
  instead of 500.
- **A revoked API key's webhooks stop.** A webhook endpoint now belongs to the
  key that set it up (or last changed it): revoking or deleting the key
  switches its endpoints off and tells the owners and admins. Subscribing to
  message events also needs the `messages:read` scope. Endpoints made before
  this keep working as they are. Settings → API keys lists the webhooks, where
  an owner or admin can switch one off or delete it, and revoking a key asks
  first and says how many webhooks stop. **Migration required: 315.**
- **An erased customer leaves the webhook queue.** Erasing a customer deletes
  the queued and recently delivered webhook events that name them.
- **The web form loses no text and makes no twin.** A second text sent after
  the first task was closed opens a new task, and a customer stored as
  "050 123 4567" is found when the form sends 971501234567.
- **HR screens say when something could not be read.** Hire fast no longer
  says "no access" for a failed read, HR tasks offer Retry, and the message
  history says that only the newest 100 are shown.
- **A paid SMS or RCS that may have gone out is never sent again.** A
  timeout, a lost connection or a gateway error is now "unconfirmed", as on
  WhatsApp; only a gateway that was never reached is tried again.
- **A candidate's chat is never assigned to sales.** The "Assign" step of an
  automation and the rotation of campaign replies leave chats of HR, and of
  any other department, alone: who holds a chat may read it.
- **API: a number in a template's values keeps its place (contract
  change).** `POST /api/v1/messages` and `/api/v1/broadcasts` left out a
  value that was not text and moved the rest up, so `["Jane", 50000,
  "5.9"]` went out as Jane, 5.9. A number is now sent as its text, and any
  other value is `400 bad_request`. No migration.
- **API: a case update dated in the future no longer blocks the case.** One
  `changed_at` ahead of time (a wrong year, a local time without its zone)
  made every later Compass update of that case stale. It now counts as the
  moment it arrived. No migration.
- **Case desk.** A document expiry task goes to a live coordinator or agent,
  else the duty owner, instead of failing every hour once the agent has left.
  The company checklist and the customer reminder no longer call a document
  passed when a newer version failed. Documents sharing a position can be
  built again. A reminder that failed on a read of ours does not use up the
  gap. Unlinking a contact asks for the same access as linking it. A NAS copy
  that stops without an answer ten times is marked failed.
  **Migration required: 316** (`316_desk_rest.sql`).

- **Deactivating says what happened to the login.** Somebody who also works
  in another workspace keeps their login, and the message now says so
  instead of "They can no longer sign in". An archived workspace no longer
  counts as one they work in.
- **A coordinator number shows without banks.** Settings → Members showed an
  empty WhatsApp number for somebody who has one saved but holds no bank,
  and it could not be cleared.
- **One phone is connected once on OpenWA too.** A phone that scans a QR
  while it is already connected as another Whapi or OpenWA number (in any
  workspace) is refused with the reason and unlinked again; before, a
  company phone scanned into "My WhatsApp" delivered every company chat a
  second time as personal chats. A number that is already linked is never
  unlinked by this.
- **Saving the Meta number survives a failed read.** A failed read of the
  stored number or of the number count answers an error instead of a save
  that cannot work; personal numbers no longer keep the first shared Meta
  number from being the default; a re-save whose WABA listing fails keeps
  the working subscription.
- **A routing save is checked whole before anything is written.** An unknown
  surface or a removed number no longer leaves the default changed, a
  refused number no longer clears other routes, and a save that fails
  half-way says which part was saved.
- **Rotate secret while Whapi is unreachable no longer stops inbound.** The
  new secret was saved although Whapi still called the old address, so every
  message on that number was rejected. The rotation is now refused, the
  number keeps its secret, and the message says so.
- **A restricted WhatsApp number no longer opens to all staff by itself.**
  When the last person allocated to a number left, was deactivated, or its
  only team was deleted or emptied, the number counted as shared and everyone
  could send from it. It is now for owners and admins until someone is
  allocated or an admin saves both lists empty; the numbers screen says so,
  and the remove, deactivate and delete-team dialogs name such numbers. A
  number allocated only to a team with nobody in it is also for admins now.
- **Two admins no longer overwrite each other** on who may use a number or
  who is in a team: a save made on an out-of-date list is refused, the
  admin's choice stays on screen and a notice names what is stored; Reload
  shows it. The access dialog counts only people who can still sign in, an
  empty list is not saved while the teams are not loaded, and the team editor
  names the numbers it would leave to owners and admins.
  **Migration required: 314** (before the build).

- **When a submission group ends, its bells follow.** The unread bell of an
  agent who loses the group opens the customer's page instead of "does not
  exist". **Migration required: 313**.
- **A customer wording is not saved over one the screen never showed**, a
  failed load of the wordings offers Reload, and a team note edit that came
  back says when the note was changed meanwhile.
- **The HR panel no longer reads a failed load as "not tracked".** A first
  read that failed made a tracked candidate look unsorted (and offered to
  open it again); it is now retried after 1, 4 and 15 seconds, then shows
  "Couldn't load" with a Retry button. A failed HR-task read likewise no
  longer reads as "No open HR tasks". No migration.

- **Add number says when nobody knows.** When WhatsApp gave no answer, a
  submission group's Add number said the number could not be added, though
  it may be in the group; it now asks to check the group first. No
  migration.
- **Load older in a WhatsApp group skips no message.** Photos of one album
  share a second, and a page that ended inside it lost the rest of them. No
  migration.
- **Words typed to a group wait for you.** Opening another group, case or
  tab no longer empties the box of a WhatsApp group, submission group or
  case: the words are there on coming back (until the browser tab closes;
  never for the next person to sign in), also when the send was refused
  after you left. No migration.
- **Erasing one customer no longer erases another's calls.** A call whose
  number fitted two customers stayed with both even after staff linked it
  to one: erasing the other deleted its recording and notes for good, and
  a legal hold on it blocked their erase. Only calls linked to the erased
  customer, or to nobody, are taken now. Both erases also remove the
  recording's entry on deals, which carried the customer's name. A
  recording is attached to a deal once, and not to another customer's
  deal; linking a call never points it at a personal WhatsApp chat.
  **Migration required: 311** (before the build).
- **A bank guest's access to a deal room ends when the bank's last person
  leaves the WhatsApp group**, as it already did when that person was
  removed: the messages, the room, its chat channel and the people in it. It
  is back when somebody of the bank joins again, and a login is no longer
  added to a room its bank has left. **Migration required: 312.**
- **"Is now an admin" only when WhatsApp agreed.** A refused promotion or
  demotion in a WhatsApp group (OpenWA numbers) is said to be refused.
- **A submission group message that went nowhere comes back to the box.**
  While the app restarted, or when the CRM broke before the message was
  stored, the words were lost; now only a message that is in the log
  counts as sent.
- **Forward a WhatsApp message to any chat.** The dialog's search reaches
  every chat you may open, not only the 200 latest.
- **A failed search or list no longer looks empty.** The inbox search and
  the command bar say when contacts could not be searched; quick replies
  that did not load offer Retry.
- **Two admins no longer undo each other's coordinator banks.** A save from
  a Members screen read before a colleague's change is refused and shows
  theirs. **Migration required: 310** (before the build).
- **Team chat: a mention stays until it was shown.** Opening a channel, or
  one thread, no longer clears a mention in another thread; its badge stays
  until that thread is opened and read to its end.
- **A failed submission group message reads "May not have been delivered;
  check the group".** Some of them reached WhatsApp all the same, and a
  plain "Failed" had people send it twice.
- **A chat handed to someone else leaves the old holder's Inbox.** It stayed
  in the list with its last message, and opened as "No messages yet", until
  the page was reloaded. Opening it now says it is no longer yours, and the
  list drops such chats by itself when it catches up.
- **An edit of a team note survives switching chats.** It comes back with the
  chat, and after Escape with Edit, until it is saved or cancelled (or the
  app is closed or reloaded).
- **A failed read in the Inbox no longer passes for "none".** The Important
  and pinned chats say they could not be loaded, with Retry, and a list
  without them is not kept; a note's "@" says when names could not be loaded
  and reads them again; forwarding answers that the service is unavailable
  instead of "Message not found"; sharing with a coordinator offers Retry.
- **A voice note or file a group refuses is kept, also after the group was
  left.** It was deleted when its send failed with another group open; it now
  waits in its own group (until the app is closed or reloaded) and the notice
  names that group. Both kinds of group chat, and a case's conversation.
- **A chat that arrived while the Inbox was out of touch is not missed.**
  When the read that catches the list up after a lost connection or a long
  absence failed, its window was dropped and a new customer chat stayed
  missing until the page was reloaded. The read is now tried again, and what
  it could not read is read with the next one.
- **Two people's WhatsApp group settings are both kept**, and leaving or
  deleting a group no longer pulls you off the group you moved to
  meanwhile.
- **A template Meta refuses says why.** Meta's answer is "Invalid
  parameter" with the reason in a second text that was dropped; both are
  shown now.
- **Team chat: a forward or a shared call goes once, and whole.** Trying
  again after a lost answer no longer makes a second copy, and a forward
  that failed stays selected; a forward with a file missing is refused. An
  edit no longer reaches the bell of someone who left, leaving a private
  channel or group chat clears its unread bells, and the sensitive-data
  guard reads file names also when a message has text, without taking the
  date and time in a photo's name for a card. A read mark never moves back.
  **Migration required: 307** (before the build).
- **Seven small admin-screen fixes.** Hire fast shows the newest
  conversations first and says "First 500 shown" when the list was cut
  (overdue tasks are read oldest first). The media-keeping switch of a
  WhatsApp number says so when it was not saved (number removed or right
  withdrawn) instead of staying on. "Rotate key" on the web form changes
  only the key (a stale tab no longer writes its old switch and origins
  back), Save sends only what changed, and a failed load has Retry.
  Removing a bank's guest policy asks first and says what is lost. A failed
  load of the WhatsApp routing shows an error with Retry, not "no numbers".
  The customer page asks again for team member names after a failed read
  (at most once per 30 seconds). The contact form's sign-in, profile, close
  and phone-number messages are translated (en, ar, ko).

- **Privacy and recycling settings are never saved over blindly.** A failed
  load in Settings → Privacy or on Recycle shows Retry instead of a form
  that could wipe what is stored; a save over something a colleague changed
  meanwhile is refused, with what you typed kept; turning on retention's
  Apply asks first and names what will be deleted. Error messages of the
  privacy panel and Recycle's dates follow the app's language.
- **Someone removed from a meeting cannot keep its sound or picture
  through a request already under way.** If their seat closed while the
  media server was answering, the session is cut again and the request
  refused.
- **Saving a shared contact card says when a colleague already has the
  number**, instead of showing the database's sentence, and a contact
  check that failed says so with Retry instead of offering Save as if the
  number were new.
- **Assigning a chat no longer claims a change that was not made, or
  overwrites a colleague's.** The inbox list, the chat header and the HR
  panel show the assignee the database returned. If someone else assigned
  the chat after your screen was loaded you are told who and asked again,
  and if the chat is no longer yours to see you are asked to reload.
- **Submission groups: what the screen says is what happened.** **Migration
  required: 308.** A send nobody answered for says it may have been
  delivered, not that WhatsApp refused it. Ending a group whose WhatsApp
  group is still open says so, and a banner stays until it is closed. Retry
  says when the group is still waiting, or that its number or contact is
  gone. A dead number's ended groups no longer keep the others from being
  closed. A customer who left under a hidden number is checked again instead
  of staying "joined".

- **A customer's message after a submission group ended reaches somebody
  who can read it.** The bell goes to those who may open the ended group,
  and to the owner and admins when nobody on it may; an agent who lost the
  group is sent to the customer's page instead, if they may see the
  customer. Ended groups with new messages are listed above the active
  ones, and opening the archive clears their count and bell. Part of
  migration 308.
- **A typed case note survives a change of tab and is posted once.** The
  text (and a post still on its way) is kept by the case page, Ctrl+Enter
  pressed twice posts one note, and text written while a note was being
  posted is no longer erased.
- **Case settings say when somebody else changed them.**
  **Migration required: 309, before the new build.** A bank's stage list
  and file spec, and the approval of an intake wording, are compared with
  what the page had loaded: another admin's change is no longer
  overwritten, and an owner approves only the wording on the screen.
  Dropping a stage that a Compass status or a deadline rule still uses
  names them and asks first.
- **A case file opens on an iPhone.** Safari silently blocked the tab
  Download opened after the link had been fetched; the tab now opens on
  the click. A blocked tab, or a link that cannot be made, says so.
- **A failed read of the assembled case file no longer reads as "none".**
  The case page says it could not be loaded and offers Retry.
- **The privacy register no longer calls Draft with AI a reply.** The
  draft and the playground record their own purpose (`draft`,
  `playground`) in the AI transfer register instead of `reply`.
- **AI usage counts calls the provider billed but cut off or answered
  empty.** The reply bot, Draft with AI, the playground and both
  translations now record the tokens of a call that ended in an error, so
  Settings -> AI usage no longer under-reports spend. The answer to the
  agent or customer is unchanged.
- **Team chat no longer marks messages read that were not shown.** Opening a
  channel seen before showed what was held and marked it read "up to now",
  so a message that was still being read in, or that came and went while
  offline, lost its badge. A channel is now marked up to its newest message
  on screen, once its messages were read again, and a mark never goes back.
  Opening a channel therefore no longer clears the badge of a mention in a
  thread that is newer than the channel's own last message: read the thread
  (or a newer message in the channel). No migration.
- **Reading a mention in a thread clears its badge.** A mention in a reply
  counted until someone posted in the channel itself and that was read.
  Reading a thread to its end now marks it, once nothing in the channel
  itself is unread. No migration.
- **A team chat message no longer shows, or is forwarded, without its file.**
  The files, reactions, reply counts and cards of a message were read
  together, so one failed read dropped them all without a word. Each is now
  read by itself and tried again after 2, 5 and 15 seconds and on the next
  catch-up; until then the message says "Could not load the file. Retry".
  Forward reads the files first and does not send when it cannot.
- **Team chat tries again when it could not catch up.** After sleep or a
  lost connection, the channel list, the unread counts, the open channel and
  the open thread were read once, and a read that failed was not tried again:
  what had been posted meanwhile stayed missing until the next gap. They are
  now read again after 2, 5, 15 and 30 seconds, without an error message.
- **A submission group whose case cannot be opened no longer holds up the
  others.** The cron took the newest 20 each run; it now tries the ones
  that have not failed first, and starts from another failed one each run.
- **A candidate's message is no longer read as a sales lead.** Smart
  insights, automatic chat tags, the attention pin and campaign reply
  sorting now leave HR chats, other departments' chats and HR lines alone
  (and stand down when that cannot be checked): nothing is sent to Jev, no
  "Interested" tag or deal. A tag set by hand still works, but its
  automations send no sales message in such a chat. No migration.
- **Calendar: a repeating event starts on the date that was chosen.** The
  weekly day now follows the start date until someone picks the days, and a
  save whose first date is not one of its repeat days is refused ("The first
  date is not one of the repeat days"); it used to be saved and the first
  date never showed or rang. An event already saved that way can still be
  edited in its other fields. No migration.
- **Calendar: a series that starts later keeps its cancelled dates.** Changing
  the start date of a repeating event moved every cancelled date, and every
  date changed on its own, to another day (and showed the changed ones twice).
  They now stay on their day and follow only the time, unless the whole series
  moves: a drag of all events, or repeat days moved with the start.
- **Reminders: "Snooze until tomorrow" is 09:00 in the workspace's time
  zone**, not on the laptop's clock.
- **Calendar: "Last day of the month" is a repeat choice** when the start is
  one, and monthly on the 29th, 30th or 31st says it is skipped in shorter
  months.
- **Calendar: a save conflict keeps what was typed.** When the event changed
  meanwhile, the form keeps the person's own changes, takes the rest, and
  names what changed on the other side.
- **Calendar: deleting all events, or taking a guest off a series, says that
  dates changed on their own are not touched.**
- **Compass updates: a status update is never posted twice into a
  submission group, and never lost to short failures.** A timeout or a
  restart mid-post answers `delivery_unconfirmed` and is not posted again
  (WhatsApp's later confirmation settles it, also for a post first taken
  for not sent); a refusal or a failed read
  uses nothing up, so the same key works again later, one try a minute,
  instead of ending for good after three. A brief database error answers a
  retryable 503 instead of "not found" or "no template". See
  `docs/compass.md` for the codes. No migration.
- **Public API:** a message WhatsApp took but the CRM could not save
  answers 201 with `warning: "not_recorded"` instead of a 500 that clients
  retry; a contact or conversation that could not be read answers 503
  instead of 404, and a created contact is answered even when it cannot be
  read again; `?limit=0.5` is 1 instead of a 500.
- **One bad character no longer fails a whole Compass contact batch.** A NUL
  or half a surrogate pair is taken out of text and attributes; in a
  `compass_id` it rejects that record by index.
- **Removing a member frees their phone extension, and a removed person
  can be added again.** A removal without a deactivation first left the
  Yeastar extension and its softphone with the leaver (those left behind
  are freed once). Add a person now takes back somebody this workspace
  removed, also one whose login was disabled first: they sign in with
  their earlier password. Only while this workspace's removal is their
  last one anywhere and they have done nothing in the private account it
  gave them (opening the app there counts); a bank guest comes back as a
  bank guest and staff as staff, and an admin the owner removed is the
  owner's to add back. A deactivation that could not disable the login says what it
  cleared instead of "nothing was changed", and a failed read of personal
  numbers no longer shows them as none. **Migration required: 306.**
- **A candidate's STOP is never lost.** A STOP on an HR chat or an HR line
  is recorded on the contact whatever the HR switches say, even before the
  chat is in Recruitment; a database error at that moment makes the
  delivery be retried for that record alone.
- **HR automated messages and HR lines (Migration required: 302).** After a
  stage correction only the newest interview message goes out; a "no
  activity" rule above 168 hours nudges; more than 100 held messages no
  longer keep newer ones waiting; one chat's error no longer stops the HR
  sweep for every chat. A number connected by somebody outside the HR
  department cannot be added as an HR line, and one already there is marked.
- **HR automated messages: a brief database error is tried again.** A chat
  or contact that could not be read was taken for a missing one and the
  message failed for good.
- **The case desk loses no document and files only where you may write.**
  A WhatsApp document that could not be copied or routed waits in the tray,
  with a link to its chat; the tray says how many wait and loads more;
  filing from the tray needs the same right to the case as filing from the
  queue; a copy made earlier is found instead of refused. "No activity"
  rules count files and the group's messages; one failing rule no longer
  stops the rest; the group-end retry takes turns (30 minutes apart).
  **Migration required: 303.**
- **"Skip people messaged in the last N days" holds when campaigns overlap.**
  It was decided only when a campaign was built, so two campaigns scheduled
  together both kept the same people. The list now also leaves out everyone a
  scheduled or running campaign is about to message (one left unfinished for
  more than 7 days no longer counts), the estimate in the wizard counts the
  cap, and each recipient is checked again just before the send: someone
  another campaign messaged meanwhile is recorded as failed with "Skipped:
  messaged by another campaign in the last N days". Campaigns made before this
  release keep the old rule. **Migration required: 301** (before the build).
- **An open tab notices what changed elsewhere.** When you switch workspace
  on another device, or your access to this workspace is deactivated while
  you have another, a bar above the page says so and offers Reload; nothing
  reloads by itself, so typed text is safe (text typed behind an open dialog
  counts too). A new role or department takes effect in open tabs without a
  reload, even when the department check fails. Checked when you return to the tab
  (at most every 2 minutes) and about once an hour. No migration.
- **A slow or lost connection no longer shows the sign-in page.** While the
  app cannot find out whether you are signed in it says "Reconnecting…", with
  a Retry button, and keeps trying. Too many requests, or a page put in
  between (a Cloudflare challenge), no longer count as the auth service's
  answer and sign nobody out; the app then asks again only after the time
  it was told to wait (5 seconds if none), and no page waits longer than
  about 3 seconds for the auth service to renew a session (it was 25). When
  a session really has ended, signing in again returns you to the page you
  were on; "Sign out" does not. No
  migration.
- **"Sign out" ends this device only.** It used to sign the person out of
  every device; Settings → "Sign out of all devices" is the button for that.
  A sign-out that did not work says so and leaves you signed in; a slow one
  says "Still signing out…" until it is over. No migration.
- **More screens catch up after the connection was lost.** Who is online, the
  chats shared with a coordinator, reminder suggestions, a chat's timeline
  notes, the HR panel, the groups list and the calendar now read again when a
  laptop wakes or the network returns, without a spinner; a read that fails
  leaves what is shown. The chats shared with a coordinator are never those
  of the person or workspace before a switch. No migration.
- **A person working in one tab no longer blinks between online and away.**
  Every open tab reported its own presence and a hidden one wrote `away` over
  the one in use. One tab of the browser now reports for all of them. No
  migration.
- **The sidebar's numbers no longer blink to zero, and a hidden tab stops
  asking for them.** A failed poll keeps the last count, and the minute polls
  (groups, submission groups, overdue cases, HR, phone status, team chat) sleep
  while the tab is hidden and catch up when it is shown. No migration.
- **A tab left open over a release recovers by itself.** A panel whose code
  the release replaced used to break the whole screen, and "Try again" could
  not help. The screen now reloads once on its own when the server answers,
  nothing typed would be lost, no call or meeting is on and the tab is not
  sending a campaign; otherwise it says a new version is available and offers
  Reload. The voice recorder says the same. No migration.
- **A read that failed no longer looks like nothing.** The case page's "last
  message" card says it could not load instead of "no message"; a chat-tag
  count in the team chat side menu that could not be read shows no number
  instead of hiding the tag; and changing a case with a priority that does
  not exist is refused before anything else in the request is saved.
- **Saving a flow is safe while customers use it.** The flow and its steps
  are saved at once or not at all (a refused step used to leave a live flow
  empty, and a message arriving mid-save ended the customer's run); a live
  flow that would not pass activation is not saved, with the same list of
  problems; and a flow somebody else saved since you opened it asks first,
  with who and when: Reload, or Keep mine. Your changes stay in the editor.
  **Migration required: 300.**
- **Co-managers chosen while creating a WhatsApp group get their saved
  number added to it**, as on the Managers tab, with the same limits and
  the same messages. No migration.
- **Creating a WhatsApp group whose answer was lost no longer invites a
  second one.** The wizard keeps what was entered and says to check Groups;
  the same name on the same number again within 5 minutes asks first
  ("Create another"); and on a Whapi number a group that really was made is
  given to the person who made it. No migration.
- **Every screen that picks a template goes by the row that is sent.** When
  two teammates hold a template of the same name and language, the Compass
  templates, the journey bot's checklist, the automation builder and the
  deal room now show the one the send uses. A template Meta refused, or one
  still waiting, is listed with the reason and cannot be picked (automation
  builder, when automations send from the Meta number; deal rooms). The
  Compass screen and the checklist say Meta refused a row instead of calling
  it approved or waiting, and the journey bot opens its "not available" task
  for one rather than sending it to Meta. No migration.
- **The template form no longer says a header picture is uploaded to Meta.**
  It never was; the hint says what to do instead. No migration.
- **A stage move no longer undoes someone else's.** If the case moved
  while the "Move stage" window was open, the move is refused, the window
  shows the stage the case is in now, and nothing changes until you pick
  again. An open case page also reads the case again when you return to its
  tab after more than a minute (never under an open window). No migration.
- **The case page's open Conversation tab shows new messages.** It asks
  every 30 seconds, and when you return to the tab, whether anything is new,
  and reads the conversation again only then (the asking is not recorded in
  the case's view audit; the reading is, as before). Someone reading older
  messages keeps their place, and unsent text and files are left alone. No
  migration.
- **Two people pressing "Request documents" no longer send the customer the
  same request twice.** A request made within 10 minutes of the case's last
  one asks first: "Requested by … at …. Send again?".
  **Migration required: 297.**
- **A template kept only here can be submitted to Meta.** Settings →
  Templates offers "Submit to Meta" on a row Meta does not have (it asks
  first), and the answer lands on that row, also when a teammate holds one
  of the same name and language. A row with a media header says why it
  cannot go from here. Only Meta's refusal of the template is kept as one:
  when Meta already has it, or does not answer, nothing is saved and the
  screen says to press Sync. No migration.
- **The automation builder asks for a template's values**: one field per
  placeholder of the body and of a text header, with the filled text below.
  Values saved under other keys show in their fields too, and an edit keeps
  them. No migration.
- **"Time-Based" and "Conversation Assigned" automations say they do not run
  yet.** Nothing ever started them: they are disabled in the builder, cannot
  be activated, and one that is on shows "On, but never runs". No migration.
- **An automation's "Send template" never sends a literal `{{1}}`.** A step
  whose template has a placeholder (body or text header) without a value
  fails with the reason in the run log, and an automation with one cannot
  be activated. Values saved under other keys (a list, keys counted from 0)
  go by position, and any other shape counts as no value. No migration.
- **"Assign to a specific person" skips someone who left** (deactivated, not
  staff, or no longer in the workspace), with the reason in the run log,
  instead of giving them the chat. No migration.
- **A "Contact field" condition whose read failed** fails its step instead
  of taking the "no" branch, and the field is picked from a list (name,
  phone, email, company); an unknown saved name cannot be activated. No
  migration.
- **Automations honour "Do not contact".** A customer marked so is sent no
  automation message (text, buttons, list, template), not even right after
  they wrote; before, only "opted out" was checked. No migration.
- **Groups: removing somebody WhatsApp shows without a number is reported.**
  Their phone stayed in the group and nothing was said; now the person who
  removed them is told to check the group (normal and submission groups).
- **Groups: a join request no longer rings only a deactivated login.** Live
  managers are rung; with none, the owners and admins.
- **Groups: every way of adding or messaging people has the hourly limit.**
  Creating a group, sending the invite link and a manager's saved number
  now spend the same limits as adding members (60 people an hour per person,
  120 per number), and one number creates at most 10 groups a day.
- **Groups: Sync no longer believes an empty or damaged list.** A gateway
  that has just re-paired answers with no groups, and every group on the
  number was marked "left" and refused sends. An empty list, a row that
  cannot be read or a list short of its own total now marks nothing, and
  the person is told. A number that really left everything is recorded by
  a second Sync ten minutes to an hour later.
- **Numbers typed in Arabic digits work.** Contact search, the inbox,
  groups and forward searches read Arabic-Indic and Persian digits as 0-9,
  and a number typed or imported with them keeps its digits.
- **The "task assigned" bell gives the due time in the workspace's time
  zone**, not in UTC. **Migration required: 298.**
- **The in-call task list says when there are more** than it shows, links
  to the customer page, and loads the next ones after a tick.
- **Contact search no longer loses customers behind a filter.** Searching
  Contacts with a chat tag, a lead source or (for a team leader) "my own"
  took the best 200 matches first and filtered those, so a customer past
  them vanished. The filters now narrow the search itself; a search that
  finds more than it lists says "First 500 matches".
  **Migration required: 298.**
- **Settings → Templates says what happened to a saved template:** submitted
  to Meta, saved for linked numbers only, or refused by Meta, with Meta's
  reason in the message and on the row. It always said "Submitted to Meta".
  An edit says it is not sent to Meta, and no longer clears a refusal. No
  migration.
- **A campaign on the Meta number is refused when Meta refused its
  template**, with Meta's reason: when the API creates it (409, code
  `template_refused`), when it is resumed, and when its time comes. It then
  shows as failed instead of failing every recipient or coming due again;
  Resume works once the template is accepted. A template that could not be
  read is tried again. No migration.
- **The template delete dialog is true:** the template is removed from this
  CRM only. It stays at Meta, and Sync brings it back unless it is deleted
  in WhatsApp Manager. No migration.

- **A case's Conversation tab shows the newest messages.** In a group with
  more than 1,000 messages it stopped at the first thousand, so a new
  message or the agent's own reply never appeared. It now shows the newest
  200 and links to the group for the rest; the case timeline does the same.
- **"Request documents" no longer says a request was not sent when nobody
  knows.** When WhatsApp's answer is lost (a timeout, a server error, the
  browser's own connection) it says "It may have been sent. Check the
  Conversation tab before sending again." The documents stay listed as
  missing.
- **Reminder suggestions read times better.** "tomorrow between 2 and 4"
  and "call sunday 11" now give the hour named; "don't call tomorrow" and
  rates or terms such as "3.5 at 12 months" no longer suggest a reminder
  (English and Arabic).
- **A failed filter change no longer leaves the old figures under the new
  filter.** The funnel report and Team activity now show figures only under
  the filter they were fetched for; after a failed load the error with Retry
  stands alone.
- **Token usage card is translated.** Every text on it now follows the
  workspace language (English, Arabic, Korean), dates included.
- A question is no longer lost when the customer's next message is taken by
  something else (a keyword automation, a Flow, a journey, a case rating):
  the AI agent left the question to that message's reply, which never came.
  The chat is now pinned as Important and the bell rings. No second reply
  is sent and nothing is spent on the model. An ordinary answer to a Flow or
  a journey leaves no AI outcome of its own, and a "hi" sent after the
  question was answered flags nothing.
- Flows, campaign journeys and automations' message steps no longer answer
  in a chat that is not a sales chat (an HR chat, another department's
  inbox, a message on an HR line), as the AI agent already did not. The
  internal steps of an automation (assign, tag, deal, webhook, team chat)
  still run. If the check cannot be read, nothing automatic is sent.
- **Home screen figures that looked exact but were not.** A task list cut at
  200 now shows "200+" and no "due today" figure; the Hot, Upset and Pinned
  tiles count the chats the list they open shows (other people's personal
  chats and department chats no longer inflate them); the pipeline ring is
  drawn when one stage holds every deal; a failed phone-system count no
  longer hides the Calls card and row; the WhatsApp numbers card leaves out
  staff's personal numbers. No migration.

- **Settings → Templates says which templates Meta does not know yet**
  ("Not linked to Meta yet, press Sync"), when a Meta number is connected. A
  refused one keeps showing its reason. No migration.
- **A template Meta refused is not used where only its status was looked
  at.** The campaign wizard shows it with the reason and it cannot be chosen
  when campaigns go out on the Meta number, and a Compass update never uses
  one. No migration.
- **The template that was picked is the one that is sent.** Two teammates
  can each have a template of the same name and language, and the server
  sent whichever came first. It sends the picked one, and where nothing
  picks a row (campaigns, automations) the one Meta approved. No migration.
- **A new template cannot take the name of one Meta already has.** Saving
  one under an existing name and language dropped the first one's link to
  Meta and showed it as approved, and no Meta chat could send it until the
  next Sync; it is now refused with a clear message. A template Meta refused
  can still be submitted again and keeps its reason until Meta answers, and
  one Meta accepted keeps its Meta id when the save then fails. No
  migration.
- **Templates can be reached while an attachment is staged**, from the
  same "+" menu, and the attachment stays as it is. No migration.
- **A template sent from the customer page no longer says "sent".** It says
  it was handed to WhatsApp, with a button that opens the chat, where a
  refusal by Meta shows under the message. No migration.
- **"Failed to send" and "Failed to send template" are in the app's
  language**, with the reason after them. No migration.
- **Editing a template no longer shows it as approved again** when Meta
  had rejected, paused or not yet reviewed it. No migration.
- **A chat offers the templates it can send.** The list showed every
  template marked approved whatever number the chat sends from: one Meta
  had refused was offered in a Meta chat and failed, and one waiting at
  Meta was missing on linked numbers, which do not need Meta. A Meta chat
  now shows the ones that cannot be sent with the reason. No migration.
- **Deal values in different currencies are no longer added together.** The
  home pipeline card, the owner's CSV, the board's column totals and its
  analytics show "AED 200,000 + USD 100,000" when there is more than one
  currency, and one amount, in the deals' own currency, when there is one.
  A deal created without a currency takes the workspace's default currency
  instead of USD; existing deals are not changed. **Migration required: 296**
  (extended).
- **The home "New chats today" card no longer lists personal WhatsApp
  numbers**, and is not shown when only personal numbers are connected. No
  migration.
- **A message that failed to send no longer counts on the home screen.** It
  counted as the answer in "First response time" (the card and the owner's
  CSV) and was drawn as an outgoing message. Both figures can change for past
  days. **Migration required: 296** (`296_home_figures.sql`).
- **Speaking to a customer closes their missed-call task also when the call
  rang several extensions**: the one that did not pick up had counted the
  call as still owed, so nothing closed the task. A number several contacts
  share no longer closes another contact's task, and a task someone opened
  again stays open. No migration.
- **A video call no longer ends on two refusals with a dropped network in
  between**: only two in a row end it, and a failed account read is "try
  again" (503), not a refusal. No migration.
- **Push notifications open the right screen**: a meeting reminder opens the
  meeting, a calendar invite or reminder the event, a group's join request
  its requests tab, a message that could not be processed Settings ->
  WhatsApp, a personal number's alert Settings -> Profile, handed-over work
  the inbox, a task without a customer the calendar. They opened the
  notifications list (an admin's personal number: the company numbers).
  **Migration required: 295** (after 294, any build).
- **A colleague who was only consulted during a call is not counted as
  having answered it**, so they do not see the call or its recording and
  cannot write its note. The person it is handed to still can. No migration.
- **"Today" and "Older" on the Calls screen are Dubai's days**, also for
  someone whose computer is set to another time zone. No migration.
- **The call reports start the day at midnight in Dubai**, also for
  someone whose computer is set to another time zone: their report days
  held other calls than everyone else's. No migration.
- **The call card and window say when some details could not be loaded**,
  with Retry, instead of showing "None" for a deal or last message that
  failed to load. And they stop asking for a call's customer after it has
  ended, so what was shown during the call stays. No migration.
- **A call that was picked up, then sent on to someone who did not take
  it, is on the Missed list.** Both call reports counted it as missed while
  the list, the customer page and its month figures did not. No migration.
- **After a transfer, the other person can name the customer too.** The
  contact picked on the incoming-call card (or just created) was refused
  for everyone but the call's one person; anyone who answered may now fill
  a call's empty customer. Changing the customer of a call that has one
  stays with its person and team leaders. "My calls" also lists the calls
  you answered after a transfer. **Migration required: 294** (extended).
- **Speaking to a customer closes their missed-call task.** When a later
  call with them is answered (they ring again, or a call back they pick
  up), the open missed-call tasks of that contact or number close with a
  note such as "Spoke at 14:05 (Sara)". **Small change of behaviour: any
  colleague's call counts, not only the task holder's.** A task opened
  after that call began, or one holding a call missed since, stays open.
  No migration.
- **The Calls screen no longer stops at 200 calls or goes stale.** "Load
  older" brings the rest, and the list refreshes when the tab is shown
  again, when one of your calls ends, and every minute while it is on
  screen. A refresh that fails keeps the list and says so. No migration.
- **A missed call shows its callback task whoever holds it.** When a ring
  group rang two people, only the one holding the task saw a badge on
  "My missed calls", and the other rang the customer again. Every missed
  call now says "Open: Sara" or "Done by Sara". No migration.
- **Someone deactivated or removed leaves the video meeting they are in.**
  Their seat is closed and their media cut as the admin does it (a check
  every minute catches what that misses), and their own window ends with
  "You no longer have access to this meeting." No migration.
- **An outage no longer ends a live "Start now" meeting.** One is ended
  only when found empty twice, five minutes apart, so a meeting nobody is
  in closes up to five minutes later than before.
- **Removing and re-inviting in a meeting say what happened.** Removing
  someone who leaves at that moment is no longer reported as a failure;
  inviting someone who was removed names them and says to let them back in
  from the people list, instead of "already invited".
- **After a transfer both people can save their call note.** Only one of
  the two who answered could: the other's outcome and note were refused,
  and their wrap-up was never offered again. Everyone who answered a part
  of the call can now write them, and see that call. Reports credit the
  same person as before. One person's note no longer replaces the other's
  unseen: the second save is refused and shows the stored note, and saving
  a note no longer rewrites the outcome. The call window no longer loses
  what it could not save: it stays open and says so, a wrap-up that closes
  by itself keeps the text behind a message until it is opened again, and
  what is typed before the call loads is saved when it does.
  **Migration required: 294**,
  after 292 and before the build.
- **OpenWA numbers past the tenth were never checked.** The gateway takes
  ten requests a second per route; the five-minute status check asked for
  every number at once, so the last ones were refused every time and kept
  an old "connected" or "disconnected". A call the gateway's per-second
  limit refuses now waits a second and asks again (at most three times),
  for status checks, sends and attachment downloads alike; its daily
  pacing limit is never retried. No migration.
- **A message reported failed and then delivered shows as delivered.**
  When WhatsApp reports an error, retries and delivers, the later
  delivered or read receipt now replaces "failed" in chats, WhatsApp
  groups, campaigns and HR automated messages; the error text goes, the
  campaign's failed count falls, and "Retry failed" does not send it
  again. **Migration required: 291**, after 289.
- **Arabic and Korean screens.** The last English texts follow the chosen
  language: chart days and dates, "3 minutes ago", who is online, the
  read-only hints, the calendar's all-day row and the labels screen readers
  use. Dates no longer follow the browser's language. No migration.
- **Phone screens.** Settings → Team chat no longer scrolls the whole page
  sideways, wide tables everywhere scroll inside their own box, and the
  small "how is this calculated" marks are big enough to tap and show the
  keyboard focus. No migration.
- **Templates can be sent from any screen.** Filling in a template's blanks
  could push its Send button off a laptop's or phone's window, with nothing
  to scroll: those people could not send it. The window now scrolls and its
  buttons always show; a tap outside no longer throws away what was filled
  in; a template list that could not be read says so instead of "No approved
  templates"; a double tap sends once. Every dialog in the app stays inside
  the window. On a linked number (Whapi, OpenWA) a template's header value is
  filled in (the customer read a literal `{{1}}`) and its picture goes with
  it. No migration.
- **A failed message says why.** WhatsApp accepts a message and may fail it
  a moment later with a reason; a chat showed only a red mark. The reason
  (the person is not on WhatsApp, Meta could not charge, marketing limit,
  template paused, ...) now stands under the message, for the last 60
  days' failures too, and more of Meta's codes are put in words.
  **Migration required: 292**, after 291.
- **A webhook no longer switches itself off in a bad minute, or in
  silence.** Fifteen failed deliveries in one burst were enough, and
  nobody was told. The failures must now span 30 minutes, and the owners
  and admins get a notification. An event whose webhooks could not be read
  from the database goes back to the queue instead of being lost.
  Removing a number now asks once more when customer messages of that
  number are still waiting to be processed (they would be lost with it);
  a failed read of that count never blocks a removal.
  **Migration required: 293**, after 292; needs a superuser or BYPASSRLS
  role.

### Knowledge base: learn from team answers

**Migration required:** `290_kb_learn.sql`, before the build (as a
superuser or BYPASSRLS role; after 152 and 202).
- New switch under **Unanswered questions** (Settings → AI Agents →
  Knowledge): **Learn from team answers**. Off by default; owners and
  admins switch it on. Names and numbers are masked first, but a name
  nobody saved or a nickname can still get through, so an admin must read
  every draft.
- Once a week it takes open question topics the knowledge base cannot
  answer, finds how people on the team answered them in chat (within
  48 hours, a person's own reply, not the bot, an automation or a
  template; personal chats, HR, IT and accounts chats, HR lines and
  opted-out customers are skipped), and
  drafts one general answer with the workspace's own AI key. "Let me
  check" and greetings are not answers; an answer sent in several
  bubbles is read as one. A topic needs answers from at least two chats.
  AI-written, forwarded and unsent messages are left out, and so are a
  reply that quotes another message and one given after the customer
  asked something else or sent a file (unless it quotes the question). It runs only while the AI assistant is on. A topic the
  AI could not answer is left for 28 days, so the others get their turn.
  The switch shows when it last ran and how many drafts it wrote. A run
  that could not finish (AI off or no key, a failed read, the AI service
  down, out of time, a crash) is tried again within the hour, at most
  three times a day, and the switch says why. At most ten topics are
  asked in any seven days, retries included.
- Before anything is sent, phone numbers, e-mails, IBANs, IDs, card and
  account numbers, case numbers, links, PO boxes, any run of five or more
  digits (also with separators or spelled out), and the names saved in the CRM (contacts and their companies, members, case
  customers, bank contacts) are masked, in English and Arabic. If a list
  or chat cannot be read, or a text cannot be screened, nothing is sent.
  A name that is not saved anywhere in the CRM is not recognised.
- The customer's own question is never stored: the AI writes a general
  one. A question or answer that carries a known name or a number is
  thrown away, and that topic waits 28 days.
- Each draft appears in **Approved answers** with a **Learned** badge
  (filter: **Learned only**) and a note on how many replies it came
  from. It is never approved or sent by itself: edit it and approve it
  as usual. Erasing a customer takes their questions out, and an
  unapproved draft left with fewer than two chats is deleted. A topic is drafted once, again only if its draft is deleted
  or set to Remove.
- The tokens show in AI usage as **Learned answers**.

### Security

- **Translate and the HR assistant no longer send identifiers to the AI
  provider.** Both masked nothing before; every chat call to a provider now
  goes through one place that masks and checks the transfer basis. A
  customer's message is translated with the masks in it; in an agent's draft
  the numbers are swapped for placeholders and put back afterwards, and a
  draft where that cannot be done safely is refused with a message. An HR
  draft that repeats a mask is handed to a recruiter. No migration.
- **A submission group is never an ordinary group.** A submission group
  made by our own number was also listed as an ordinary WhatsApp group,
  where its creator, its managers and their team leaders could read and
  manage it whatever the submission's own list said. Such a row is now
  nobody's, admins included: not listed, not opened, no new messages or
  events stored in it. Submission groups are read and managed only as
  submission groups. The existing rows are hidden, not deleted.
  **A colleague's phone is taken out of a group also after they were
  deactivated or changed role**, and when they have no saved number of
  their own the screen says so instead of nothing. **Migration required:
  299**, before the build; needs a superuser or BYPASSRLS role. Applying
  114, 218 or 286 again calls for 299 again.
- **The old one-shot campaign route is gone** (`POST
  /api/whatsapp/broadcast`). Nothing has called it since campaigns moved to
  the server, and it sent a template to any numbers it was given without
  looking at opt-outs, do-not-contact or quiet hours. Campaigns and the
  public API are unchanged. No migration.
- **Small access points closed.** Case desk: an upload naming a company
  or customer the uploader has no case of waits for a sorter, and company
  contacts and cases are shown only as far as the reader may see them.
  Team chat: only channel admins add to a private channel, bank guests
  included, and a post carries only one's own uploads. Webhooks and quick
  replies are made in one's own name and keep their maker. The recycle,
  new-chat-limit and insight functions answer only for chats and
  customers the caller can see; a deal room name holding a phone number
  in local form is masked for guests; the WhatsApp rate card is not
  readable by bank guests. **Migration required: 289**, after 288; needs
  a superuser or BYPASSRLS role.
- **Attachments and exports.** A download from a WhatsApp gateway stops at
  a size limit instead of being held whole first: 16 MB for the stored
  copy, 2 MB for a profile picture, 100 MB (WhatsApp's own limit) for a
  deal room file and for an attachment opened through the app, which is
  now passed on as it arrives. An answer that unpacks to more than 64 MB
  is cut off. Forwarding takes an attachment only from this workspace's
  own storage or from the gateway of the number that carried it; anything
  else "cannot be forwarded", including a file sent by link through the
  public API. The app opens a Meta attachment only for a customer's
  message, and only with the number that carried it. In every CSV, a
  formula sign after a semicolon, tab or line break, or written in its
  full-width form, is neutralised too. No migration.

- **Who reads automation runs, flow settings and number credentials.**
  The run log of an automation, its steps and the nodes of a flow are read
  by owners and admins only, the people whose screens show them. The
  credentials of a WhatsApp number are no longer readable by any signed-in
  session; the server reads them with the service role after the caller's
  own read has said which numbers they may see. A customer note is always
  the writer's own, on a customer the writer can see, and only its writer
  can change it. **Migration required: 285. Deploy the build first, then
  apply the migration:** the previous build reads the credentials through
  the session and cannot send after it.

### Security
- **Chats and messages are written from a login only the way the app
  writes them.** A chat never changes its contact or workspace; a personal
  chat is started only by its owner on their own number; a person adds
  only their own sent message, and nobody edits or deletes a message or
  deletes a chat (a chat goes with its contact, with that deletion's
  checks); taking a chat off its WhatsApp number needs an admin, like
  moving it to another one. **Migration required: 284.** No setting to
  change and no screen changes. `supabase/ci/verify-chat-integrity.sql`.

- **API keys of someone who left.** When a person is deactivated, removed or no longer an admin, the hand-over
  screens (and a card under the roster for keys whose maker is no longer in the workspace) list the API keys they
  made, with Revoke. Nothing is revoked by itself: an integration may run on a key. No migration.
- **Rules between admins, invitations and API keys.** **Migration required: 287** (apply it before the build).
  Only the owner removes an admin. For 7 days after someone else lowers or removes an admin, only the owner of
  that workspace can set their password or change their details, whichever workspace it is asked from. An
  invitation and an API key can only be made in one's own name, an invitation lasts at most a year, and an API
  key is only ever revoked afterwards. An invitation link is now opened by its token, hashed in the database.
  *After the build is out and no rollback to the previous one is expected*, close the old form:
  `REVOKE EXECUTE ON FUNCTION public.redeem_invitation(text), public.peek_invitation(text) FROM anon, authenticated;`
- **Teams, reactions, notes, deals and unlocks each follow the row they
  hang from (Migration required: 286).** A team's member row belongs to
  the team's own workspace and names live staff of it, and everything that
  asks who a leader leads reads it that way; the same is held on WhatsApp
  routes, broadcasts and their recipients, contact tags and custom values,
  and AI knowledge. A person adds, changes or removes only their own
  reaction. A customer note is edited by its author and deleted by its
  author or an admin. A deal is linked only to a customer, chat, pipeline
  and stage the person can see. A spent unlock is given back only while
  nothing of theirs went into the chat since. Rows that break the team or
  route rule are kept, counted in a notice and ignored.
**Migration required: 283** (`283_chat_media_owner.sql`, after 242). The app
works before and after it; apply it as soon as you update.
- WhatsApp files in Storage (`chat-media`, `flow-media`): a signed-in person
  lists, reads, replaces and removes only the files they uploaded, and
  uploads only where the app's own screens do. Files the server stores
  (received attachments, profile pictures, the voice library) are the
  server's alone. Links in messages open as before. See `docs/security.md`.

**Migration required: 288** (`288_login_email_guard.sql`), with the build.
- A login's email is changed only by an owner or admin, in Settings →
  Members, whatever the sign-in service is set up to confirm by itself: cases
  and submission groups are given to the login that holds an address.

### Case satisfaction

**Migration required: 281** (`281_csat_fixes.sql`, after 263). Apply it
before switching the rating requests on; the app works without it.
- A rating request is no longer sent when the case moved back: an approval
  that was corrected, or a case back before submission or closed without
  one, cancels its request.
- A "3" that answers a staff question is no longer stored as a rating. It
  counts only in the chat the request went to, when nothing else was said
  there since, or when the customer quoted the request.
- A rating with a comment ("1, please call me") is stored and still reaches
  the automations, the AI and the team.
- A request whose sending was interrupted before it left goes back to the
  queue; one that timed out is recorded as unconfirmed, with its message,
  and a reply to it counts. Neither is asked twice.

### Privacy

- **Migration required: 282** (`282_retention_fixes.sql`), before the
  build. Applying it deletes nothing.
- Automatic retention now also deletes the files of the messages it
  removes or blanks, unless something else still uses them.
- Retention works in small batches and continues by itself, so a first
  Apply on years of data no longer fails as a whole. A failed run rings
  the owners once a day, is tried again, and Settings → Privacy shows
  the last run's outcome.

### Team chat

- In a thread, and on a phone, the text box has a row of its own above the
  buttons. It was too narrow to read what you typed.

### Attachments

No migration.
- An attachment on a Meta number that could not be copied (over 16 MB, or a
  short fault) opens from the chat: the CRM asks Meta for it again. It was
  stored with a link that dies within minutes.
- A file a customer sent is shown in the page only when its type is one that
  cannot run; anything else is a download.

### WhatsApp numbers

No migration.
- A restart of the OpenWA gateway is no longer announced as "logged out, scan
  the QR" for every number. A number the gateway calls disconnected is
  reported, and marked disconnected, only when it has not come back five
  minutes later. One that keeps retrying, disconnected and starting in turn,
  counts as disconnected.
- A personal number going down, or coming back, is told to the person whose
  number it is, with where to re-link it (Settings → Profile → My WhatsApp),
  and no longer to the owners and admins.
- When an abandoned QR connect is cleaned up, a personal number is never
  picked as the account's new default number; a shared one is.
- Settings → Numbers, and the question before disconnecting a number, say when
  its chats could not be counted. They showed 0.
- Disconnecting a number whose row could not be read now says so (an error)
  instead of answering that it was removed.
- Connecting a Whapi number no longer skips the duplicate-number checks when
  one of their reads fails (it answers an error), and when the save itself
  fails the channel is pointed back at the callback it had, instead of staying
  on one the CRM no longer knows.
- The first shared Whapi number of an account that only had a personal number
  is now its default number.
- The bell alert for a personal number going down or coming back opens
  Settings → Profile (My WhatsApp) for its holder, whatever their role. It
  opened nothing for anyone who could not edit settings.

### Customers

- **Migration required: 280** (`280_contact_delete.sql`, apply after 262, with ON_ERROR_STOP, and before the build; re-run it after any re-run of 086).
- A customer who opted out or must not be contacted stays so after being deleted or erased: when the number is added again, by anyone or by an import, the stamp comes back. An admin lifting it lifts it for good, also on a number the customer had before. The do-not-contact reason is not kept, and correcting a mistyped number leaves nobody else opted out.
- A customer with an open case, an open deal room or an active submission group can no longer be deleted.
- The delete dialog says what is deleted with the customer (chats, open
  tasks, deal rooms) and what is kept without them (deals, documents,
  cases), and why a customer cannot be deleted. Deleting several leaves the
  blocked ones out, named with their reason, and deletes the rest.

### Public API

No migration.
- A valid key is answered `503 unavailable` with `Retry-After` while the
  database does not answer. It was `401`, and five in a row locked the
  integration's IP out for 15 minutes.
- **Integrators:** `POST /api/v1/messages` now answers `422
  customer_opted_out`, and sends nothing, when the customer opted out or is
  marked do-not-contact, on this contact or on another one with the same
  number. It used to send.
- `POST /api/v1/messages` answers `503 unavailable` instead of `500` when
  the contacts cannot be read.
- Broadcasts skip customers marked do-not-contact, as they skip those who
  opted out. One already on a campaign's list is marked failed with the
  reason.
- A broadcast created through the API and cut off by a restart is continued
  by the broadcast cron, half an hour later, between 08:00 and 21:00 in the
  workspace's time zone. It stayed `sending` until
  someone pressed Resume. This includes ones already stuck, if they were
  created in the last 7 days.
- Continuing, resuming or retrying a campaign sends to a customer saved with a
  local UAE mobile number (`050...`, `50...`) on the full +971 number. Any
  other local number is marked failed and never sent to.
- MCP server: a request that gets no answer in 30 seconds, or an unreadable
  one, is reported as "may have gone through" instead of hanging or
  returning nothing. So is a write whose connection drops, or that a proxy
  answers with an error page of its own (502, 504). `Retry-After` is passed on for 503 as well as 429.

### Importing

No migration.
- Arabic names in a CSV saved by an Arabic Excel ("CSV (Comma delimited)",
  Windows-1256) or as Unicode (UTF-16) are read; they were imported, and sent
  to customers, as "????". A file whose letters are already lost is refused,
  with what to save it as. Contacts import, broadcast lists and AI knowledge
  files.
- The contacts import takes an Excel file (.xlsx, first sheet) as well as CSV,
  with the same preview.
- Dates and percentages in an Excel file are read as the sheet shows them
  (`15/12/2026`, `7.25%`), not as Excel stores them (`46371`, `0.0725`): a
  broadcast sent the stored number. Phone numbers stay plain digits. Also in
  the approved answers import.
- The contacts import no longer duplicates a customer already saved in local
  form (`050...`, `50...`, `9710...`, `00971...`): it counts as already there
  and is listed as "Already a customer (saved as ...)" in the preview.

### Calendar

**Migration required: 278** (`278_calendar_meeting_bells.sql`). Apply it
before the build: the build runs without it, and then offers no admin
delete. After re-running 106 or 108, run 278 again.
- A scheduled meeting that is moved or cancelled rings its invitees, with a
  push they can switch off ("A meeting is moved", "A meeting is
  cancelled"). Nobody was told before.
- A meeting invitation gives its time in the workspace's time zone. It was
  in UTC.
- Someone taken off an event, or off one date of a repeating one, is told
  "You are no longer invited".
- A repeating event that has already started is called "Repeating event",
  not by its first date. An event that is over rings nobody.
- Owners and admins can delete an event whose organiser has left, or cancel
  one of its dates, from the event's pop-up. They can't edit it, and
  private events stay private.
- Moving a meeting and adding people in one save now invites them to the new
  time, not the old one. If the people part fails after the meeting was
  saved, the dialog says so and reloads.
- An all-day event now reminds you at 09:00 the day before, not at 23:50 the
  night before. Its reminder chips are "9:00 the day before", "18:00 the day
  before" and "At midnight". Saved events keep their reminders.
- The calendar no longer drops attendees (and your own reply) on an event with
  more than 1,000 invitees, and ended series are left out of the read.

### Phone

No migration.
- Calling from the CRM: at most 20 calls a minute per person, and the same
  number is not dialled twice by one person within 10 seconds.
- Call-backs, before they are switched on: an unanswered one is tried again
  after 30 minutes, then after 2 hours (it was tried again at once); a
  customer is not rung twice within half an hour, also when they asked twice
  or someone has just called them; when the phone system gives no clear
  answer the call is not placed a second time; one request that cannot be
  dialled yet no longer holds up the others; a number saved with a leading 0
  is dialled correctly, and do-not-contact counts however it is saved.
- Call recordings: a number search finds the call however it is typed
  (`050 123 4567`, `00971 50…`, `+971…`, Arabic digits). Arabic digits were
  refused, and a leading 0 found nothing.
- A customer saved with a differently written number (spaces, a leading 0,
  no country code) is recognised when their number is typed: they can be a
  transfer target, and do-not-contact counts for them.
- A voicemail the phone system does not send answers after 10 seconds
  instead of hanging, and closing the player stops the download.

### AI

**Migration required: 279** (`279_hr_is_line.sql`). The build runs without
it; HR lines are then recognised only while "open a Recruitment chat" is on.
- The sales bot no longer answers HR candidates and colleagues: it stands
  down on a chat with an HR record, in the HR, IT or Accounts inbox, or on an
  HR line. When that cannot be checked it sends nothing.
- The bot no longer also answers a message a meaning-trigger automation just
  answered (one that only tagged the chat, or whose message failed, does not
  silence it).
- Questions kept for the knowledge-gap review are stored with identifiers
  masked, and older ones are masked before they are grouped.
- With a similarity floor or strict grounding set, a knowledge search that
  fails hands the chat to a person. Before, it counted as "no knowledge base"
  or let any keyword hit pass.
- A held AI draft no longer appears on a chat a person took while it was being
  written.
- Re-indexing a document keeps its old index until the new one is ready, and
  says the document is not indexed when the new one cannot be written.

### Cases: timers, snoozes and rules

**Migration required:** `271_case_timers.sql`
- A snoozed case comes back as soon as the customer writes or its stage
  changes, marked "snooze expired". Before, it stayed hidden from
  everybody until its date.
- The document chase stops when the last required document arrives, so the
  case no longer goes overdue with nothing left to ask for.
- A rule on an overdue timer, an idle case or a stage entered now fires when
  its conditions become true later (the bank is filled in afterwards). It
  still fires once. After the migration, rules that missed this way fire on
  the next sweep for cases still overdue or idle.
- A case without a live WhatsApp group (a lead, a submission whose group was
  not wanted, not made yet, or has ended): its "customer reply" timer stops
  when the customer answers in the one-to-one chat. Only groups did this
  before.
- "Customer waiting" is now **Waiting for the customer**, on the cases list,
  its filter and the home page: the flag means we wait for the customer.

### Compass notifications and cases: five fixes

No migration.
- A Compass notification is no longer sent 1:1 to a customer who opted out
  or is marked do-not-contact: it answers 422 `customer_opted_out`, as in
  the group. When the contact cannot be read it answers 503
  `contact_lookup_failed` and sends nothing, for a text too. The opt-out counts on any
  contact the phone matches, such as an older one saved without its
  country code.
- A Compass notification that WhatsApp may already have is never sent
  twice. After a timeout, a gateway error or a restart mid-send, the answer
  is 409 `delivery_unconfirmed` (don't retry; check the chat). A definite
  refusal can still be retried with the same key, and so can a send that
  stopped before WhatsApp was called.
- A Compass notification whose outcome was never learned shows as `failed`
  with `delivery_unconfirmed` in the API, and as **Not confirmed** on the
  Compass screen. It stayed "Sending" for good. While it is being sent it
  is plain `sending`.
- A Compass notification that stalled for over two minutes and was sent by
  a retry stays `sent`: the first request's late failure overwrote it, and
  the next retry sent the message again.
- A send whose connection to the gateway never opened (DNS, refused, a bad
  certificate) counts as not sent, on every provider: the Compass key and
  the inbox's Retry work again. It was "may have been sent".
- A status Compass sends for a case that is already closed is answered with
  `case_status_applied: false` (`case_status_reason: "case_closed"`). It
  looked applied.
- A rating request is kept for an hourly retry when the chat or contact
  cannot be read. It was refused for good, with the wrong reason.
- A case's due date out of range is refused before anything is saved. The
  other fields were saved and the screen showed an error.

### Team chat: names of people who left, and mentions in an edited message

**Migration required:** `277_chat_people_and_mentions.sql`
- Messages, direct messages and member lists of someone deactivated show
  their name again; it read "Unknown" for everyone. Deactivated people
  are still not offered for a new message, a channel or a mention, and no
  longer as a forward target. Someone removed from the workspace still
  reads "Unknown".
- Mentioning someone by editing a message now notifies them, once. Taking
  a mention out of a message clears its badge.

### Team chat: an open thread catches up

No migration.
- A thread left open while the laptop slept or the connection dropped now
  reads itself again: replies sent meanwhile appear, edits show their new
  text, and deleted or removed replies show as such. Before, they stayed
  missing until the thread was closed and opened again. If that read
  fails it is tried once more after a few seconds. A reply that
  arrives while a thread is opening is no longer lost either.
- A thread with more than 200 replies has a **Load older replies** button.
- The thread follows new replies when scrolled to the bottom, and keeps
  its place for someone reading further up.
- A thread that cannot be read says so, with **Try again**, instead of
  saying the message is not available.

### Team chat: a message is posted once

**Migration required:** `276_chat_post_once.sql`
- When the connection dropped as a message was sent, the message could be
  posted while its author saw an error. Pressing **Send** again posted it
  a second time and notified everyone twice, or, with files or a voice
  note, failed although the message was there. Sending it again now shows
  the message already posted. A changed message is sent as a new one, and
  so is one whose first copy was deleted meanwhile, or a voice note sent
  again as a reply to another message.
- A message still being sent when its author switches channel and comes
  back no longer stays in the box as if unsent.

### Team chat: nobody falls out of a direct message

**Migration required:** `273_team_chat_fixes.sql`
- A direct message between two people can no longer be left. The other
  side kept writing as normal and the one who had left heard nothing.
  People who had left one are back in it, with what they missed unread
  (not where the direct message rules block the two). A
  direct message of three or more people can still be left; opening it
  again with the same people brings everyone back.

### Settings saved from an old tab, and older notifications

No migration.
- **Departments**: turning one switch changes that switch only. It sent the
  other one as the screen had loaded it, so a page left open could undo
  another admin's change (and give HR staff the sales areas back). If the
  current settings cannot be read, nothing is saved and the page says so.
- **Response times**: saving sends only what was changed, and the rest keeps
  what is stored at that moment. A page left open sent its whole old form,
  which could switch the feature off and lose another admin's hours. Undoing
  a change leaves nothing to save.
- **Chat assignment**: the same. Who takes turns is saved as the people added
  and removed, so two admins' changes both stay. Where they cannot (the list
  has since become "everyone", or would), nothing is saved and the page says
  so.
- **Response times and Chat assignment**: a page opened before this update
  no longer saves at all. It sent its whole old form and overwrote another
  admin's changes. It is told to reload; the new page says "This page is out
  of date. Reload it and try again."
- **Chat assignment**: choosing "everyone" (untick the last name) is saved
  only when nobody else has changed who takes turns since the page loaded.
  It replaced whatever was stored.
- **Chat assignment**: when the personal limits cannot be read, the page says
  it did not load. It showed nobody as having one. When the open chats cannot
  be read, it says "not available" instead of 0, and the **Assign** menu shows
  no figures and asks again the next time it opens.
- **Notifications**: the page has **Load older**. An unread notification past
  the newest 100 was counted on the bell and could not be opened anywhere.
- **Mark all as read** stops at the newest notification on the screen. One
  that arrived as it was clicked was marked read without being seen. Older
  ones not loaded are still marked, and the button says so; it waits until
  the list has loaded.

### Lists that were cut short

**Migration required:** `272_live_view_leavers.sql`
- **Live view:** a waiting customer whose chat belongs to someone who was
  deactivated or removed counts as unassigned. They were in no figure, so
  the screen said all clear.
- **Missed calls:** the callback labels are read for missed calls of the
  last 7 days only. With more than 200 open tasks of any kind, today's calls
  lost theirs and a returned call looked untouched. When the tasks cannot be
  read the screen says so; it listed every call as untouched.
- **Missed calls and HR tasks** say when only the first 200 tasks are shown.
- **My worklist** reads up to 1,000 open cases and says when there are more.
  It read the first 200 before the person and team filters, so in a large
  workspace a person's own cases could be missing.
- **Recycle:** a page past the end goes back to the first (it showed no
  customers), and two quick changes no longer end on the first one's answer.
- **Custom fields:** a list that could not be read says so, with Try again;
  it said there were none and let a second field of the same name be added.
  A rename or delete that changed nothing says so.
- A campaign's downloaded list has its times in Dubai time (it was UTC, four
  hours early), every export's file name carries Dubai's day, and the funnel
  export shows "Unnamed" for someone who left or a number without a label,
  as the screen does. It printed an internal id.

### AI drafts, templates and groups: no second copies, no lost state

No migration.
- A held AI draft whose send may have reached the customer (a timeout, a
  gateway error, a message that could not be saved) is no longer offered
  again: the banner says it may have been sent and to check the chat. One
  more click sent it twice.
- When that happens the chat stays in **Important** (the pin was cleared
  when Send was pressed), and the text you sent stays on the screen with a
  **Copy** button, so it can be checked or sent again by hand.
- **Send** and **Discard** act on the draft on your screen. When the AI has
  held a newer one meanwhile, nothing is sent or discarded and the banner
  shows the newer draft. A tab opened before the update asks for a reload.
- A template Meta flags or reinstates stays usable, and an event that is
  not a status changes nothing. Both used to set the template to pending,
  so every sender refused it until somebody pressed Sync. A template
  deleted at Meta becomes disabled.
- A WhatsApp group whose gateway answers without its people keeps the
  people it had. They were all removed and put back by the next good
  answer, which made staff an admin had removed managers again.
- Adding more people to a WhatsApp group than the hour still allows adds
  the ones who fit and offers the invite link for the rest. It added
  nobody, and used up the hour.
- **Sync templates** disables a template that was deleted at Meta (when
  all the account's Cloud API numbers share one WhatsApp Business
  Account). It stayed approved, and every send of it failed.

### HR automated messages are safe to switch on

**Migration required:** `275_hr_automsg_still_true.sql`
- A queued HR message is cancelled once its reason is gone: an interview
  invite when the candidate left that stage, a "we haven't heard from
  you" nudge when the candidate replied or somebody wrote again. Before,
  one held for quiet hours went out the next morning all the same.
- "STOP" written in a closed HR chat, or in the department inbox, is now
  recorded; a stamp that fails is tried again and reported in the log.
- A second message sent through the web form within ten minutes is added
  to the open "New web lead" task. Before, the visitor saw "ok" and it was
  stored nowhere.
- Journey bot: a marketing message no longer goes to a customer marked
  "Do not contact", and a message held for quiet hours is dropped when the
  customer wrote in the night or their journey moved on. Nothing more than
  a day overdue is sent (the bot had been switched off, say). Timers that
  fell due while it was off still fire one after another when it is
  switched on again: look at the open journeys first.

### Deal rooms: a bell for a customer's message, and a screen that catches up

**Migration required:** `274_deal_room_bells.sql`
- A customer's or bank's message in a deal room now rings the bell (and the
  phone, if push is on) of the staff in the room, and of the owner or admin
  who opened it. Nobody was told, so the 24-hour window could close unseen.
  One bell per room until it is read; opening the room reads it.
- A STOP in a deal room is tried again when the database fails for a moment;
  if the contact still could not be marked, the log says so for follow-up.
- A deal room left open while the laptop slept or the connection dropped
  now catches up by itself: messages, the room's status and the reply
  window were stale until something else changed. However many messages
  were missed, the list has no hole in it.
- Messages that could not be loaded say so, with Try again, instead of
  showing an empty group.
- A message to a deal room whose outcome WhatsApp did not confirm (a
  timeout, a dropped connection) says it may have been sent and to check
  the group first. It said it could not be sent, so the group got it twice.
- A message WhatsApp accepted but the CRM failed to record is recorded on a
  second try, or the sender is told it will not show here.

### Voice notes: one tap to record, one tap to send

No migration.
- Tap the microphone, speak, tap **Send**. **Listen first** stops the
  recording to hear it before it goes. Before, it took "Stop and attach"
  and then a second Send, beside a microphone that was only a picture.
- The same in every chat: WhatsApp groups and submission groups have the
  microphone beside the box, team chat has the same two taps, and the
  WhatsApp conversation on a case's page, which took only text, now takes
  voice notes and files too.
- The **More** menu has **Record a voice note** and, apart from it,
  **Saved voice notes** (it was called "Voice notes"): the ready-made ones
  everyone can send. Its window says so, and leads back to recording one
  for this customer only.
- Voice notes in groups and on the case page play like those in the
  inbox, with the waveform and the speed, not in the browser's own player.
- A voice note goes only to the chat it was recorded in. Leaving a
  customer's chat while recording stops it and keeps it there (in a group
  or in team chat it is discarded); leaving after Send does not stop it.
  Before, the recording ran on under the next chat.
- A recording that could not be uploaded is kept, with **Try again**. It
  was lost.
- When the microphone does not open, the message says why (blocked, none
  found, in use by another program) and what to do; while it opens, the
  screen says so.
- The microphone and its audio are closed after every recording. They were
  not: a second tap while it opened left the microphone on, and after a
  few recordings Safari refused another.

### Case files: a replaced document can come back

- A document replaced by mistake can be used again: open a document's
  versions on the case's Documents tab and choose "Use this one again".
  It becomes the newest version and is checked again; the current one
  stays until it passes.
- A file already filed as one document is no longer moved silently when it
  is attached or uploaded again as another: the screen says what it is
  filed as and offers "Move it here".
- An earlier version that would fail its checks now (it expires too soon,
  say) is not used: the screen says which check, and the current file and
  the assembled case file stay.
- Two people filing one file as two documents at the same moment: the
  second is told what it was just filed as.

**Migration required: 270.** Apply
`supabase/migrations/270_case_file_fixes.sql` (after 181) before the new
build. The previous build keeps working on it.

### An alert when the site is down

No migration. `.github/workflows/uptime.yml` checks the site from outside
every 15 minutes once the repository variable `UPTIME_URL` is set
(docs/monitoring.md).

### Settings: a failed load is never saved over the real settings

No migration.
- Response times, Chat assignment, Departments, the AI configuration and
  Quick replies show an error with Try again when they cannot be loaded.
  They used to show the defaults (or "not set up", or an empty list), and
  the next Save replaced the real settings.
- Two admins can no longer overwrite each other's Team activity limits or
  AI configuration: the second save says the settings changed and reloads
  them. The limits are read again each time their dialog opens.
- A template synced from Meta cannot be edited here: edit it in Meta
  Business Manager, then Sync. An edit here used to show words Meta never
  approved.
- Saving a quick reply that somebody removed says so, keeps the text, and
  Save then adds it as a new one.
- Home: missed calls that could not be counted show "–", not "All clear".

### Phone system: calls whose events were lost

No migration.
- When the PBX could not reach the app, the calls of that time were
  missing. Every 15 minutes the app now looks for them in the last hour of
  the PBX's call records and adds them. A customer call nobody answered
  that ended within the hour opens its usual missed-call task and bell,
  once; every other call is added quietly.
- The silence alert still rings during such an outage: a call found this
  way does not count as an event from the PBX.

### Case documents: a storage hiccup is not a bad document

No migration.
- When the file store does not answer while a document is being checked,
  nothing is marked failed and a customer is never told their document was
  rejected: staff are asked to try again, and a customer's reply stays
  open.
- A document's expiry, and the date on a built case file, count Dubai
  days.

### Automations that wait, and stay where they were

**Migration required:** `269_automation_runs.sql`, before the build.
- A wait inside a condition branch holds the steps after it and the steps
  after the condition; they used to run at once. A step that fails in a
  branch ends the run as failed.
- Saving an automation keeps its steps, so a customer who is waiting
  continues at the right place and gets no step twice. If the wait itself
  was removed, the run ends with the reason "automation changed while
  waiting".
- When two admins edit the same automation, the second to save is told
  that it changed.
- A failed database read no longer ends a waiting run: it is tried again,
  at most five times. A run cut off by a restart ends as "interrupted"
  after 30 minutes and is never run again.

### Phone system: transferred calls and ghost calls

No migration.
- A transferred call keeps the recording of its longest answered part;
  it kept only the first, often the few seconds before the transfer.
- A ringing report that arrives as the call ends no longer leaves a call
  on screen that never goes away.

### Submission groups: the whole chat

No migration.
- A submission group's chat has "Load older messages": only its newest 200
  could be reached. Older messages already loaded stay through live updates.
- Closing a group takes out the members WhatsApp hides too. When someone
  could not be removed, the group is not recorded as closed, its number
  stays in, and the page says how many are left; the cron tries again.
- Closing a group takes hidden members out too, is tried again every 30
  minutes while somebody is left, and after a day our number leaves anyway.
- A group waiting to be created for a customer who opted out, or is marked
  do-not-contact, says so instead of showing "being created" for ever.
  Retry works once that changes.
- The Cases list refreshes when its tab is shown again after a while and
  after a lost connection, keeping the pages already loaded. A "Load more"
  that fails says so.

### Push notifications that stay with the right person

No migration.
- A few minutes without a connection to the push services no longer
  removes every staff device for good.
- On a shared computer, the next person to sign in no longer sees the
  previous person's notifications, also when that session simply ended.
- A device the server lost is registered again on the next page load, so
  the switch says "on" only for a device that is.
- Notification settings that could not be loaded show an error with
  Retry; they used to open as "everything on, no quiet hours" and the
  next change saved that.
- A change made just before leaving the settings is saved, and quick
  changes save in order.
- "Send test" answers for your own notification, and says so when quiet
  hours hold it.
- Meeting, calendar and task alarms are not delivered more than 30
  minutes late.
- The pipeline chart shows its error when the stages could not be loaded.

### Conversation flows that stop, and never repeat a step

No migration.
- A flow whose menu cannot be sent ends instead of swallowing the
  customer's next messages.
- Switching a flow off stops the runs in progress at the customer's next
  message.
- Two quick messages no longer send the next step, or a repeated menu,
  twice. While one message's steps are still going out, another message
  in the same flow is not answered by the flow.
- A message to another of your numbers is no longer taken as an answer to
  the menu a flow sent from this one (a tap on that menu still is).
- A hand-off keeps the person already on the chat, skips someone who has
  left, and rings the admins when the chat could not be updated.
- The timeout sweep reads every run, and keeps the run of a customer who
  answers during it.
- A flow sends nothing to a customer who opted out or is marked
  do-not-contact: its run ends and no new one starts.

### Reminders that were missed, and figures without personal chats

**Migration required:** apply
`supabase/migrations/268_reminders_and_numbers.sql` before the build.
Additive for the previous build; nothing already late rings on applying it.
- A reminder the server missed (a restart, a database stall) still rings:
  a task up to 12 hours late ("Overdue"), an event or meeting up to 30
  minutes late and never after its end. Never twice.
- A phone reminder held through quiet hours is dropped when the task has
  been finished or handed to someone else by the morning.
- Team activity and the home dashboard no longer count personal (HR)
  WhatsApp numbers and chats, and the dashboard's response time counts
  only replies by a person, not a bot's or an automation's.

### Submission groups: later statuses, questions after the end, delivered sends

**Migration required: 267** (apply before the build).
- A status Compass sends after a submission's group has ended (a
  correction, "disbursed" after "approved") is stored on the group and
  shown on the case timeline. It never reopens or re-decides the case.
- A customer who writes into a group that has ended but is still open on
  WhatsApp rings the agent and coordinators who were in it (else the
  case's agent, else the admins), at most once per 30 minutes, and counts
  as unread until that notification is read.
- A message or attachment shown as failed because WhatsApp's answer was
  lost turns into sent when WhatsApp reports that it went out.

### Forwarding and reactions that match WhatsApp

No migration.
- Forwarding to several chats reports each one: a chat that failed no
  longer hides the ones already sent, and a copy whose outcome nobody
  knows says so instead of "failed".
- A reaction replaces a colleague's on the same number, as WhatsApp does,
  and is refused when the number that carried the message is gone.

### Hand over the work of a person who leaves

**Migration required: 266.** Apply `supabase/migrations/266_member_handover.sql`
before the build. Additive for the previous build.
- An owner or admin can move a person's company chats, open tasks, open deals
  and customers to a colleague in one go, and see what each deactivated member
  still holds (API only for now; the screens follow).
- The colleague gets one notification with the counts, not one per item, and
  the audit log records the handover. Personal WhatsApp chats never move.

### Guards on roles, ownership, erased files and late messages

**Migration required:** apply `supabase/migrations/265_guards.sql` before
the build. Additive for the previous build.
- What a workspace granted a person (review all calls, a personal
  WhatsApp number, the department) no longer comes back when they are
  removed and invited again.
- A role change and a transfer of ownership at the same moment can no
  longer leave a workspace without an owner.
- For 7 days after an admin's role is lowered by someone else, only the
  owner can set their password or change their login email.
- Erasing a customer deletes the files they sent in WhatsApp groups.
- A customer message processed late no longer replaces a newer message
  as the chat's preview.

### HR automated messages are not sent again after a timeout

No migration. A WhatsApp send that timed out, lost its connection or got a
gateway error (5xx) may have been delivered, yet was sent up to 3 times. It
is now marked "not confirmed" and never resent; only a failure after which
nothing can have been sent (a rate limit, a number not ready, a refused
connection) is retried. Check "not confirmed" messages in HR → Automated
messages after a gateway outage.

### AI answers that were cut off are never sent

No migration. When the AI provider stops before finishing an answer (the
length cap, a refusal, a content filter), the half answer is no longer sent
as if it were complete: the bot hands the chat to a person (after one retry
on the workspace's model when a smaller or larger one failed), and a draft,
a translation or an HR draft shows an error instead. OpenAI reasoning models
now have room for their hidden reasoning besides the reply, so a reply may
use more tokens on the workspace's key.

### Contact import and pipeline fixes

No migration.
- Contact CSV files keep quotes and apostrophes in names, and a line break
  or comma inside a quoted cell no longer breaks the row. `;` and tab
  separated files are read too. A row that cannot be read is listed with
  its line number.
- The contact import checks the file's own numbers (it stopped at the
  first 1,000 contacts), says before importing how many are new and how
  many are already there, lists every row it could not import with the
  reason, and asks before closing while it runs.
- The pipelines board shows every deal (it stopped at 1,000). When the
  deals cannot be loaded it says so with a Try again button.
- Editing a deal saves only the fields you changed, so it no longer undoes
  a colleague's change, and a board refresh no longer clears what you typed.

### A person who leaves takes their personal WhatsApp number with them

No migration.
- Deactivating or removing a member disconnects their personal WhatsApp
  number in that workspace. If the OpenWA server does not answer, the
  person is still deactivated and the admin is told to finish there.
- Nothing from a personal number is recorded once its owner is
  deactivated or no longer a member: messages, receipts, what they type
  on the phone and the history import. Company numbers are not affected,
  and reactivating someone reconnects nothing.

### A failing chat-history import no longer holds up the others

No migration.
- A personal number's import stopped by an error waits five minutes
  before its next try, so other people's imports run meanwhile.
- A chat the database refuses three times is left out and the import
  finishes; characters the database cannot store are removed.

### Limits on what reaches a customer's group, and on uploads

No migration.
- Deal rooms: only staff can send a template to the customer's group (a
  bank guest's composer closes with the reply window), and sends are
  limited to 30 a minute per person and 60 per room.
- Submission groups: a message nobody answered for is looked up before
  the words are given back, so it is not sent twice.
- WhatsApp groups: at most 60 people an hour added per person and 120 per
  number, and every group action refuses a department kept out of the
  sales areas (some only checked on the screen).
- Case desk: an upload is refused to anyone below agent before the file
  is stored, is limited to 60 a minute, and leaves no file behind when it
  is refused.
- Web form: with no known client address the limit is per form, so one
  caller cannot close every form.

### Files sent in WhatsApp groups can be opened

No migration. A photo, sticker, video, voice note or document somebody sends
in a WhatsApp group is now copied into the workspace's own storage, as in
one-to-one chats. On an OpenWA number such a file could never be opened; on a
Whapi number it stopped opening after about 30 days. Files received before
this update are not copied, and submission groups still keep Whapi's link.
The download button saves a document under its own name.

### The AI agent respects opt-outs and does not go quiet unnoticed

No migration.
- The AI agent never messages a contact marked do not contact or opted
  out, not even with a hand-off message: the chat goes to a person.
- A reply that failed to send no longer counts as an answer when the AI
  reads the thread.
- When the AI agent fails, or is over its reply limit, the chat is pinned
  as Important and the bell rings once, instead of nothing happening.
- Two quick questions inside a flow get one AI reply, not two.

### Group chats that stay current and never send twice

No migration.
- A WhatsApp group message that timed out is shown as "may have been
  sent" with Copy and Discard, not put back into the composer: sending it
  again could put it in the group twice.
- Your own attachment in a group on a linked number no longer reads
  "unavailable" when WhatsApp's echo arrives first.
- An open group or submission group chat catches up after sleep or a
  dropped connection, is marked read only while it is on screen, and a
  failed load has a Retry.
- A deactivated manager no longer blocks every change to a group's
  managers.
- A team chat channel (or the channel list) that could not be read says
  so with a Retry, instead of looking empty.
- The team chat badge no longer re-reads whenever anyone reads anything.

### The AI no longer sees ID, card or account numbers

No migration. Every message the AI reads (the customer's and ours, in
bot replies, drafts and the knowledge search) is now sent to the AI
provider with Emirates IDs, cards, IBANs, account and passport numbers,
one-time codes, phone numbers and e-mails masked. Salaries and other
amounts are kept, and so is a phone number an agent typed for a draft.
A bot reply that repeats a mask goes to a person instead. A labelled
passport number now counts as sensitive data for the warning reply.

### Webhooks during an outage, and an office behind one address

No migration.
- The Whapi webhook answers 503 (so Whapi sends again) when the database
  cannot be read; it answered 401, as for a wrong secret.
- A message holding characters Postgres refuses is stored on the first
  try.
- The sign-in lock for one address counts 60 failures (was 20): a whole
  office shares one. The limit per person is unchanged (5).

### A lost hang-up no longer holds the call screen

No migration.
- A call whose hang-up never arrived gives way to the next one: a ring
  quiet for 3 minutes leaves the card, and an answered call quiet for 10
  lets a newer call have the window (at 30 it can be closed by hand). A
  call the browser softphone holds is never treated so, and a hidden tab
  stops polling for calls.

### Video meetings recover when the video service drops someone

No migration.
- A person whose connection was slow to start could sit in a meeting
  hearing nobody, with the microphone button failing on every click. The
  call now rejoins by itself, with the microphone and camera as they were.
- Someone only listening keeps the call when the last person they receive
  leaves.
- When the video service could not be reached, the room says so instead of
  blaming the microphone or camera, and offers **Rejoin**.
- The server log names Cloudflare's reason for a refused call.

### Campaigns check opt-outs and quiet hours, finish, and never send twice

No migration.
- **A scheduled campaign continues by itself**, for 7 days after its
  appointment: past 1,000 recipients, after a restart, after quiet hours,
  when its number is connected again, and when the number's daily limit
  has room. The reason it waits is on the campaign page. One older than
  that, or sent straight from the wizard, still needs Resume. **On
  updating, a scheduled campaign of the last 7 days that is still
  "sending" goes on within minutes.**
- A send whose outcome is unknown (a timeout, a restart half way) is
  marked "May have been sent" and is never repeated, by Resume, Retry
  failed or the schedule.
- A campaign with more than 1,000 people is counted and sent to the end;
  it could be closed early, with people left out.
- Only one delivery runs per campaign, however long it takes. A Resume
  pressed while a `POST /api/v1/broadcasts` campaign goes out is refused.
- A database that does not answer no longer marks a scheduled campaign
  failed; it stays due.
- A customer who opts out while a campaign is going out is skipped, and the
  row says why. If the opt-out cannot be checked, the campaign stops with
  the rest still pending.
- A campaign that reaches its quiet hours stops there, with the rest
  pending. **Resume, Retry failed and Send now are refused
  inside the campaign's quiet hours.**

### Screen readers and keyboard: names for every control

No migration.
- Icon-only buttons (contact row menu, paging, remove, show/hide key,
  send, add note and others), the retention selects and both side
  navigations say what they are; buttons whose spoken name differed from
  their visible text now contain it, so voice control finds them.
- A pipeline card is one button. **Enter opens the deal; Space picks the
  card up**, arrows move it, Space or Enter drops it, Escape cancels.

### Text colours are easier to read

No migration.
- Accent-coloured and red text now has enough contrast (WCAG AA, 4.5:1) on
  the page, on cards and on its own soft tint, in light and dark mode and
  every accent. Buttons and other accent fills keep their colour; a solid
  red fill in dark mode is slightly deeper so white text on it reads.
- Inbox: the light-mode green, teal and message time are a little darker,
  the dark-mode time and teal a little lighter, and the AI badge and the
  name on a quoted message read inside a green bubble.
- Notification times, unselected tabs, days outside the month and today's
  weekday in the calendar are no longer too faint.

### Failed reads and missed events are shown

No migration.
- My worklist says which part could not be loaded (HR conversations,
  agent drafts, cases) and offers a retry, instead of "Nothing needs
  action right now". A part that loaded before keeps its rows.
- The customer page says when the open tasks, this month's calls or the
  deals could not be loaded, with a retry, instead of "No open tasks",
  "No deals" or a bar that never ends.
- The HR chat list and team chat (channels, unread counts, the open
  channel) read again after the laptop slept or the connection dropped.

### Fixed: phone events are stored before they are acknowledged

- The Yeastar webhook now answers only once every event of the push is
  stored (one short second try), and with 503 when one could not be, so a
  database hiccup no longer loses a call event the PBX was told had
  arrived. Processing still happens after the answer. No migration.

### Inbound WhatsApp messages survive a failure

**Migration required**: apply 264 (as a superuser or BYPASSRLS role)
**before** the build. Without it the build runs as before and logs
`NOT DURABLE` once.
- A customer's message is stored before the gateway is told it arrived. If
  saving it then fails (database error, restart), it is retried for several
  hours instead of being lost.
- If it cannot be stored at all, the gateway is answered 503 and delivers
  it again.
- One message that fails no longer holds back the others of its delivery.
- A message given up on rings the bell of owners and admins.
- Operators: the retries run in `GET /api/automations/cron`, so that cron
  must be scheduled. `/api/metrics` has `wacrm_inbound_queue_*`
  (`docs/monitoring.md`).

### Submission groups: nothing lost between Compass and the CRM

No migration.
- A status Compass reports that the case could not take now answers an error,
  so Compass sends it again; before, a final status could be lost for good.
- A submission whose case could not be opened gets it with Compass's next
  update, or within minutes by itself; before, it stayed without a case.
- One broken WhatsApp number no longer holds up the groups of the others, and
  closing a group waits while its number is disconnected.

### Submission groups: no second WhatsApp group

No migration.
- When WhatsApp does not confirm that a submission group was made, the next
  try first looks for it on the number and adopts it, and makes a new one only
  when the whole list holds none. After 5 unconfirmed tries it stops, with the
  reason shown, until an admin presses Retry.
- A phone event whose processing was interrupted (a restart) is retried.
  An old one never rings, opens a task or changes a current status: past
  an hour it only completes the call's record.

### Reminders and meeting invites after sleep

No migration.
- A reminder missed while the laptop slept or the connection was down
  (up to 2 hours) rings once when it is back, with the time it was for.
  One already shown or dismissed does not come back.
- A missed meeting invite rings only if someone is in the meeting now.

### Inbox on a bad connection

No migration.
- A reply that was not sent stays in its chat, also after leaving the
  Inbox: "Not sent" with Retry, Copy and Discard when it certainly did
  not go out (offline included), "May have been sent" with Copy and
  Discard when it may have. One that turns out to have arrived goes by
  itself. Leaving the Inbox during a send that then fails puts the words
  back as that chat's draft.
- A chat whose messages could not be read says so with Retry, instead of
  "No messages yet" and the new-chat notices; a failed "load older" has
  a Retry too.

### Editing and deleting customers and deals

No migration.
- **Agents and team leaders no longer see Delete on the contacts list**
  (row menu, right-click, bulk bar), like on the customer page. Admins
  and owners still do.
- Custom fields on the customer page: saving writes only the fields you
  changed, so a failed load or save no longer wipes the others and two
  people can edit different fields. If they cannot be loaded, the card
  says so and offers Retry.
- Editing a contact saves only what you changed, so it no longer undoes a
  colleague's change to another field.
- A save, move or delete that changed nothing (you lost access, or it was
  removed) now says so instead of showing success, a dragged deal goes
  back to its stage, and a bulk delete counts what was really deleted.

### Server log with times

No migration.
- Every line of the server log starts with the time and level
  (`LOG_TIMESTAMPS=off` to leave them bare), and a request that fails
  with an unhandled error logs which route it was, without the query.

### Automations: stopping, opt-outs, Dubai time and failed steps

No migration. What changes for automations already running:
- **Switching an automation off now stops the people waiting in it.**
  When a Wait comes due and the automation is off or deleted, nothing
  runs and the log says "stopped: the automation was switched off".
  Switching it back on before the wait ends lets them continue.
- **Opted-out customers** get no automation message (text, template,
  buttons, list) unless it directly answers the message they just wrote.
  After a Wait, a tag, or a trigger posted to the API the message is
  skipped, the log says why, and the other steps run. If the opt-out
  cannot be read, nothing is sent.
- **"The time is within a window"** now means Dubai time. It used the
  server's clock (UTC in production), so 09:00-18:00 really ran 13:00 to
  22:00 in Dubai. If you shifted your hours to make up for that, set them
  back.
- **Steps whose save failed** (create deal, update contact, assign to a
  person, close conversation, wait) are now logged as failed and stop
  the run, instead of showing success.

### Inbound messages keep the contact's name and find the right contact

No migration.
- An inbound message no longer overwrites a contact's name with the
  sender's WhatsApp name or number. It only fills an empty name or
  replaces the contact's own bare number, and never with a number.
- Two international numbers that share their last 8 digits
  (+971 50 123 4567 and +966 50 123 4567) are two contacts, for messages,
  calls and the API. Only a contact saved without its country code is
  still matched by those digits, and only when it is the one match. The
  API's `to` without a country code matches only a contact saved that way.
- A failed contact lookup is reported as a failure. It used to be read as
  "no such contact" and could create a second contact and chat.

### Sign-in hardening

No migration.
- "Forgot password" tells people to ask an administrator, who sets a new
  password in Settings → Members. It used to promise an email that could
  not arrive.
- Your email in Settings → Profile is read-only; an administrator changes
  it in Settings → Members.
- Changing your own password goes through the server: the sign-in lockout
  counts wrong guesses, and your other devices are signed out.
- A short outage of the auth service no longer sends signed-in people to
  the login page. API calls answer 503 until it is back.
- Automations, flows and quick replies no longer show raw database
  messages when a request fails.

### The open chat keeps its place

No migration.
- The open chat no longer jumps to the bottom on every status change in
  any chat. It scrolls only when opened, on your own send, or when you
  are already at the newest messages; otherwise a button counts what
  arrived below.
- A message still being sent stays on screen when another one arrives,
  and a resync no longer shows it twice.
- A chat left open in a hidden tab stays unread until you look at it,
  and a failed "mark as read" is tried again.

### Screens that catch up after sleep or a dropped connection

No migration.
- **Unread badges, team notes, the bell and the team chat badge** read
  again when the connection returns or the tab comes back after being
  hidden for a while, and retry a failed read. A chat moved out of your
  sight no longer stays counted.
- **Inbox list.** A list that could not be loaded says so and offers
  Retry instead of "No conversations found"; so does a further page.
- **Typing with an input method** (Korean, Chinese, Japanese): the Enter
  that finishes a word no longer sends the message, caption or note.

### Dependencies and repository settings

No migration. Run `npm ci` after pulling.
- Every package with a known vulnerability is updated (`npm audit`: 18 to
  0; the MCP server 9 to 0). The `shadcn` CLI package and its
  dependencies left the install: only its stylesheet was used, and that
  is vendored in `src/app/shadcn-tailwind.css`.
- Scripts read `.env.local` with Node's own loader (they relied on a
  package that was never declared). Node 22 or newer, as before.
- CI checks production packages for high vulnerabilities and builds the
  MCP server; its token is read-only. Dependabot is batched and no
  longer proposes ESLint 10, which crashes the React lint rules.
- Test fixtures hold no real company, person or phone number.

### Case desk: WhatsApp documents reach the desk

No migration.
- A customer's WhatsApp document was offered to the case desk under its
  folder's reference (`TC-000123`) instead of its own id, so every offer
  failed (`[desk] route failed` in the log, nothing else affected) and
  routing could not work once switched on. The desk now finds the
  document by the message it arrived on.

### Two phone dialogs and the Privacy screen

No migration.
- **Phone.** Team chat's New channel and Create workspace opened with
  their right half off the screen.
- **Privacy.** A preview, hold or erase answer is shown only for the
  customer it was asked for, and changing a hold clears the preview.
  Releasing a hold asks first, and a hold that could not be read is said
  so instead of showing "not on hold".

### Contacts, saved views and desk fixes

No migration.
- **Add to campaign** now shows only to owners and admins, on Contacts
  and Recycle; below that it led to a page they cannot open.
- **Contacts list** pages no longer repeat or skip a customer created in
  the same instant.
- **Shared views** no longer carry the search text, and applying one no
  longer changes your own column choice. A view whose chat tag was
  deleted warns you, and is not applied when none of its tags is left,
  instead of showing everyone.
- **Phone numbers** that are really ids (`...@lid`, `erased-...`) show
  as stored, and UAE 800 / 600 numbers no longer get a `+`.
- **Desk.** "Suggest a case" needs the workspace's AI safety switch on
  and is limited to 20 a minute; an impossible date or a NUL character
  in a field is a clear 400, not an error; the document types list is for
  agents and up.

### Cases: search, next step and tray fixes

No migration.
- **Cases search.** Text typed quickly is no longer lost when an earlier
  search arrives, and choosing a bank or other filter keeps the search (and
  the other way round). The box is always visible on phones, a replaced
  search is cancelled, and "Load more" is offered when nothing has matched
  yet but more cases are left to search.
- **Case overview.** "Next step" waits for the documents, says so when they
  cannot be loaded, and never advises a stage move on a case Compass manages
  or to someone who cannot change it.
- **My team** (Cases and My worklist) says when the team could not be loaded,
  with Retry, instead of showing only your own cases.
- **Case desk tray.** File and Dismiss stay disabled until the list has been
  read again.
- **Case reviewer.** One pass starts no new case after 40 seconds.

### Menu, HR and worklist fixes

No migration.
- **HR.** Owners and admins always get every HR tab; if the HR roles
  cannot be read, `/hr` says so and offers Retry instead of staying on
  "Opening…".
- **Menu badges.** A folded group shows the total of its badges, and
  people with the Team inbox see its unread count on the Inbox row again.
- **My worklist.** A failed refresh keeps the customers on screen instead
  of saying nobody is waiting, and a hidden tab no longer polls.
- **Ctrl+K** lists a report the owner granted you, and letters typed in
  an open menu no longer jump to another screen.
- **Phone.** The call window, the meeting "Rejoin" card and the reminder
  card sit above the new bottom bar.

### Inbox: notes, "/" replies and the 24-hour block

No migration.
- **Every chat opens on Reply.** A chat left on Note reopened on Note, so
  an answer for the customer could be saved as a note nobody sent. Note
  now lasts only while the chat stays open.
- **Half-written notes are kept.** Switching chats no longer loses a note:
  its text and the people mentioned come back when the chat and Note are
  opened again, until it is saved or someone else signs in.
- **"/" never goes to the customer by accident.** Enter does nothing while
  the quick replies are loading or none match; Escape closes the list and
  Enter then sends. If the list cannot load, it closes by itself.
- **24-hour block only when certain.** Free text is blocked only where the
  reply surely goes out on the Meta number, judged as the server does: by
  the number the customer last wrote to. The countdown follows the same
  rule. Buttons, lists and library voice notes are refused too once the
  window closes.
- **Smaller fixes.** A double tap on Send no longer starts a recording, and
  the phone's chat actions strip closes by itself.

### Release fixes in the database

**Migration required:** apply `263_release_fixes.sql` after 262, as a
superuser or BYPASSRLS role.

- Taking turns with nobody ticked leaves out people in a department with
  its own inbox or restricted access, so a sales chat no longer lands in HR.
- A submission joins a case desk case only when it is the same company's;
  otherwise it opens its own case and the desk case stays open.
- A document of an unknown customer is no longer filed on a case of an
  unknown customer.
- STOP counts while a reminder is being sent and after a feedback request,
  and cancels the waiting ones.
- Switching response times on no longer rings for customers who were
  already waiting.
- Document reminders past the first 500 files get their task.
- Customers approved since they were declined are left out of recycling.
- Privacy export and erasure find a campaign draft row by the last nine
  digits of the phone.
- An SMS backlog no longer holds back WhatsApp automated messages.
- The reminder template must be approved in the chosen language.

### Privacy: erase and retention fixes

**Migration required:** apply `262_privacy_fixes.sql` after 261, as a
superuser or BYPASSRLS role, before the build. It restates functions of
222, 223 and 225: apply in order, once.
- Erasing a customer no longer deletes a file something else still uses
  (a library voice note, a forwarded file, a template or broadcast
  header, a case document, another customer's message), and never one of
  another workspace.
- The list of files to delete is stored with the request, and the daily
  job finishes a deletion that failed or was interrupted.
- The retention sweep honours a legal hold fully: calls matched by
  number, deal rooms, and WhatsApp groups with the held customer in them.
- A contact whose legal hold was released can be deleted again; one under
  an active hold is refused with a clear message.
- A retention policy without `days` or `action` is refused.
- Erase works for a customer the AI safety checks have read and for one
  in a WhatsApp group: the tables behind both refused what 222 did to
  them, so the whole erase failed.
- A case review that kills its run stops after 5 attempts.
- Docs: an opt-out does not follow an erased customer's number.

### Safer automatic customer messages

No migration. All of these stay off until an admin switches them on.
- **Slower sending.** Case rating requests and desk reminders go out at
  most 5 at a time every 5 minutes, and never past a linked number's
  daily limit of new chats. A rating request over the limit waits; a
  reminder over it is not sent, and the next waits for the usual gap.
- **Opt-outs.** Both check again, right before each message, that the
  customer has not opted out or been marked do-not-contact.
- **Rating replies.** Ordinary messages that start with a digit ("2 years
  in business", "1. Passport", "3 pm call me") are no longer stored as a
  rating. "5 great" is not one either; "5", "5/5 great" and "5, great"
  are.
- **Sorting queue alerts.** At most one task per bank, level and day,
  instead of a new one each time the next upload becomes the oldest.
- **SMS STOP.** When a STOP text could not be recorded the SMS webhook
  now answers 503, so the gateway can send it again.

### Before going live: menu speed, sign-in links, AI check

No migration.
- **Menu speed.** Since the language became per person no screen is built
  ahead of time any more, so Inbox, Contacts, Dashboard, Team chat,
  Settings and My worklist would each have waited for the server on every
  click. The menu, the phone's bottom bar, the HR tabs and the Mine / Team
  switch load their screens ahead again.
- **Sign-in links.** A crafted `/login?next=` address could send someone
  to another website after signing in. It is refused now.
- **AI privacy check.** The check in front of every AI request gives up
  after 1.5 seconds and lets the request through, so a slow database
  cannot hold up a reply.
- **Web form.** Junk posts no longer use up a form's hourly allowance.

### A broadcast draft can only be sent once

No migration. Sending a reopened draft now takes the draft first, so two
people (or two tabs) with the same draft open can no longer both send it.
The second one is told it was already sent or deleted.
- If the send fails before a campaign exists, the draft is saved again.
  If the campaign exists, its own page opens so it can be continued there.
- Saving a draft that was sent or deleted elsewhere says so instead of
  reporting success.
- A draft whose template is no longer approved reopens on the template
  step, and one whose schedule has passed says the time was removed.

### Lead source on API broadcasts

No migration. A contact created by `POST /api/v1/broadcasts` gets
`lead_source` `broadcast`, as the wizard's CSV audience already did.
Contacts created by `POST /api/v1/contacts` without a `lead_source`, and
by `POST /api/v1/messages`, keep none, so a later ad referral can still
fill it.

### Reports count true arrivals

**Migration required:** apply `261_report_counting.sql` after 260, as a
superuser or BYPASSRLS role. No build needed. It restates `funnel_report`
(254) and `chat_tag_report` (255, 256): apply in order, once.
- Chat tag report: moving a chat only between sub-tags (Interested ·
  ADCB to Interested · HSBC) no longer counts as a second arrival at
  Interested, and a chat seen under two sub-tags counts once.
- Sales funnel: it reads the Interested tag's log once instead of once
  per chat, and an unlabelled Meta number shows as unnamed rather than
  by its account id.

### Note mentions reach everyone who can open the chat

**Migration required:** apply `260_note_mentions_match_chat.sql` after
256. No build needed.
- 256 had narrowed who a note can @mention on a company chat, leaving
  out the owner of a personal number (and their team leader) on older
  company chats that sit on that number. Those people can still open
  the chat, so they were silently left out of the mention list and
  never rung. 260 restores the original rule (241): a note can mention,
  and rings, exactly the people who can open the chat. 256 now carries
  the same rule, so re-running 241, 256 or 260 in any order changes
  nothing. `docs/chat-notes.md`.

- Docs: CLAUDE.md split into a short index plus docs/agents/*

### Small follow-ups (checked on the local demo)

- **Fixed:** in Arabic, Groups and Team chat told people to pick from the
  list "on the left"; the list is on the right there. They now say "from
  the list".
- **Fixed:** names and phone numbers in the pipeline contact picker and on
  Recycle keep their order in Arabic.
- **Tests:** Compass marking a contact it created as a `compass` lead (and
  not one it only found) now has a test. Case CSAT was run end to end
  against a stand-in WhatsApp gateway: queued on submission, sent once as
  plain text from the chat's number, the customer's "5" captured, a
  second reply not counted.
- **Tooling:** the "Apply migrations" workflow's check lists 257 and 259;
  `@formatjs/icu-messageformat-parser` (used by the Arabic catalogue
  test) is a declared dev dependency at the version next-intl already
  installs.

### Web form: browsers can submit it

- **Fixed:** the hosted web form (`/f/<link>`) refused every submission
  from a real browser with 403. Its pages told the browser to send no
  referrer, so the browser posted with `Origin: null`, which the form
  rightly refuses; only scripts that set an Origin got through. The pages
  now use `Referrer-Policy: same-origin` (the link still never reaches
  another site).
- **Fixed:** inside an iframe on an allowed website, the "thank you"
  redirect after sending was blocked by the app-wide `X-Frame-Options`.
  The post route now gets the form's own frame headers, as the page does.
  Tried end to end in Chromium: an allowed https site embeds and submits,
  an unlisted site and an emptied list are refused.

### Your own language, including Arabic

**Migration required:** apply `259_preferred_language.sql` (adds
`profiles.preferred_language`, `set_my_language()` and two profiles
triggers). Without it the app still runs: nobody can save a language, and
everyone sees the workspace default.

- **Added:** each person picks English, Arabic or Korean in Settings →
  Appearance → Language. The choice is saved on their profile, so it follows
  them to every device; people who have not picked one see the workspace
  default (`NEXT_PUBLIC_APP_LOCALE`, still build time). Arabic is shown right
  to left, with Noto Sans Arabic for its letters. The Arabic text is
  machine-translated and still needs a native reader (`docs/languages.md`).
- **Fixed (Arabic screens, checked on screen):** the phone menu no longer
  sticks out over the left edge when closed; side panels open from the right;
  switches move the right way; expand arrows point the reading way; English
  message previews and bubbles keep their punctuation and are cut at their
  own end; phone numbers in Contacts and numbers shown as a name keep their
  order; the Appearance mode and colour names, Contacts' Created date, deal
  dates and the Case desk ages ("10 س 32 د") follow the person's language.
- **Changed:** the layout uses logical (start/end) Tailwind classes, so every
  screen mirrors in Arabic. Direction icons flip; charts, phone numbers and
  email fields stay left to right. `scripts/rtl-sweep.mjs` converts physical
  classes and is safe to run again. The funnel CSV export and the global
  error page follow the person's language instead of the build-time one.

### Contacts sort, lead sources, embeddable web form

**Migration required:** apply `257_contact_sort.sql` (adds
`contacts_sorted_page`, SECURITY INVOKER) before deploying; re-runnable.
Without it the three new sort headers are disabled and the list stays newest
first.

- **Added:** Contacts and Team contacts sort by Owner, Assigned to and a new
  Last activity column (company chats only), kept in the URL
  (`?sort=owner|assignee|activity&dir=`) and in saved views.
- **Added:** `lead_source` is filled for contacts created from a broadcast
  CSV (`broadcast`) and contacts Compass creates on a first message
  (`compass`, only if empty). `POST /api/v1/contacts` and the MCP
  `create_contact` tool accept an optional `lead_source`.
- **Added:** the hosted web form `/f/<token>` can be embedded in an iframe by
  the websites on that form's allowed list (Settings → Web form shows the
  snippet). An empty list, an unknown or disabled token, or a failed lookup
  still means no framing. Every other route is unchanged.
- **Changed:** the "Assigned to" column reads company chats only (it used to
  take the assignee of any chat, personal ones included), so it matches its
  sort.

### Tooling: apply a range of migrations

`scripts/apply-migrations.sh FROM TO` applies `supabase/migrations` files in
order with `DATABASE_URL`, one psql call each, stopping at the first error.
It checks the role first (superuser or BYPASSRLS), takes a `pg_dump` backup
into `backups/` unless `SKIP_BACKUP=1`, and tells PostgREST to reload.

### Review fixes

**Migration required:** apply `256_review_fixes.sql` (as a superuser or
BYPASSRLS role) after 255 and before the build. It restates
`conversation_note_user_can_see` (241), `recycle_excluded_among` (251),
`web_form_submit` (249), `assignment_compass_assign` (236),
`chat_tag_report` (255) and `response_escalation_sweep` (237): apply in
order, once (re-running one of those files afterwards undoes its fix).

- **Broadcast drafts are owners and admins only.** A saved draft's
  wizard state, which can include an uploaded CSV audience (phones and
  names), moved from `broadcasts.draft_state` (readable by every member,
  viewers included) to the new admin-only `broadcast_drafts` table.
  Existing drafts are copied across. The state is in PDPL export and
  erase.
- **Note @mentions:** this change was wrong and is undone by 260 (see
  "Note mentions reach everyone who can open the chat").
- **Declined recycling:** the exclusion check answers team leaders and
  up only, and ignores personal-number chats. `docs/recycle.md`.
- **Web form:** never renames an existing contact or fills their email;
  the submitted name and email go in the "New web lead" task. The
  preflight is rate-limited per IP, and a new per-IP-per-form limit (5
  an hour) stops a few addresses using up a form's hourly allowance.
  `docs/web-form.md`.
- **Compass assignment** leaves a chat someone is working
  (`human_engaged_at`), reason `engaged`.
- **Chat tag report:** a grant is deleted when the person is
  deactivated or leaves the workspace, so it does not come back on
  re-add; an unlabelled number shows "Unnamed number ending NN", never
  its phone number. `docs/chat-tag-report.md`.
- **Response-time escalations:** chats already rung at their level, or
  still under target in business hours, no longer crowd out newer waits.
- 237's helper functions are no longer executable by anonymous callers.
- The broadcast recipient CSV download goes through the shared CSV
  builder (formula starts neutralised).

### Reports: sales funnel, chat tag report and CSV downloads

**Migration required:** apply `254_funnel_report.sql`, then
`255_chat_tag_report.sql` (as a superuser or BYPASSRLS role), after 253
and before the build.
- **Sales funnel** (`/reports/funnel`, owners and admins): new chats →
  Interested → case opened → submitted → approved, with declined and
  withdrawn beside, for a chosen period, as counts and conversion between
  stages. Filters: lead source, agent, bank, WhatsApp number. Days follow
  the account's time zone. CSV download. `docs/funnel-report.md`.
- **Chat tag report** (`/reports/tags`): chats per main tag and sub-tag
  (e.g. Interested · ADCB), split by agent, number and lead source, and
  the chats that arrived at each tag in the period. Counts only, never
  chat contents, names or phone numbers. The owner always sees it and
  ticks who else may; a grantee sees workspace-wide counts and gets the
  menu link. Movement counts from the day 255 is applied.
  `docs/chat-tag-report.md`.
- **Reports** (`/reports`) lists the reports the person may open.
- **Owner-only CSV downloads** on Team activity (per person and per
  number for the chosen range) and on the dashboard's figures. Every CSV
  quotes each field and neutralises cells starting with `=`, `+`, `-` or
  `@`.

### Page shell, menu, command bar and phone layout

No migration.
- One title per page: the top bar's title is the only heading; screens
  keep their description as an intro line.
- No text below 12px anywhere.
- Shared loading, empty and error states on the main list screens. The
  Flows builder shows step names ("Send message 2") instead of node keys,
  and both Flows and Automations explain "Flow or Automation?".
- Menu: groups fold (remembered per person on this device), HR is one item
  with tabs, Team inbox / Team contacts became a Mine / Team switch on the
  screens, My activity sits under My worklist, a Reports group, and a
  workspace switcher for people with several workspaces.
- **Ctrl/Cmd+K** command bar: jump to a screen, find a customer or chat,
  run common actions; shortcuts `g i`, `g w`, `g c`, `g k`, and `?` for the
  list.
- Phone: a bottom bar (Inbox, Worklist, Contacts, Team chat, More), a menu
  drawer with proper focus handling, one "Chat actions" menu in the chat
  header, and the timeline first on the customer page.

### Merge follow-ups: phone-push links and lead source privacy

**Migration required:** apply `253_merge_followups.sql` as a superuser or
BYPASSRLS role, after 252. It restates 205's `push_bell_url`: apply in
order, once.
- A phone push for a notes @mention or a response-time bell opens the
  chat, as the in-app bell already did.
- PDPL export includes a contact's lead source; erase empties its
  details (the ad referral) and keeps the category.

### Lead source, public web form, contacts table, saved views, audiences and Recycle

**Migration required**, each as a superuser or BYPASSRLS role:
`249_lead_source_web_form.sql` **before deploying the build** (the contact
form and CSV import now write `lead_source`; without the column those
inserts fail), then `250_saved_views.sql`, `251_recycle_declined.sql` and
`252_broadcast_drafts.sql`.
- **Lead source.** Contacts record where they came from (ad, web form,
  broadcast, manual, import, Compass, other). A Meta click-to-WhatsApp
  ad's referral is captured on the contact's first inbound message; Add
  contact records `manual`, Import `import`. Automatic writers only fill
  an empty source. The public API's contacts carry a read-only
  `lead_source`.
- **Public web form** (Settings → Integrations → Web form, owners and
  admins, off by default): a hosted page `/f/<token>` and an HTML snippet
  post to `POST /api/public/web-form/<token>`, which creates or completes
  the contact and opens an unassigned "New web lead" task (one per number
  per 10 minutes). Allowed websites, rate limits, honeypot, 8 KB cap.
  Never sends WhatsApp, never touches consent. `docs/web-form.md`.
- **Contacts table.** Sortable Name and Created, sticky header, phones as
  `+971 50 123 4401` with Copy, bulk "Set chat tag" and "Add to
  campaign", hide empty columns, a Source column and filter.
- **Saved views** on WhatsApp inbox and Contacts: personal ones for
  everyone, shared ones saved by team leaders and up.
- **Campaign audiences.** Match any / match all for chat tags; narrow by
  bank (from the case, or the chat's sub-tag) and by lead source; Save
  draft saves the whole wizard and reopens from the Broadcasts list.
- **New broadcast with no templates** shows a "Create template" button
  that leads back to the wizard.
- **Recycle** (`/recycle`, team leaders and up): customers declined,
  withdrawn or tagged not interested at least 90 days ago (settable),
  never opted-out, do-not-contact, open-case or returning ones; start a
  campaign or file follow-up tasks. Nothing is sent automatically.
  `docs/recycle.md`.

### Cases and Case desk

**Migration required**, each as a superuser or BYPASSRLS role:
`246_case_csat.sql` (after 234) and `248_intake_file_preview.sql` (after
220 and 230). 248 adds the Supabase origin to the CSP `frame-src`:
rebuild so `NEXT_PUBLIC_SUPABASE_URL` is inlined.
- **Customer ratings (CSAT)**, off by default. When a case is submitted
  and when it is approved, the customer is asked to rate the service 1–5
  from their chat's own number: plain text on Whapi/OpenWA and inside
  Meta's 24-hour window, an approved utility template on Meta outside it
  (else the request waits). A reply within 7 days is stored once and
  shown on the case page; Cases shows the 90-day average per agent and
  per bank. Respects opt-out, do-not-contact, send hours (09:00–20:00
  Dubai) and one request per person a day. `docs/case-csat.md`.
  **Meta templates to submit** before switching CSAT on with a Meta
  number (utility, names changeable in the settings card):
  - `case_csat_submitted`: "Hi {{1}}, your {{2}} application has been
    submitted to the bank. How happy are you with our service so far?
    Reply with a number from 1 (not happy) to 5 (very happy)."
  - `case_csat_approved`: "Hi {{1}}, good news: your {{2}} account has been
    approved! How would you rate our service? Reply with a number from 1
    (not happy) to 5 (very happy)."
- **Case page.** Overview opens on the document checklist, the next step
  and the customer's last message; empty history boxes are hidden. The
  header shows the case number and caption code with Copy buttons.
- **Cases list.** A search box finds by case number, caption code or
  customer name (kept in the link). The main filters fit one row; the
  toggles sit behind "More filters" with a count.
- **Case desk.** See the PDF or image beside the sort panel and in the
  Tray (5-minute signed links, every preview audited). The open tab is
  in the link (`?tab=`), Sorting queue and Tray show counts, and the My
  worklist card opens the right tab. Desk codes, WhatsApp routing, the
  reminder digest and coordinator cover moved to **Settings → Case
  desk**. Forms use a labelled document-type list, the app's own
  controls, look the case up as its number is typed, say why a button is
  disabled, and the Tray has "Find case". Card spacing fixed.
- Customer page: the "WhatsApp" button is now "Open chat".

### Chat assignment, response times, My worklist and Live view

**Migration required:** apply `236_assignment_rotation.sql` (as a
superuser or BYPASSRLS role), `237_response_targets.sql` and
`238_live_view.sql`, in order, after 235.
- **A real rotation.** One engine picks the next person from a chosen
  list in turn, skipping anyone offline, deactivated, a guest or viewer,
  or at their chat limit; nobody free means nobody assigned. The
  automation **round robin** step now rotates (before, it gave every chat
  to the first member, usually the owner), with an on/off switch and a
  people list.
- **Settings → Chat assignment** (owners and admins), all off by
  default: first replies to a broadcast go through the rotation; a chat
  Compass writes to goes to the case's agent and is shared with the
  coordinator; chat limits (30 open chats by default, per-person
  overrides), with each person's load in the Assign menu.
- **Response times** (Settings → Inbox & CRM), off by default: business
  hours (Mon–Sat 09:00–18:00 Asia/Dubai), a 15-minute target, and bells
  for the assignee at the target, their team leader (or admins) at twice
  it, and admins for unassigned waiting chats. Personal chats never
  count.
- **My worklist** opens with customers waiting for a reply, oldest
  first, unassigned flagged. After sign-in agents and team leaders land
  on My worklist; owners, admins and viewers on the dashboard.
- **Live view** (`/live`, team leaders and up): who is online, open
  chats, customers waiting and the oldest wait, replies today.
- **My team** on My worklist and Cases for team leaders; "Overdue by
  2 h" instead of a raw score.
- Automations: "Start from template" always in the Create menu, the
  condition step as a sentence, time pickers and preset schedules.
  Team activity's Replied card reads "100% (8 of 8)".

### Inbox and message box

**Migration required:** apply `241_conversation_notes.sql` (after 229)
and `242_voice_note_library.sql`, in order, before the build.
- **Inbox list rows.** The preview has its own line; tags sit on the
  agent line with a short bank sub-tag; an unassigned chat reads
  "Unassigned" with an Assign menu; the contact panel is hidden until a
  chat is open.
- **Browser tab and alerts.** "(3) Inbox — Taamul Connect"; an optional
  new-message sound (off by default, per person); a one-time prompt to
  turn on notifications when push is set up.
- **Share with bank**: a labelled button, the bank pre-selected from the
  chat's sub-tag.
- **WhatsApp-like composer.** Attach and AI inside the box, a mic that
  turns into Send; templates, quick replies, interactive messages,
  translate and voice notes in one **More** menu. Type `/` for quick
  replies; the picker has search.
- **Meta 24-hour window.** On Meta chats a closed window shows a banner
  with **Send template** and refuses free text by every path; the header
  counts down the last 2 hours. Whapi, OpenWA and personal chats are
  unchanged.
- **In-chat notes and @mentions.** Switch Reply to Note; only the team
  sees notes, and they never reach the customer, AI, unread counts,
  webhooks or the public API. An @mention rings a bell that opens the
  chat. `docs/chat-notes.md`.
- **Voice-note library.** Voice notes per subject and language (English,
  Hindi, Arabic, Urdu), recorded in the browser or spoken by AI from a
  fixed or personalised script (the workspace's OpenAI key). Shared with
  the whole workspace at once. `docs/voice-library.md`.

### Case desk: My worklist and suggested cases

**Migration required:** apply `235_desk_worklist_suggest.sql` (as a
superuser) after 234.
- My worklist shows a Case desk card: tray documents to sort, uploads
  in your sorting queues, your untagged uploads and your desk
  follow-ups.
- Tray → **Suggest a case**: Jev names the most likely case and how sure
  it is. Advice only: it never files and never picks the case for you.
- See `docs/case-desk.md`.

### Case desk: daily reminder to customers

**Migration required:** apply `234_desk_reminder_digest.sql` (as a
superuser) after 233.
- Off until an owner or admin switches it on with an approved utility
  template (`{{1}}` = application number, `{{2}}` = what is missing).
- At most one WhatsApp reminder per company per day, listing each
  missing document once across all its banks; not again for 2 days, nor
  after the customer sent a document.
- Never in quiet hours (21:00–08:00 Dubai), never to someone opted out,
  at most 3 automated messages per person per day; replying STOP opts
  the person out.
- See `docs/case-desk.md`.

### Case desk: one checklist per application, and expiry tasks

**Migration required:** apply `233_desk_application_view.sql` (as a
superuser) after 232.
- Companies → Banks and documents now shows one merged checklist: each
  document once, against the strictest validity, with every bank's own
  status for it.
- A document about to expire (14 days), expired, or replaced at another
  bank raises a follow-up task on each case not yet submitted.
- See `docs/case-desk.md`.

### Case desk: coordinators, leave and queue alerts

**Migration required:** apply `232_desk_bank_cover.sql` (as a superuser)
after 231.
- Case desk → Overview → **Coordinators and cover**: name each bank's
  primary and second coordinator, record leave, and see who covers today
  (primary, else second, else the desk duty owner).
- Uploads waiting in a bank's sorting queue for over 2 hours now give
  the second coordinator a follow-up task; over 4 hours, the lead.
- See `docs/case-desk.md`.

### Case desk: one document for several banks

**Migration required:** apply `231_desk_shared_documents.sql` (as a
superuser) after 230.
- Companies → **Banks and documents**: a company's cases at every bank
  with their stage, the consent to reuse documents per bank, and the
  files of the cases you can open.
- Link a stored document into another bank's case of the same company,
  without copying it; each bank keeps its own status for it.
- Reuse at another bank needs the company's consent for that bank,
  recorded with its evidence and revocable with a reason.
- The database now refuses a case file that belongs to another
  customer.
- See `docs/case-desk.md`.

### Case desk: WhatsApp documents and the tray

**Migration required:** apply `230_desk_whatsapp_routing.sql` (as a
superuser) after 229.
- Off until an owner or admin switches it on (Case desk → Desk codes →
  WhatsApp routing).
- A customer's 1:1 WhatsApp document is filed to their desk case only
  when it is certain: a reply to our message naming the case, a case
  code in the caption, or the single open case of a one-company sender.
  Never by phone number alone.
- Everything else goes to the new **Tray** tab with the candidate cases
  and none pre-selected; a document from someone other than the case's
  customer (a PRO) is always filed by a person. Filing to a company the
  sender does not act for needs its name typed.
- Staff can send documents from their saved WhatsApp number with a
  caption such as `4271RAKD ejari`; they become desk uploads in their
  name.
- A duty owner for the tray; a document left waiting past the delay
  (default 2 hours) becomes a follow-up task.
- See `docs/case-desk.md`.

### Case desk: who acts for a company

**Migration required:** re-apply `221_privacy_export.sql` and
`222_privacy_erase.sql` (they now call the new privacy registry), then
apply `229_desk_customer_contacts.sql` (as a superuser). 229 refuses to
apply until 221 and 222 are re-applied.
- New **Companies** tab on the case desk: find a company by trade
  licence or name and see who acts for it (owner, PRO, accountant,
  other), marked authorised or not. One phone may act for several
  companies.
- Each desk case's contact is linked to its company automatically;
  existing desk cases are linked when 229 is applied.
- A link gives nobody access to anything. Writers of a company's case
  and team leaders and up change the people; anyone who can read a case
  of the company sees them.
- The links are part of a customer's PDPL export and are kept on
  erasure (KYC), the contact itself being anonymised as before.
- See `docs/case-desk.md`.

### Health checks and metrics

**Migration required:** apply `228_hr_automsg_outbox_stats.sql` (as a
superuser) after 227.
- `GET /api/healthz` (the app is up) and `GET /api/readyz` (the database
  answers within 2 seconds), no sign-in needed. Docker's health check now
  uses `/api/healthz`.
- `GET /api/metrics` for Prometheus: memory, uptime, event-loop delay,
  refused requests, the HR automated-message queue (queued, held,
  failed, by channel) and which optional integrations are on. Off until
  `METRICS_TOKEN` (32+ characters) is set; send it as a Bearer token.
- At start the server logs which optional integrations are on, and
  warns when an untested one (RCS, SMS) is in use.
- See `docs/monitoring.md`.

### Push helpers closed to the service role

**Migration required:** apply `227_push_helper_grants.sql` (as a
superuser) after 226. On a classic Supabase project the service role
could still call `push_eligible` and `can_view_conversation_for_user`
over the API (109 and 190 revoked them from every other role); nothing
in the app does, and now it cannot.

### Migrations check in CI

The "Apply to a clean database" job had never passed: the CLI's own
runner is off (`supabase/config.toml`, because 044 must run in
autocommit), and the CLI's current image no longer grants the API roles
access to new tables. CI now replays every migration through `psql` in
autocommit after restoring the classic default grants
(`supabase/ci/classic-grants.sql`, CI only), and all 117 verify steps
run. Two verify files got fixture emails of their own, because older
ones commit their test users.

### Node 22

**Rebuild required:** the app now needs Node 22 (`engines`, the
Dockerfile and CI). `@supabase/supabase-js` 2.108 creates its Realtime
client inside `createClient` and throws on Node 20, which has no global
WebSocket ("Node.js 20 detected without native WebSocket support"), so
on Node 20 every server-side Supabase client failed. Rebuild the Docker
image, or run the app on Node 22 or later.

### SMS for HR automated messages

**Migration required:** apply `226_hr_automsg_sms.sql` (as a superuser)
after 225, before deploying this build. Then re-run
`supabase/ci/verify-hr-automsg-rcs.sql` if you keep a copy: it no longer
uses `sms` as its example of an unknown channel.
- A third channel beside WhatsApp and RCS in HR → Automated messages:
  plain SMS through a Dinstar GSM gateway. Off until the gateway is set
  up (`DINSTAR_*`); until then messages on SMS are held "SMS not
  connected" and never sent, and never moved to another channel.
- SMS templates have their own tab with a character and segment counter;
  none is created for you. Consent is recorded per channel.
- Delivery reports and STOP replies arrive at `POST /api/sms/webhook`
  (shared token). See "SMS channel" in `docs/hr-workflows.md`, including
  the open legal points (UAE TDRA rules on SMS) before going live.

### Case file reviewer

**Migration required:** apply `225_case_review.sql` (as a superuser)
after 224, before deploying this build.
- Off by default. Settings → Cases → Case file reviewer.
- When a case document passes its file checks, a reviewer's note appears
  on the case's Documents tab, listing which required documents are in,
  missing, failed or expired, and where the checklist and the files
  disagree.
- Optionally, an AI-written summary of the documents' text, with identity
  numbers removed, sent with the workspace's AI key and logged in
  Settings → Privacy. Scans cannot be read (no OCR) and are marked for a
  person.
- The note is advice only: Agree or Disagree records your view and
  changes nothing on the case. See "Case file reviewer" in
  `docs/cases.md`.

### Privacy (UAE PDPL): export, erase, legal hold, retention, AI transfer basis

**Migration required:** apply `221_privacy_export.sql`,
`222_privacy_erase.sql`, `223_privacy_retention.sql` and
`224_ai_transfer_register.sql` in order (as a superuser), after 220,
before deploying this build.
- New **Settings → Privacy** (owners and admins).
- **A customer's request:** export everything held about a customer as
  one file; place or release a legal hold; erase a customer. Erase is
  always previewed first with exact counts, and needs a typed
  confirmation. Bank cases and everything filed to them, the case's
  WhatsApp group, consent and audit records are kept (KYC/AML) and listed
  as kept, with the reason.
- **Retention:** remove or blank old deal-room and WhatsApp-group
  messages, HR automated-message texts, decided HR AI drafts and call
  records after a number of days. Swept daily; a preview until you switch
  Apply on; customers under a legal hold are skipped.
- **AI providers abroad:** record the legal basis for sending customer
  text to OpenAI, Anthropic and Jev. Every such call is logged (size
  only). Nothing changes until you switch "Require a recorded basis" on;
  then AI features stop until the basis is complete.
- See `docs/privacy.md`, including what erase cannot reach (backups, the
  NAS copies, providers).

### Case desk: case numbers and a sorting queue for staff uploads

**Migration required:** apply `220_case_desk.sql` (as a superuser)
after 219, before deploying this build.
- New screen **Case desk** (sidebar, Bank submissions; agents and up).
  Staff upload a document or a piece of information for a case and say
  what it is: a pending document or information for an existing case
  (by its case number or caption code), or a new case for a company
  (bank, company name, trade licence, product and the customer contact).
- A case the desk opens gets a human number, `TC-26-00001-RAK`, and a
  short caption code with a check character, `1RAK1`, that staff write
  on later uploads. A mistyped code is refused, never filed to the
  wrong case.
- Complete uploads file at once; anything else waits in the bank's
  **Sorting queue** with the reason. Coordinators sort the banks they
  hold (Settings → Coordinators); owners, admins and team leaders sort
  every queue, and the uploads with no bank. The same file sent twice
  to a case is marked a duplicate.
- **My uploads** shows each upload's fate (filed to which case, waiting
  and why, rejected and why) and lets the uploader fix the details of
  one still waiting. Team leaders get an **Overview** of every queue
  with an alert after 2 and 4 hours; admins set each bank's three-letter
  **Desk code**.
- See `docs/case-desk.md`.

### Staff numbers follow group access

**Migration required:** apply `219_group_staff_numbers.sql` (as a
superuser) after 218, before deploying this build.
- Making someone a manager of a WhatsApp group adds their saved
  WhatsApp number (Settings → Members) to the group; removing them as a
  manager removes it. Submission groups do the same through their
  access list.
- The other way round: when a staff member's saved number is added to a
  WhatsApp group or a submission group's WhatsApp group, from the app or
  from a phone, they become a manager (or get Coordinator access) and
  can send from the app.
- Someone with no saved number keeps sending from the app through the
  group's number, as before. If WhatsApp will not add a number, the
  screen says so and the invite link can be shared instead.

### Faster screens for team leaders and agents, and fewer errors

**Migration required:** apply `216_team_activity_perf.sql`, then
`217_conversations_perf.sql`, then `218_group_managers_number_access.sql`,
before deploying this build. Apply in order, once: re-running 206 after
216, or 191 after 217, puts the slow versions back (same results, slow
again); re-running 114 after 218 restores the old group-manager rule.
- A group's managers can now chat in and run their group even when its
  WhatsApp number is allocated to other people; allocation still decides
  who chats one-to-one from the number and who creates groups on it.
- The home dashboard's charts, the Team activity report and its
  drill-down, the team chat's WhatsApp counts and opening a chat no
  longer time out for team leaders and agents. They took 4 to 10
  seconds and often failed with an error; now they answer in well under
  a second. Who sees which chats, messages and figures is unchanged.
- Sending from a chat that has no number yet no longer tries to record
  a number the sender may not use (it was refused and logged each
  time). A chat is still never moved to another number by a send.
- Contact photos: ids WhatsApp cannot look up (groups, hidden numbers,
  too short) are skipped instead of failing on every refresh, numbers
  saved as 00971… are looked up, and a phone that is logged out is
  skipped quietly.
- OpenWA numbers: the connect window stops checking while its browser
  tab is hidden, and open tabs share one status check for a few
  seconds, so they no longer trip OpenWA's rate limit (seen as errors).
  Closing the window right after scanning can no longer log the phone
  out on an out-of-date answer.
- People in a department kept out of the sales areas (such as HR) no
  longer send a refused request for the Cases count every two minutes,
  or for the AI settings on every chat they open.
- Next.js 16.4.6 (security fixes).

### RCS for HR automated messages (prepared, not connected)

**Migration required:** apply `215_hr_automsg_rcs.sql` as a superuser or
BYPASSRLS role before deploying this build. Apply in order, once:
re-running 203 or 212 afterwards undoes part of it.
- HR → Automated messages can send each message type over WhatsApp or
  RCS (rich messages on Android phones). Pick the channel per trigger;
  RCS templates have their own tab (the provider's template id, the text
  and the approval); the history shows each message's channel; consent is
  recorded per channel in the chat's HR panel.
- No RCS provider is connected yet, so nothing is sent over RCS: a
  message set to RCS is held as "RCS not connected", never sent, and
  never moved to WhatsApp or SMS. WhatsApp works exactly as before, and
  every existing setting stays on WhatsApp.
- An opt-out stops every channel, and the daily limit of automated
  messages per person counts both channels.

### My worklist

- A new **My worklist** page (sidebar, under Dashboard) ranks what needs
  your action next: HR chats waiting on a reply (scored like Hire fast),
  cases with an overdue or due-soon SLA, missing documents or an overdue
  task, and AI reply drafts waiting for approval. Each row opens its usual
  screen. Agents and viewers see their own items; team leaders, admins and
  owners see everyone's, with an "Assigned to" filter. Rows show a short
  reference, never a name or message text.

### Case rules for entering a stage and completing the documents

**Migration required:** apply `214_case_rules_stage_automation.sql` as a
superuser or BYPASSRLS role before deploying this build, after 212 and
213. Apply in order, once: re-running 187 or 189 afterwards undoes part
of it.
- Case automation rules have two new triggers. **A case enters a stage**
  (the rule names the stage) can create a task from the bank's task
  templates for the case's agent or coordinator, or start an SLA timer.
  **The last required document arrives** moves the case one stage
  forward.
- A stage rule runs once per case and stage: leaving and re-entering the
  stage adds no second task. Moving forward never skips a stage, never
  moves into Approved, Declined, Withdrawn or Closed, never moves a closed
  case or one not yet submitted past the pre-submission stages, and
  happens at most once per change. Rules still never message anyone, and
  none exists until an admin saves one.

### HR automated messages stop retrying sends that cannot work

**Migration required:** apply `212_hr_automsg_delivery.sql` as a
superuser or BYPASSRLS role before deploying this build. Apply in order,
once: re-running 203 afterwards undoes part of it.
- A send that can never succeed (an invalid number, a template missing,
  paused or not approved, Meta's 24-hour window closed, a number that is
  not connected to the account) is marked failed at once with the reason,
  instead of being retried three times. Passing problems are still
  retried.
- WhatsApp's delivered, read and failed receipts are recorded on each
  automated message. A message WhatsApp could not deliver is marked
  failed with WhatsApp's error code.

### HR lines

**Migration required:** apply `213_hr_lines.sql` as a superuser or
BYPASSRLS role before deploying this build, after 212.
- HR → Rules has a new **HR lines** section for owners and admins: tick
  the WhatsApp numbers HR uses and switch on "Open a Recruitment chat when
  someone new writes to an HR line". Someone with no HR chat, who has
  never written to your other numbers, then starts in Recruitment at CV
  review when they write to one of those numbers (and the CV-received
  automated message, if switched on, follows its usual guards). An
  existing customer who writes to the HR number stays where they are.
  Off by default.

### Add people to groups

**Migration required:** apply `211_submission_group_add_number.sql`
as a superuser or BYPASSRLS role before deploying this build.
- Submission groups have an **Add number** button in their details:
  anyone who can open the group can add another phone number to its
  WhatsApp group (at most 10 tries a day per group). If WhatsApp won't add
  the person, the group's invite link is shown to share with them.
- In WhatsApp groups, anyone at agent level or above who can open a
  group can now add people, not only its managers. Removing people,
  admins, settings and invites stay with managers.
- A shared contact card in a chat now shows its number (WhatsApp's
  `item1.TEL` lines were being dropped) and opens the customer, or
  offers Save then opens it. Group chats show shared contacts as cards.

### Attachments, voice notes and quick replies in group chats

- WhatsApp group chats can send photos, videos, documents and voice
  notes, and use quick replies, from the same kind of message box as the
  inbox.

### Attachments and voice notes in Submission group chats

**Migration required:** apply `210_submission_group_media_sends.sql`
as a superuser or BYPASSRLS role before deploying this build.
- Staff can send photos, videos, documents and voice notes into a
  Submission group's WhatsApp chat, with the usual `Name (Label)` prefix
  as the caption, and use quick replies there too.

### Groups pages no longer scroll away

- Scrolling the list on WhatsApp groups or Submission groups moved the
  whole page up, top bar included, once the list was long. Only the
  list scrolls now.

### Customers' zip files and other archives can be opened

**Migration required:** apply `209_chat_media_archives.sql` before
deploying this build. Apply in order: re-applying 023 or 039 afterwards
narrows the list again, so re-apply 209 after either.
- WhatsApp attachments in zip, rar, 7z or gz format, CSV, RTF, JSON,
  HEIC and OpenDocument files are now stored, so they open and download.
  Before, a customer's zip was refused by storage and the message showed
  the file name with nothing behind it.
- Any other unusual type is stored as a plain download instead of being
  lost. Nothing a browser would run as a page is ever stored as one.
- `scripts/remirror-openwa-media.ts <message id>… [--apply]` fetches a
  lost OpenWA attachment again from the gateway.

### Compass updates go from the Meta number

No migration.
- Compass status notifications are now sent on the Meta Cloud API number,
  never on a Whapi or OpenWA number. With no Meta number connected they
  fail with `meta_not_connected`; nothing falls back.
- If the customer wrote to the Meta number in the last 24 hours the update
  goes as a normal message. Otherwise it goes as the Meta-approved template
  worded like it: `compass_case_submitted` or `compass_case_approved`,
  with the company and bank read out of Compass's text. A message neither
  template matches word for word is not sent then
  (`no_template_for_message`), nor is a template Meta has not approved yet
  (`meta_template_unusable`). Images and documents go only inside the 24
  hours (`outside_service_window`).
- **Taamul Compass → WhatsApp templates** shows both templates and Meta's
  review of each.
- Updates into a customer's submission group are unchanged.

### Groups on company OpenWA numbers

**Migration required:** apply `208_groups_on_openwa.sql` (as a superuser
or BYPASSRLS role, like 114) before deploying this build. Apply in order,
once: re-applying 114 afterwards puts back the Whapi-only rule, so re-apply
208 after it.
- The Groups screen works on company OpenWA numbers as well as Whapi:
  chat, add and remove people, admins, settings, invite links, join
  requests, Sync. Personal numbers and the Meta number are not offered.
- Creating a group on an OpenWA number needs the gateway's Baileys
  engine; on whatsapp-web.js the app says to create it on a Whapi number.
- Attachments received in an OpenWA group show as caption and type only.

### Groups: owners and admins can add people who opted out

- Under the left-out list (after creating a group, and in Add members) an
  owner or admin gets **Add anyway**, which adds people who opted out or
  are do-not-contact. Everyone else is still refused.

### Inbox: reminder to use the marketing number for new chats

**Migration required:** apply `207_new_chat_notice.sql` before deploying
this build (without it the reminder shows its default wording and the
settings can't be saved).
- Whenever the next message would open a new chat in a company chat, a
  reminder stays above the composer: open chats with new clients who are
  just being sent details from the marketing number. It also shows in the
  New chat dialog. It can't be dismissed; it goes away once the chat sends
  from the marketing number.
- Admins pick the marketing number and may reword the reminder in Team
  activity → Limits → New chat reminder (on by default). With a number
  picked, the reminder names it and offers **Switch to marketing number**
  to anyone allowed to send from it (the chat's per-chat sending number).
- Personal-number chats never show it. Settings live in their own table
  (`team_activity_new_chat_notice`), not in the Team activity limits row.

### Team activity: hard restrictions, unlock requests and My activity

**Migration required:** apply `204_team_activity_enforcement.sql`,
`205_team_activity_unlocks.sql` and `206_team_activity_self_view.sql`, in
that order, **before** deploying this build. The new build calls the
three-argument `team_activity_start_check`; before 204 every human send
would be allowed.
- The limits are now enforced, on by default (admins can switch any rule
  or the whole thing off). Everyone except the owner is bound, on company
  Whapi and OpenWA numbers only; personal numbers and Meta are never
  restricted.
- A new chat is refused when it breaks a rule: too many unanswered
  messages in a row, quiet hours, the person's or the number's daily
  limit (cut down for someone with a low reply rate), a burst, a link in
  the first message, the same opening text too often, or Jev judging it a
  cold pitch. The send answers `429` with code `restricted` (replacing
  `new_chat_limit`); the composer explains why and keeps the text.
- A blocked person can ask to unlock with a reason. A team leader, admin
  or owner approves or denies it from the bell or the new **Unlock
  requests** tab; an approval covers the next send in that chat within 2
  hours.
- Broadcasts, the public API, flows and automations stop at a number's
  daily limit (API: `429` `number_daily_limit`). A stopped broadcast
  stays "sending" until someone presses Resume after the day turns. The
  AI auto-reply, Compass notifications, HR automated messages and the
  journey bot are not checked.
- Agents get a **My activity** page; team leaders and admins get a
  **Blocked sends** tab. Settings → limits has a Restrictions section.
- Every check lets the message through if it fails unexpectedly. Blocks
  are kept 90 days.

### Light mode: neutral, professional colours

No migration. Light mode drops the blue tint it put on every surface
(the page, cards, grey text, borders and fields) for neutral greys: a
light grey page, near-white cards, ink text and hairline borders, so
the brand blue is the one colour that stands out (buttons, links, the
selected item). The sidebar keeps the deep brand navy, and its selected
item and counters now use the same blue as in dark mode. The inbox's
chat wallpaper is a neutral grey instead of WhatsApp's beige, which
clashed with the panels around it; the green and white bubbles are
unchanged. Dark mode is unchanged.

### HR: its own sidebar group, screens laid out like the HR package

No migration. The HR screens move out of the single "HR inbox" page into
a sidebar group **HR**, as the HR package designs them:

- **Recruiter HR** (`/hr/recruiter`), **HR department**
  (`/hr/department`) and **Not sorted** (`/hr/unsorted`, HR chats nobody
  has tracked as a candidate or an employee yet), each with its open
  count; then **Tasks** (`/hr/tasks`), **Rules** (`/hr/rules`, formerly
  Setup), **Hire fast** and **Automated messages**.
- The list column has the package's header (title, search, quick
  filters All / Unread / Mine / Urgent with counts, stage or topic and
  reply-state dropdowns, removable filter chips, Closed) and two-line
  rows (stage bars or topic, reply state, Urgent, Unread, owner).
- The chat's right pane is the package's **Conversation** pane: stage
  buttons, topic, flags, an **Owner** select (admins and leads hand the
  chat to someone on that inbox's HR team they may assign to; a member
  claims or releases), reply state, Close with Hired / Not selected /
  Withdrawn (confirmed), Reopen; then HR tasks, **Agent drafts**
  (Approve / reason / Reject in place) and consent.
- Automated messages and Hire fast are laid out like the package.
- Old `/hr-inbox` links keep working: they open the same chat in its
  new screen.

### HR: more topics, AI reply drafts, Hire fast and automated messages

**Migration required: `201_hr_topics.sql`, `202_hr_agents.sql`,
`203_hr_automsg.sql`** (apply in order, before the build; 203 refuses
to apply except as a superuser or BYPASSRLS role). Everything new is
off until an admin switches it on.

- **Eleven HR department topics.** Offer letter, Training, Warning
  letter, Message and Termination join the six. The HR department list
  gets quick chips (All, Letters, Training, Leave, Messages, Exits), the
  topic picker is grouped (Staff admin, Conduct, Other), and a
  department chat's panel is headed "Staff conversation".
- **AI reply drafts for candidates.** In a Recruitment chat the HR panel
  can suggest a reply, written with the workspace's own AI key
  (Settings → AI): on each new candidate message, or on "Draft a reply".
  A person approves or rejects every draft and sends it from the chat
  themselves; nothing is ever sent automatically. Salary, offer, visa
  and contract questions go to a person, an upset candidate is marked
  Urgent, and a candidate who writes STOP is opted out. Admins and
  recruiter leads switch it on in HR inbox → Setup. Works on personal
  chats too.
- **Hire fast.** HR inbox → Hire fast ranks the open candidates by who
  needs action next (reply due, urgent, upset, how long they waited,
  stage, an overdue task, gone quiet). Read only.
- **Automated messages to candidates.** HR inbox → Automated messages
  sends fixed, admin-approved templates from each chat's own WhatsApp
  number when a chat is tracked as a candidate, moves to an interview
  stage, or the candidate stops answering. The master switch starts ON
  (blocking everything) and every trigger OFF. Quiet hours (21:00–08:00
  Dubai), at most 3 per candidate a day, consent required by default
  (recorded in the chat's HR panel), opt-outs honoured, Utility
  templates only and promotional wording refused; on a Meta number the
  template must also exist, approved, in Templates. Never from a
  personal number. A history lists every message sent, held or
  cancelled. Check with legal (UAE PDPL) before switching it on.

See `docs/hr-workflows.md`.

### HR workflows: Recruitment and HR department

**Migration required: `200_hr_workflows.sql`** (apply before the build).
The HR inbox now sorts HR chats in two: **Recruitment** (candidates,
moved through CV review → AI interview → HR interview → Manager
interview, closed as Hired / Not selected / Withdrawn) and **HR
department** (employees, tagged Onboarding, Visa & documents, Leave &
attendance, Payroll, Complaint or Other). Each chat shows a reply state
(New / Reply due / Waiting on them) and Urgent / Upset flags, tracked
from an HR panel in the chat. Eleven workflow rules create tasks (never
messages): "Review CV" when a candidate arrives, "Respond to complaint"
in 4 hours and Urgent for a complaint, "Reply to customer" after 4
hours without a reply, and more. Owners and admins pick the HR team
(Lead / Member per inbox) in HR inbox → Setup; HR team members can then
open the HR inbox, but see no chats they could not see before. See
`docs/hr-workflows.md`.

### A logged-out number no longer holds up other people's chat import

**No migration.** The one-time chat history import for personal numbers
runs one person at a time, oldest first. A person whose phone was logged
out kept the front of the line, so everyone who linked after them stayed
at "Preparing to import your chats…" until that phone came back. A
paused import now steps aside for 5 minutes at a time.

### Scan again for a logged-out OpenWA number

**No migration.** When an OpenWA phone is logged out, Settings → Numbers
now says so and offers **Scan again**, which shows the number's QR so
the phone can be linked again without disconnecting it; its chats and
access list stay. Settings → My WhatsApp offers the same, and its badge
now shows the live state: it said "Not connected" even for a linked
number.

### Phone extensions get their own settings page

**No migration.** Settings → Phone extensions replaces the extensions
table in Settings → Phone system, which now shows a count and a link.
The page reads the PBX's names for each extension, suggests links where
a name matches one person, searches by number, name or person, filters
linked and unlinked, and has a By person view listing who has no
extension. Picking someone who already holds an extension moves them.

### Deactivating a member takes them off their team and phone extension

**Migration required:** `199_deactivation_cleanup.sql`.

- Deactivating someone in Settings → Members now also removes them from
  their team (as a member, or as its leader: the team stays, without a
  leader) and unlinks their Yeastar extension, so its calls, status and
  missed-call tasks no longer go to them. Their past calls keep their
  name. Reactivating restores neither; add them to a team and map an
  extension again.
- Applying the migration does the same once for everyone already
  deactivated.
- Numbers allocated to the person directly are left as they are.

### Quieter WhatsApp push notifications

- Messages to a staff member's personal number no longer push from the
  CRM: their phone already rings for them.
- A backlog of messages delivered when a number reconnects no longer
  rings once per message (anything over 5 minutes old is not pushed).
- A busy chat buzzes at most once a minute; its notification still
  updates with the latest message.

### HR team leaders see their team's chats

No migration.

**Changed**

- A team leader in a restricted department (HR by default) can open the
  **Team inbox** again. It shows only what a team leader always sees:
  their own and their team members' chats.
- Below admin, chats of your own department (for example HR) stay in
  your Inbox and Team inbox instead of only in the admin-only HR inbox,
  so an HR team leader sees her HR team's chats and unread counts.
  Owners and admins still read them in the HR inbox.

### Call reviewers

**Migration required:** apply `supabase/migrations/198_call_reviewers.sql`
after 192 and BEFORE deploying this build.

**Added**

- An owner or admin can let any staff member below admin review every
  call (**Settings → Members**, _Allow reviewing all calls_; off by
  default). A reviewer sees every call on the Calls screen, every
  person's recordings on **Team recordings** (play and download), and
  the **Call report** for everyone with customer names, as an admin
  does. Nothing else changes for them: no call access log, no unrouted
  calls, and chats and contacts stay as their role allows. Plays and
  downloads are logged as before. See `docs/yeastar.md`.

### Submission groups show their bank

**Added**

- Every row of **Submission groups** is tagged with the bank of its
  case, and an opened group shows the bank beside its name. The tag is
  the bank's name in the workspace's bank list (Settings → Cases), else
  its code. A group whose case has no bank yet shows none. No migration.
- Bank tags are filled with each bank's brand colour (Emirates NBD navy,
  ADCB red, Mashreq orange, …). NBF and Ruya, whose brand colours could
  not be confirmed, and any bank outside the built-in list get a fixed
  colour of their own.
- A **bank filter** beside the Submission groups search lists only one
  bank's groups, on the Active and Ended tabs alike.

### Reminders: suggestions in chats and a ringing alarm

**Migration required:** apply `supabase/migrations/197_reminder_suggestions.sql`
as a superuser or BYPASSRLS role BEFORE deploying this build. The Smart
insights settings read selects the new column, so on an older database
every insight feature would read as off.

**Added**

- Reminder suggestions (off by default; **Settings → Smart insights →
  Reminder suggestions in chats**). When a chat message names a later
  time, an **Add reminder · Tomorrow 15:00** chip appears under it. It
  opens the **Remind me** dialog prefilled; saving files the usual
  follow-up task. See `docs/jev-insights.md`.
- The reminder alarm: task, meeting and event reminders show a ringing
  card at the top right of every dashboard page, with a chime. Tasks can
  be snoozed (10 minutes, 1 hour, tomorrow 9:00) or marked done. Unread
  reminders from the last 2 hours show as "Missed" when you open the CRM.

**Changed**

- Task reminders now ring when they fall due as well as 15 minutes
  before. Moving the due time rings again at the new time.
- Reminder pushes (tasks, meetings, events) stay on screen until
  dismissed and vibrate. The due-now push replaces the 15-minute one on
  the device.
- **Remind me** accepts a time 2 minutes ahead (was 15 minutes).

### Second brain (off by default)

**Migration required:** apply `supabase/migrations/194_second_brain.sql`,
`195_brain_pages.sql` and `196_brain_digest.sql`, in that order, before
deploying this build.

- A searchable store of case notes, case replies, customer text in case
  groups, stage changes and bank workspace pins and posts, redacted
  before it is stored. Off until an owner or admin turns it on in
  **Settings → Cases → Second brain**; nothing is stored while it is off.
- **Second brain** page: search what you are allowed to see on the case
  screens, and **Remember this** to store a short note.
- **Daily digest** page: your stale cases, promises made to customers that
  nobody followed up, related closed cases and today's case tasks. A list
  only; nothing is sent. Owners and admins can view a teammate's.
- **Brain** tab on every case: an AI-generated summary with its sources,
  rebuilt when an owner or admin presses Rebuild summaries.
- Opted-out and do-not-contact customers are never stored; deleting a
  contact erases what was stored about them. See `docs/second-brain.md`.

### HR can start WhatsApp chats again

- People in a restricted department (HR by default) get their own
  **Contacts** page back. It lists only the contacts they own or chat
  with, as for any agent, and is where they add a number and message it.
  Team contacts (everyone's contacts) stays closed to them.
- Every inbox (Inbox, Team inbox, HR inbox) has a **New chat** button
  beside the search box, for agents and up: type a number (and
  optionally a name) and it opens your chat with it, or lets you send the
  first message (from a company number, your own WhatsApp, or an approved
  template). A number held by a colleague's contact you can't see is
  refused, as on the Contacts page.

### Smarter contact and chat search

**Migration required:** apply `supabase/migrations/193_fuzzy_contact_search.sql`
before deploying this build (it adds the `search_contacts` function and
search indexes; without it the app falls back to the old search).

- Numbers are found whatever the spacing or prefix: `588336503`,
  `0588336503` and `+971 58 833 6503` all find a contact stored as
  `+971 58 833 6503`. Partial and short numbers (`971`, `050`) work too,
  and the Contacts search still matches email addresses.
- The Contacts page, the contact picker and the WhatsApp, Team and HR
  inboxes now list exact matches first, then close matches (a typo in a
  name or company, swapped words, a wrong or swapped digit), marked
  "Similar" under a "Close matches" divider.
- The inbox search now asks the server, so it finds chats that are not
  loaded on screen yet. It still only returns chats you may see.

### Departments

**Migration required:** apply `supabase/migrations/192_departments.sql`
before deploying this build.

- Each member now belongs to a department (Sales, HR, IT or Accounts),
  set by an owner or admin in Settings -> Members. Sales is the default.
- Settings -> Departments has two switches per department: **Own inbox**
  (chats owned by or assigned to its people go to a separate inbox that
  only owners and admins see) and **Restricted from sales areas**. HR has
  both on until changed. Owners and admins are never restricted.
- See `docs/departments.md`.

### Separate personal chats, chat history import, phone messages

**Migration required:** apply `supabase/migrations/191_personal_chats.sql`
before deploying this build. It refuses if any company chat already sits
on a personal number.

- A person's own WhatsApp now has its own chats per contact, separate
  from the company chat with the same contact. Visible to the owner,
  their team leader and admins; bots and the public API never see them.
- Contact page: "Message from my WhatsApp" (for a connected personal
  number) starts or continues that personal chat, and the personal chats
  you may see are linked as "Personal chat · name".
- On first link, one-to-one chats are imported once (text only, as far
  back as the phone allows), and messages typed on the phone appear in
  the chat. See `docs/openwa.md`.

### Personal WhatsApp numbers

**Migration required:** apply `supabase/migrations/190_personal_whatsapp_numbers.sql`
before deploying this build (the app selects the new columns).

- Settings → Members: an admin can allow a member to connect their own
  WhatsApp through OpenWA ("Allow own WhatsApp"). The row shows an "Own
  WhatsApp" badge with the number once connected; withdrawing the
  permission is refused until the number is disconnected. See
  `docs/openwa.md`.

### Follow-ups

**Migration required:** apply `189_followups.sql` (as a superuser or
BYPASSRLS role, like 187 and 188).

- Meta spend per won case: the spend that went to anyone else now reads
  "No rate on file" when a message's rate is unknown, instead of
  counting it as $0.
- Case automation rules: an amount condition above 9,999,999,999,999,999.99
  or a minimum above the maximum is refused, and a malformed `days` or
  amount is refused cleanly rather than failing the cast.

### Meta number health and spend (watch-only)

- **Migration required:** apply `188_meta_number_health.sql` as a
  superuser or BYPASSRLS role. `supabase/ci/verify-meta-number-health.sql`
  is wired into the migrations workflow.
- The database records what Meta reports about the Cloud API number and
  its templates (quality, messaging tier, account status, template
  quality and status), keeps the number's current health with an assessed
  sending state, counts marketing templates sent per number per day, and
  works out Meta spend per Approved case from the message-cost ledger.
- The Meta webhook records these events (subscribe the app to
  `account_update` and `phone_number_quality_update` as well; see
  `docs/meta-cloud-api.md`). The webhook's answers do not change.
- Settings → WhatsApp shows owners and admins a read-only Meta number
  health card: state and reasons, templates, marketing sent today (UTC)
  and spend per won case over 30 days.
- A new bell, **Meta number alert**, rings owners and admins when the
  number's assessed state gets worse.
- **Nothing changes for sending.** This only records and assesses. A new
  owner-only "enforce" setting is off by default, and nothing reads it
  yet.

### Cases: case files, saved views and snooze, macros, automation rules

- **Migration required:** apply, in this order and each as a superuser or
  BYPASSRLS role: `179_case_system_notes.sql`,
  `180_customer_documents_internal.sql`, `181_case_files.sql`,
  `182_case_file_builds.sql`, `183_case_intake_prompts.sql`,
  `184_case_files_compass.sql`, `185_case_views_snooze_mentions.sql`,
  `186_case_macros.sql`, `187_case_rules.sql`. Each has a
  `supabase/ci/verify-*.sql` file wired into the migrations workflow.
- **Case files.** Owners and admins set, per bank and product, which
  documents a file needs (type, size, minimum valid days, file name, merged
  or index-only). A customer's WhatsApp document or a staff upload is
  attached to a required document, versioned and checked automatically; a
  case is File ready when every required document has passed. Coordinators
  can assemble the case file into one PDF; every download is audited and
  the link lasts 10 minutes. Staff uploads and assembled files also reach
  the customer's NAS folder. Three Settings -> Cases switches (mark the
  checklist received, move the case when File ready, intake prompts) are
  off by default and never act on a case Compass manages.
- **Automatic notes.** A case note can come from the system and shows as
  "Automatic".
- **Saved views, snooze, mentions.** Save inbox filters as private views
  (owners and admins can share them), snooze a case out of the inbox for up
  to 30 days (the SLA keeps running), filter by "mentions me" and open a
  Mentions list. Automatic notes no longer count as a case's last touch.
- **Macros.** Save a list of case actions (add a task, add a note, move the
  stage, preview the missing-documents request) and apply it from the case
  page in one click. It uses the applier's own permissions and every run is
  logged.
- **Automation rules.** Owners and admins define rules that fire when a case
  opens, changes stage, goes SLA overdue, sits idle for N days or gets its
  submission, and assign an agent or coordinator, add a note or set the
  priority. Rules never send messages and never change a Compass-managed
  case. See `docs/cases.md`.

### Case document intake prompts: database half, off by default

- **Migration required:** apply `supabase/migrations/183_case_intake_prompts.sql`
  (after 181) as a superuser or BYPASSRLS role.
- Stores the wording of the WhatsApp "which document did you just send?"
  messages and the prompts a sender has sent. Nothing sends yet. A prompt
  can be recorded only while Settings' `files_intake_prompts` switch is on
  **and** an owner has approved the `document_classify` wording; an edit
  to the wording withdraws its approval, and nobody approves their own edit.

### Public API: Compass can read a case's assembled case file

- **Migration required:** `supabase/migrations/184_case_files_compass.sql`
  (and 181–182 before it).
- `GET /api/v1/submission-groups/{submission_id}/case-file` answers the
  case's document checklist and current build;
  `GET …/case-file/download` answers a 600-second signed link to the
  build, recorded against the API key. Both need
  `submission_groups:read` and are read-only. A new webhook event,
  `case.file_ready`, fires when every required document has passed.
  Nothing changes for Compass until it calls them (`docs/public-api.md`,
  `docs/compass.md`).

### Customer documents: every file a customer sends is filed under their reference

- **Migration required:** apply `supabase/migrations/178_customer_documents.sql`
  as a superuser or BYPASSRLS role (it refuses to run as anyone else).
- **One-time worker install** (the copier is its own service, not part of
  the app): copy `scripts/systemd/wacrm-customer-docs.service` to
  `/etc/systemd/system/`, adjust its paths, then `systemctl daemon-reload`
  and `systemctl enable --now wacrm-customer-docs`. Details and settings
  are in `docs/customer-documents.md`. Without it, files queue and none
  reach the NAS.
- Every document and photo a customer sends in a 1:1 WhatsApp chat (any
  number: Whapi, Meta or OpenWA) or in their case's WhatsApp group is
  given to that customer's own
  reference number, such as `TC-000123`, and copied into a folder of that
  name on the company NAS. Stickers, voice notes, audio and video are not
  filed, and nothing that arrived before the migration is.
- The customer page has a new **Documents** card (reference with copy
  button, NAS folder path, each file's status, an Open link, and **Try
  again** for owners and admins on a file that failed), and the inbox
  contact panel a **Documents** row. Whoever can see a customer sees
  their documents.
- Nothing is sent to the customer and no flow, automation or reply
  changes. If the NAS is down, files wait and are copied when it returns.

### Team recordings show the customer's number

- The Team recordings page (`/calls/recordings`) now shows each call's
  full phone number, after the customer's name when the number belongs
  to a contact. It used to show a contact's name only, and a masked
  number (`+971 •••• 4567`) otherwise.

### Contacts list no longer fails to load for agents and team leaders

- **Migration required:** apply `supabase/migrations/177_contacts_select_set_based.sql`.
- The Contacts screen often said "Failed to load contacts" for anyone
  below admin, more often the bigger the workspace's contact list: the
  database checked who may see each contact one at a time and ran out of
  time. It now works that out once per request. Who sees which contact
  has not changed.

### Video meetings: invites pop up and ring

- When you're invited to a meeting that's happening now, a pop-up with a
  ringtone appears on whatever CRM page you have open, with **Join** and
  **Not now**. **Join** takes you to the meeting's lobby. It rings for up
  to a minute, and if you miss it the invite stays in the bell. An invite
  to a meeting later on only goes to the bell, as before.
- The pop-up needs the CRM open in a browser tab, and browsers only play
  the sound in a tab you've clicked in since it loaded. It stays silent
  while you're already in a meeting or on a call.

### A colour for each sender in group chats

- In WhatsApp groups and submission groups, a case's Conversation tab
  included, every staff member and every phone number now has a colour of
  their own, on the name and on a stripe down the bubble's outer edge, so
  you can follow who is talking without reading each name. Nobody on
  screen shares a colour until a chat has more than ten senders, the same
  people keep the same colours, and a person usually has one colour from
  chat to chat. Automatic messages stay grey. This replaces the
  coordinator's blue edge; the Coordinator label beside the name stays.
- On an open case, the Conversation tab now shows the sender's phone
  number on customer and coordinator messages. It used to say "Someone".
- Opening an ended submission group's archive no longer crashes the page.

### Video meetings: a proper meeting room

- The room is now a page, and the call lives in the dashboard, so it
  carries on while you move between pages. On any other page a floating
  window shows it: drag it, resize it, minimise it to a pill, double-click
  to return. It highlights whoever is speaking. Reloading or closing the
  tab still leaves the call; the browser asks first, and a Rejoin card
  offers the way back for two hours. Only one meeting at a time per tab.
- Pop out (Chrome and Edge) puts the call in an always-on-top window that
  follows you to other tabs and apps. Other browsers keep the plain video
  picture-in-picture.
- Speaker detection works for remote people. Before, nobody but you ever
  showed as speaking.
- New room: dark in both themes, with Gallery, Speaker and Focus layouts,
  Hide self view, keyboard shortcuts (`?` lists them; hold Space to talk),
  and a side panel with People, Chat and Notes.
- Host tools: Mute everyone, Lower all hands, Lock meeting, and Invite
  people (organiser only). Raised hands are a numbered queue. A locked
  meeting lets in only managers and people who dropped out within 5
  minutes, and someone waiting in the lobby gets in when it unlocks, with
  no reload.
- Background effects: blur, colour backdrops or your own image, in the
  lobby and in the room. If an effect cannot run, the camera turns off
  rather than send the raw picture. An uploaded image stays in that
  browser.
- Recording: a host records to their own computer. Nothing is uploaded.
  Everyone gets a notice and a REC chip, and the lobby warns before
  joining. The file is WebM; a crash, or closing the tab while recording,
  can lose it, so stop recording first. If a recorder's browser crashes,
  another host can record 90 seconds later.
- Shared notes per meeting that two people can edit without losing text.
  Hosts can finish them after the meeting.
- Meetings page: Start now in one click, Happening now, Coming up, a Next
  up countdown, a Past tab, and join by link. After a meeting: duration,
  an attendance report with CSV, notes, chat and who did not join.
- Instant meetings close themselves after 10 minutes with nobody in them.
- Operators: new routes `POST /api/meetings/[id]/lock`, `/recording`,
  `/invite`, `GET .../attendance`, `GET`/`PUT .../notes`; `moderate` takes
  `mute_all` and `lower_all_hands`; `join` answers 423 `meeting_locked`.
  The build now copies MediaPipe's wasm to `public/meeting-effects/wasm`
  (`prebuild`/`predev`). Details in `docs/meetings.md`.
- **Migration required:**
  `supabase/migrations/176_meeting_host_tools.sql` (superuser or BYPASSRLS
  role). Without it the room works; lock, recording and notes are
  unavailable and say so.

### Play a call recording at 2x

Call recordings have a 1x / 2x button next to the time, on Team
recordings, the Calls list and the customer page. The speed holds for
the whole recording, including after a pause.

### Only owners and admins add people

- Adding people to a workspace, by login, by email or by invite link, is
  now for owners and admins only. Team leaders lose what migration 099
  gave them: they can no longer invite agents and viewers, add anyone by
  email, or revoke links. Settings → Members is gone for a team leader,
  and the invite links a team leader already sent stop working. Agents,
  viewers and bank guests could not add people before, and role changes,
  deactivation and removal were already admin-only. Team chat and deal
  rooms still add people who are already in the workspace.
- **Migration required:** `supabase/migrations/175_admin_only_invites.sql`.

### Submission group invites on every retry

- When WhatsApp refuses to add a customer, they now get the group's invite
  link however the group was created. A group created by the automatic
  retry or an admin's retry used to invite nobody and record nothing. No
  migration.
- A group's details now have a Resend invite button for owners, admins and
  anyone on the group. A customer who opted out or is marked do-not-contact
  gets nothing, and a resend within 10 minutes of the last invite is
  refused, because repeated sends risk the number being flagged.

### Added

- **Submission groups show when the customer isn't in the group.** The
  Submission groups and Groups lists mark a live group "Customer not in
  group", and the group's details card has a Customer row. We learn this
  when the group is created, when WhatsApp reports someone added or
  removed, when the customer writes, and from a check every six hours.
  A hidden number never counts as "not in the group".
  **Migration required:**
  `supabase/migrations/174_submission_group_customer_membership.sql`.
  Apply it before restarting on this version: the group screens read its
  new columns and fail without them.

### No WhatsApp group for a case an admin filed

- A submission whose agent is an owner or admin now opens in the CRM with
  no WhatsApp group, as one a coordinator filed does. Groups are for
  regular staff. Groups already open are unchanged. No migration.

### Submission groups on the WhatsApp Groups page

- Active submission groups now show on the Groups page like any other
  group, with a small "Case" label and their unread count, and open
  beside the list. Only people who can already read a group see it.
- Ended submission groups, and cases with no WhatsApp group, stay on
  the Submission groups page. These rows cannot be deleted.
- Copies of submission groups left by older Syncs no longer show in the
  list.

### Delete any WhatsApp group from the Groups page

- Owners and admins can now delete any group, not only ones the number
  has left. If the number is still in the group it leaves on WhatsApp
  first, and members see that; if the leave fails, nothing is deleted.
  A deleted group is gone for good: Sync and webhooks do not bring it
  back, even if someone adds the number again.
- Submission groups cannot be deleted or left here, and Sync no longer copies
  them onto the Groups page.
- **Migration required:** apply `173` (`whatsapp_group_tombstones`)
  before this build; until then group saves and Sync fail.

### Unread counts and a bell for submission groups

- The sidebar and the group list show how many messages you have not read
  in each submission group. A customer's message rings the bell and sends
  a push to the case's agent and coordinators, once per group until they
  open it, and opening the group clears your count and your bell (a group
  open in a hidden tab waits until you look at it again). The team
  leader of a case's agent can now read and send in its active group
  without being named on it. Reassigning a case now moves group access
  to the new agent or coordinator. **Migration required:** apply
  `supabase/migrations/173_submission_group_reads.sql` as a superuser or
  BYPASSRLS role before restarting.

### Staff with no WhatsApp number still get their case

- A submission from a staff member with no WhatsApp number they may use
  was refused with `422 channel_not_allowed`, so the case never reached
  the CRM and Compass retried it every hour. It now opens with no
  WhatsApp group and nothing sent to the customer, and the server log
  names the agent so an admin can allocate a number. No migration.

### No WhatsApp group for a case a coordinator filed

- A submission gets a WhatsApp group only when a regular staff member of
  this app filed it. A case filed by a coordinator now opens in the CRM
  with no group; these used to be refused with `422 duplicate_user`
  when Compass named the same person as agent and coordinator, so they
  never appeared at all. A case filed by someone with no login here
  stays refused. Groups already open are unchanged. No migration.

### Invite links reach customers WhatsApp would not add

- When WhatsApp refuses to add someone to a group, they are sent the
  group's invite link. That send failed for any group with no picture,
  which is every new submission group, leaving the customer with neither
  the group nor the link. The link now goes as plain text in that case.

### A direct message is with one person

- Team chat's _New message_ picker now takes one person. A conversation
  among several people is a private channel. Group messages already open
  keep working, and the _Start group messages_ row is gone from Settings
  → Team chat → Role permissions, because nothing starts one any more.

### Added

- **Delete a team chat channel permanently.** An owner or
  admin can delete any team or private channel showing in their app; a team
  leader or coordinator the ones they created. Agents, viewers and bank
  guests cannot, and DMs and deal rooms are never deleted this way. The
  channel name must be typed to confirm. Messages, files, reactions, pins
  and notifications go with it; the audit log keeps one row with the name
  and counts, and its earlier rows. **Migration required: 172**
  (`supabase/migrations/172_chat_delete_channel.sql`, as a superuser or
  BYPASSRLS role).

### Team chat quick reactions suit a workplace

- The one-tap reactions on a team chat message are now 👍 ✅ 👀 ⏳ 🙏 👏.
  ❤️ and 😂 are gone from the quick row; the full emoji picker is
  unchanged, and reactions already on messages stay.

### Team chat no longer shows colleagues as "Unknown"

- Team chat read its list of names once per page load and, if that read
  failed, waited a full minute to try again, so every name on the screen
  showed "Unknown" in the meantime. A failed read is now retried within a
  second, the last good list stays in memory, and a name stays blank
  rather than "Unknown" while the list is still loading. No migration.

### Unassigned chats go to whoever called the customer

- **Migration required: 171** (`171_calls_outbound_number_index.sql`, an
  index only; the feature works without it, more slowly).
- An inbound WhatsApp message on a chat no person has touched now looks
  for the sender's number in the workspace's whole call history. If
  someone called that number from an extension, the chat is assigned to
  the most recent caller who is still active staff, whether or not the
  call was answered, instead of staying with the admin who connected the
  number. They get the usual assignment bell, and the contact moves to
  them. A chat a person has replied in or released is left alone, and so
  is a contact another agent owns. Because the chat now has a person, the
  AI bot leaves it alone, as on any assigned chat. Flows and journeys
  still run.
- An automation's _round robin_ assign step now only takes a chat with no
  assignee. An assign step that names a person still reassigns. See
  `docs/yeastar.md`.

### Mapping an extension claims its earlier calls

- Calls made on an extension before an admin mapped it to a person were
  stored with no person, so that person's Call report talk time came out
  below the PBX's (for example 1h 07m against 01:12:55). Mapping an
  extension (Settings → Phone system → Extensions) now gives the person
  every earlier call on it that has no person; calls that already
  belong to someone stay theirs. No migration.

### Tracker updates go into the submission group

- **Migration required: 170** (`170_submission_group_system_messages.sql`
  adds `compass_notifications.submission_group_id` and `group_message_id`).
- A Compass status update (`POST /api/v1/compass/notifications`, type
  `text`) for a customer whose submission has a live WhatsApp group is
  posted only into that group (matched by `reference` = submission id,
  else the customer's newest live group), during the 2-day hold after a
  final status too. Otherwise it is sent 1:1 as before; images and
  documents are always 1:1. Notifications now carry `delivered_to` and
  `submission_group_id`; new errors `customer_opted_out` (422) and
  `group_send_failed` (502) and `group_lookup_failed` (503). See `docs/compass.md` §5.

### Assigning a chat moves its contact too

- **Migration required:** apply `169_contact_follows_assignment.sql`.
- When a chat is assigned or reassigned to someone (from the chat
  header, Take over, an automation, a flow or the API), its contact
  now becomes theirs as well, so it shows under their contacts.
  Unassigning a chat leaves the contact with whoever had it.
- Every contact now keeps a permanent record of who created it
  (`contacts.created_by`: the person who added it, or for contacts made
  by incoming messages, the API or background jobs, the owner they were
  created for). It is not shown anywhere and nothing
  changes it; existing contacts take their current owner.
- The Contacts screens' "Created by" column is now "Owner", since
  that column shows whose contact it is and that now moves.
- The assign confirmation says the contact moves with the chat.

### Inbox: confirm before assigning a chat

- Picking a person in a chat's assignee menu (or Unassign) now asks
  first: "Assign this chat?", "Reassign this chat?" (naming who it
  moves from and to) or "Unassign this chat?". Nothing changes until
  you confirm; picking the person who already has the chat does
  nothing. No migration.

### Team chat: only leaders, admins and coordinators create channels; clearer channel types

- **Migration required:** apply `168_chat_channel_creators.sql`.
- Creating a team or private channel is now for owners, admins, team
  leaders and coordinators. Other agents and viewers no longer see the
  New channel button and the database refuses them; they still start
  direct messages as before. Settings → Team chat → Role permissions
  shows the rule (viewers: a dash; agents: "Coordinators only").
- The New channel dialog now names each kind and says who sees it:
  **Team channel — open to all staff**, **Private channel — invite
  only**, **Deal room — WhatsApp group with the customer**, with an
  example use for each and matching name and topic hints.

### Calls: Team call recordings page for team leaders and admins (no migration)

- A page to listen to your team's call recordings: choose a period,
  team, person, direction and minimum length, see per person how many
  calls were recorded and for how long, then play the recordings one by
  one. A team leader sees the teams they lead, an admin everyone. Plays
  are logged as before. No migration.

### Inbox: Draft a reply with AI reads the conversation and what you typed

- The draft is written from the last messages as a transcript (who said
  what and when, campaign templates and media included, and the campaign
  the customer is answering), so it answers what the customer actually
  wrote since your last message, or follows up when you spoke last,
  instead of a generic greeting.
- Type a rough reply or a note ("ask for salary cert + 3 months
  statement") and press the AI button: the draft says that, polished and
  fitted to the conversation, keeping your names and numbers. **Undo**
  puts your text back. If you keep typing while it writes, your text is
  kept. No migration.

### Members: admins edit a member's name and login email

**Migration required: 167** (`167_member_details_change.sql`). Apply
after 166 as `supabase_admin` (it refuses a role without superuser or
BYPASSRLS, like 140); re-runnable. An owner or admin can now change
another member's full name and login email from Settings → Members, on
the same terms as setting their password: only for someone below them
in this workspace and in every other workspace the person belongs to.
The new email is the login from then on, with no confirmation mail; an
address another login already uses is refused. Name and email are
shared by all of the person's workspaces, and each change is recorded
in their audit logs as `details_changed`.

### Calendar: every event type always shows

No migration. The Calendar's left rail no longer has the "Calendars"
checkboxes (My events, Invitations, Meetings, Workspace meetings,
Tasks) that hid a type of item. Everything is always shown, including
meetings open to the whole workspace. A choice saved in a browser
before this change is ignored.

### Broadcasts: templates with named variables

No migration. A template synced from Meta in its named format (`Hello
{{customer_name}},` rather than `{{1}}`) showed "Preview not available."
on the broadcast's Personalize step, with nothing to map. Its variables
now get the usual field picker and preview, a Meta send tags each value
with its `parameter_name` (Meta refuses positional values for such a
template), and Whapi/OpenWA render the names locally. Mappings left over
from a template chosen earlier in the wizard are no longer sent.

### Compass's withdrawn statuses close the case

**Migration required: 166** (`166_compass_finished_statuses.sql`). Apply
after 165 as `supabase_admin` (it refuses a role without superuser or
BYPASSRLS); re-runnable. Compass sends its own labels "Customer
Withdrawn" and "Agency Withdrawn", which only the exact word `WITHDRAWN`
used to close, so those cases stayed open at Submitted. They now count as
finished: the case closes as Withdrawn and its submission ends. The
migration also closes the open cases already holding either label; their
submissions end within about 5 minutes through the automations cron.
Both labels show as grey chips. Other Compass statuses are unchanged and
still shown word for word.

### Uploaded files can no longer run as a page (security)

**Migration required: 164** (`164_storage_safe_mime.sql`). Re-runnable;
apply it before or with this build, as `supabase_admin` or `postgres`.
**Server change required:** the nginx headers on `/supabase/storage/`
in `docs/security.md` ("Stored file types"); the migration alone does
not close the hole. Files posted in team chat, shared in a deal room
and call recordings are now stored only with a safe file type: an HTML,
SVG, XML or script file is kept as a plain download
(`application/octet-stream`) instead of opening as a page on the app's
own address, where it could have taken over the session of whoever
opened its link. The migration also makes the database refuse those
types for the three buckets on a direct upload, on a type list such as
`audio/x, text/html`, and on Storage's copy route when it sets a new
type. It cannot stop a copy that keeps the type stored on disk with the
source file, and the public buckets (avatars, chat-media, flow-media)
also accept a type list, so the nginx headers are what make every
stored file safe, old ones included. Deal-room transcripts now download
rather than open in the browser. Forwarding a team-chat file stored
before the update with a type that is no longer accepted (for example
Markdown or a macro-enabled Office file) now fails.

### Three permission gaps closed (team chat, Smart insights)

**Migration required:** apply `supabase/migrations/165_security_lows.sql`
(after 160, as a superuser or BYPASSRLS role like 156–160).
Forwarding a message with files now checks the copied files themselves
in storage (size and type must match the original), so a
person who may send voice notes but not upload files can no longer slip
an arbitrary file through as a "forward". In team and private channels
only a workspace owner or admin can change the role of a channel admin
(anyone may still step down themselves), and a bank guest can never be
made a channel admin. A channel admin who is not a workspace owner or
admin can no longer demote or remove a co-admin either, and the members
panel no longer offers it. Smart insights settings refuse an
interested-reply tag from another workspace with a clear message and
record who saved them.

### Security: small hardening (2026-10-31 audit)

No migration. The OpenDesk (Taamul sales) webhook now stops reading a
body past its 256 KB cap even when the sender omits Content-Length,
instead of buffering it before the signature check. The AI playground
clips each test turn to 4,000 characters, so one request can no longer
spend a multi-megabyte prompt on the account's provider key. Editing a
team with a `null` or non-object JSON body is treated as an empty edit
instead of a 500.

### Shared PC: no leftovers between logins

No migration. Team-chat unsent drafts and the Calls keypad's recent
dials are now kept per person (and workspace) in the browser and removed
on sign-out or when another user signs in, so the next login no longer
sees the last person's note or customer numbers. The broadcast wizard's
flow list cache is per workspace, and the shared reference-data cache is
emptied when another tab signs in as someone else.

### OpenWA numbers refuse internal media links

No migration. The OpenWA gateway runs on the same server as the app
and fetches a message's media link itself, so a link pointing at the
server or the private network (`https://127.0.0.1/…`, `10.x`, a name
that resolves inward, the cloud metadata address) could have been read
by the server and sent on WhatsApp. Media sends from an OpenWA number
— Inbox, broadcasts, automations, flows and template headers — now
need an https link to a public address, or one of the app's own
storage links; any other fails as an ordinary send failure. Whapi and
Meta numbers are unchanged: their clouds fetch the link.

### Remind me, from any WhatsApp chat

No migration. A bell button in the header of every Inbox and Team inbox
chat saves a reminder about that customer and chat: write what to do
("Ask for the renewed trade license"), pick Tomorrow, In 1 week, In 1
month, In 3 months (each at 09:00) or any date and time, and add a note
if you like. It is saved as a follow-up task for you (or for a
colleague you may assign the chat to), so it shows on the calendar, on
the customer page and in the home Tasks panel, and the bell rings 15
minutes before it is due. The confirmation offers Undo, and the same
window lists the customer's upcoming reminders with a Done button.
Agents and above; viewers don't see it.

### Faster switching between screens and chats

No migration. Screens you have already opened in this tab — the Inbox
and its chats, Team inbox, team chat channels, Contacts, the customer
page and Pipelines — now show their last view at once and refresh it in
the background, instead of starting from a blank screen every time.
Hovering a chat or channel starts loading it, the first load of a
screen asks for its data in fewer round trips, and admin pages are
prefetched with the rest of the menu.

- The copy is kept only in the open tab's memory, separately for each
  person and workspace. It is never written to disk, is wiped on
  sign-out or workspace switch, and every screen is refreshed the moment
  it is shown, so edits, deletions and lost access still show.
- An unsaved change on a page that asks before you leave (the flow
  editor, AI agents) holds a workspace switch: if you choose to stay,
  reload the page before carrying on.

### Bank coordinators work their banks' cases and submissions

**Migration required: 161, 162 and 163** (`161_bank_coordinator_access.sql`,
`162_bank_coordinator_case_lists.sql`, `163_bank_coordinator_submission_groups.sql`), applied in
order, as a superuser or BYPASSRLS role, **before** you deploy this build.
Re-runnable.

- **Cases.** A coordinator of a bank (Settings → Members) reads and works
  every case of that bank. They cannot reassign it. The case lists and the
  bank's space in Banks include these cases for them.
- **Submission groups.** The same people read and send in the bank's
  active submission groups as Coordinator, even when they are not on the
  group's list. Ended groups are unchanged.
- Taking the bank away removes the access at once.

### Team chat: voice notes, forwarding, permissions, moderation and export

**Migration required: 156, 157, 158, 159 and 160** (`156_chat_messaging_v2.sql`
onward), applied in order, as a superuser or BYPASSRLS role (157 to 160
refuse otherwise), **before** you deploy this build. Re-runnable. Nothing
changes for anyone until an owner or admin saves rules in Settings → Team
chat: every default keeps today's behaviour.

- **Voice notes.** Record in the composer (and in threads) with a live
  level meter, up to 15 minutes, and review before sending. A
  WhatsApp-style player (1×, 1.5×, 2×, waveform, download) plays voice
  notes and any audio file, and the author sees who played theirs.
- **Messaging.** Quote replies, forwarding to up to 5 channels or DMs
  (a forwarded message pings only the members of a DM), a formatting
  toolbar and shortcuts (bold, italic, strike, code, quotes, lists),
  an emoji picker and any emoji as a reaction, "Seen by" in DMs and
  channels of up to 20 people, and a "New messages" divider.
- **Files.** A Files panel per channel (All, Images, Voice, Video,
  Files, jumping to the message), a full-screen image viewer, inline
  video and file-type icons.
- **Access control.** Settings → Team chat → Permissions: a role matrix
  of twelve capabilities ("Use recommended", "Allow everything"), edit
  and delete windows, and per-channel posting rules (announcement
  channels, thread replies, @channel). Team channels can be limited to
  a minimum role and to teams. A sensitive-data guard (card number,
  Emirates ID, IBAN) can warn, or block in channels with bank guests or
  everywhere.
- **Moderation and compliance.** Removing someone else's message asks
  for a reason and reads "Removed by an admin"; channel admins can
  restrict a member from posting for 1 hour to 30 days; owners and
  admins can export a channel to CSV (up to 10,000 messages, reason
  required). Everything is in the audit log. Messages are still never
  deleted automatically, and voice notes are not transcribed.
- **Fixes after the first cut.** A posting timeout is now its own record,
  so leaving and rejoining a channel does not clear it and restricting
  someone in a team channel does not join them; the composer says
  "You can't post here until …" and the members panel shows "Restricted
  until". Managing a restricted team channel needs being inside its
  audience (owners and admins excepted), and a channel whose teams were
  all deleted stays closed to everyone but owners and admins until it is
  saved without teams. A forward may carry only exact copies of the
  source's files, and a stored file can belong to one message. The
  typing indicator ("Sara is typing…") now shows in channels and
  threads. Erasing a person also removes the bells and queued pushes of
  forwarded copies. The sensitive-data warning appears when a channel's
  guest status is unknown. A removal reason needs 5 non-blank
  characters, a refused removal keeps the dialog, CSV cells starting
  with `=`, `+`, `-`, `@`, tab or CR are neutralised, and the 30-day
  timeout ends 5 minutes short of 30 days. Re-running an older 157 to
  160 file no longer drops the audit-action CHECK (apply them in order,
  once). Quotes and the "Replying to" bar follow later edits, removals
  and erasures, and a quote that cannot be loaded shows as unavailable
  after a few retries.

### Fixes: drafts stay with their chat, OpenWA menu answers, unsent attachments

**Migration required: 155_chat_media_staged_sweep.sql**. Additive and
re-runnable. Without it the hourly clean-up of unsent attachments logs
an error and deletes nothing; everything else works.
- **Each chat keeps its own draft.** Switching chats no longer carries
  what you typed, an attached file or a reply quote into the next chat,
  where it could go to the wrong customer. The draft waits with its own
  chat and comes back when you return (while the tab stays open). A file
  still uploading, a voice note or an AI draft that finishes after you
  switch goes to the chat it was started in.
- **Unsent attachments are cleaned up.** A file attached in the inbox
  but never sent is deleted after 30 days. Sent attachments and template
  and broadcast headers are never touched. A draft attachment kept that
  long in an open tab is not sent: the inbox says so, and you attach it
  again.
- **OpenWA menus understand typed answers.** On an OpenWA number, where
  buttons and lists arrive as a numbered list, a customer who types the
  number (Arabic digits and "option 2" too) or the option's exact name
  moves the flow on, with or without Smart insights. Menus sent by
  automations or the journey bot are not matched yet.
- **A team leader's Inbox stays theirs.** A teammate's brand-new chat no
  longer pops into a team leader's personal Inbox; it is in the Team
  inbox, as before.

### Translate Arabic messages in the inbox

**Migration required: 154_message_translations.sql**, applied with 153,
before the new build goes live. Additive and re-runnable. Without it the
buttons still work, but translations are not saved and their token use
is not logged.
- **Translate** under an Arabic customer message shows it in English in
  the same bubble, with **Show original** to switch back. The
  translation is saved, so the next click, by anyone, is instant and
  free.
- **Translate to Arabic** in the composer, next to the attachment and
  template buttons, turns what you typed into Arabic in the input box,
  ready to edit and send, with **Undo**.
- Both use the workspace's own AI key (Settings → AI Agents); a new
  translation needs AI switched on there. Token use shows as
  **Translations** in AI usage. See `docs/ai-agent.md`.

### Customer insights 2.0: colour codes and chats pinned until someone acts

**Migration required: 153_insights_v2.sql**, applied **before the new build
goes live** (the inbox, the customer card and the writer read its columns).
Additive and re-runnable on top of 147–152. Everything stays inside the
existing Customer insights switch (Settings → Smart insights).
- **Pinned until someone acts.** A chat whose customer is under time
  pressure, asks for a person, is upset or asks for a call back is pinned to
  the top of the inbox with a coloured reason label, and stays there until a
  person replies, clicks **Handled**, or closes the chat. Bot and automation
  replies don't count; a new message that needs it pins the chat again.
  Admins choose which reasons pin, and the assigned person (else the chat's
  owner) gets a bell. Pins and un-pins show as notes in the chat timeline,
  with who handled it. A "Pinned chats" home tile and a Pinned filter open
  the list.
- **Colour codes.** One colour system for every insight: lead temperature
  (cold → ready), mood (very negative → very positive), each pin reason,
  each product, each objection. Inbox rows get a coloured edge and small
  coloured chips; a "What do the colours mean?" legend explains them; deal
  scores use the same colours.
- **Deeper understanding.** Jev now also judges the customer's mood on a
  five-step scale, what holds them back (rate or fees, documents, doubts
  about qualifying, trust, timing, comparing other offers), whether they
  expect a reply and whether they asked for a call. Every judgment is kept
  per chat, so the card shows whether they are warming up or cooling off and
  whether their mood is improving.
- **Customer card 2.0.** A pinned banner with **Mark handled**, colour-coded
  sections, the objections, up to two **next best actions** ("Call them
  back — they asked", "Acknowledge the problem first", "Send the documents
  checklist"…) and small trend lines for mood and lead temperature.

### Smart insights: Jev across the CRM

**Migration required: 147_smart_insights.sql, 148_campaign_reply_classes.sql,
149_compose_check_events.sql, 150_meaning_triggers.sql,
151_case_status_stage_map.sql, 152_kb_gap_topics.sql**, in order, **before
the new build goes live**: the inbox list and the customer page read the new
conversation columns whether or not a feature is switched on. Apply 151 as
a superuser or BYPASSRLS role, like 122–137. Every feature is **off** until
an admin switches it on in **Settings → Smart insights**, and needs
`TYPESAFE_API_KEY` plus the workspace in `TS_ACCOUNT_IDS`. Operator docs:
`docs/jev-insights.md`.
- **Customer insights.** Every customer message is judged once, after the
  opt-out watch and off the reply path: what they want, how close they are
  to applying, urgency, and whether they are upset or want a person. The
  inbox shows one badge per chat (Urgent, Upset, Wants a person, Hot lead /
  Ready to apply) with filters for each and an Urgent pin under the
  Important pins; the customer panel and page get an insights card; the
  home page gets "Hot leads waiting" and "Upset customers waiting". The
  figures reuse the safety watch's answers when it already judged the
  message, so most messages cost one Jev request.
- **Chat tag suggestions.** Jev suggests a main tag and sub-tag from your
  own tags (an optional **AI hint** per tag in Settings → Chat tags helps
  it). **Suggest** mode shows a chip in the chat header (Apply / Dismiss;
  a dismissed tag isn't suggested again for that chat), and **Suggest a
  tag** asks on demand. **Auto** mode also tags untagged chats on its own
  at or above a confidence you choose, never over a tag a person set,
  running the same automations and deal creation as a manual tag and
  leaving a "Tagged automatically" note in the chat.
- **Campaign reply sorting.** The first reply to a broadcast is sorted into
  interested, question, not now, not interested, wrong person, asked to
  stop or other, before the follow-up flow starts, so flows can branch on
  `campaign_reply_class`. Interested replies can be tagged with a chosen
  tag; the broadcast page shows the breakdown, filters recipients by it,
  and sorts past replies on request. Placeholders are sent blank, so no
  customer name reaches Jev.
- **Message check before sending.** Agents see a warning before sending a
  message that promises an approval, quotes an unconfirmed rate, names a
  bank you don't work with, claims Central Bank licensing, asks for card
  details or OTPs, sounds rude, or (when it starts a chat on a Whapi or
  OpenWA number) reads like a marketing blast. It never blocks: any error
  or a 2.5 s timeout sends at once. Switching chats mid-check keeps the
  message (and any attachment) waiting in its own chat. Admins see 7-day
  counts in Settings.
- **Flows and automations that understand meaning.** A new "Customer
  means…" trigger for flows and automations matches what the customer
  means, in any wording or language, with a Test-a-message box. Keyword
  triggers still win; at most one meaning automation runs per message;
  one Jev request per message serves both engines. Flows also understand
  typed answers to buttons and lists ("2", the option's label, "the
  second one").
- **Compass status → case stage.** Settings → Cases maps each Compass
  status name to a case stage, with Jev suggesting the stage. Final
  statuses can't be remapped, a suggestion is never applied without an
  admin, and "Move N open cases now" only ever moves a case forward.
- **Lead score.** Deal cards show a 0–100 score with reasons and an
  at-risk flag, and the board can sort by it.
- **Knowledge-gap topics.** Questions the bot couldn't answer are grouped
  into topics, with Jev labelling them and checking whether an approved
  answer already covers them (behind its own switch); "Write an approved
  answer" opens the editor on a draft, recomputed daily and on Refresh.

### Sidebar: counts instead of a dot

**Migration required: 146_whatsapp_group_reads.sql** (apply as a
superuser or BYPASSRLS role, like 114). It adds per-person read markers
for WhatsApp groups (`whatsapp_group_reads`), the
`whatsapp_group_mark_read(uuid)` and `whatsapp_group_unread_count()`
functions, and a partial index on inbound group messages.
- The Inbox item in the sidebar showed a pulsing dot when anything was
  unread. It now shows the number of unread chats (99+ above 99), like
  Team chat and Calls already did, and keeps showing it while you are
  in the Inbox.
- **Team inbox** shows its own unread count. For a team leader the two
  now differ: Inbox counts only your own chats (the ones the Inbox
  lists), Team inbox counts your team's too. Before, a leader's Inbox
  dot also lit for teammates' chats.
- **Cases** shows how many of your open cases are past their SLA (the
  home screen's "Overdue cases"), refreshed every 2 minutes.
- **Groups** shows how many WhatsApp groups have messages you have not
  read. Opening a group marks it read for you (only you). A group you
  have never opened counts only if it got a message in the last 7 days,
  so old groups don't all light up the day this ships.

### Dashboard: a home screen for today's work

No migration.
- The dashboard was still the WhatsApp-CRM page (open chats, new
  contacts, messages sent, quick actions, an activity feed). It is now a
  home screen that follows your role. At the top, **Needs your
  attention** counts what is waiting for you, each count opening the
  list it counts: unread chats, chats the AI handed to a person (and
  drafts to approve), overdue tasks, missed calls to return, and cases
  past their SLA.
- **Today** lists your open tasks (overdue, today, the next 7 days),
  which you can tick off here, your agenda (events and meetings, with
  Join when a meeting is about to start), and how many new chats you
  have started today against the limits that protect the WhatsApp
  numbers.
- **Your work** shows your cases (an agent's own, a team leader's
  team, everything for admins: SLA, customers waiting, documents
  missing, bank queries, the most urgent cases and, for leaders, cases
  by stage) and today's calls with their outcomes.
- Team leaders also get **Team activity today** (new chats, reply rate,
  customers waiting and the top warnings); admins also see the health
  of every WhatsApp number and the campaigns sending or scheduled.
- **Trends** keeps the message volume, pipeline value and response-time
  charts. The page refreshes itself every five minutes while open, and
  when you come back to it.

### Calls: a movable call window with the customer's history

No migration.
- The call panel no longer covers the right side of the screen. It is a
  floating window you drag anywhere by its dark top band, and it stays
  where you leave it, also after a reload (remembered per browser). The
  arrow keys move it too, and a double-click sends it back to the
  corner. **Minimise** turns it into a one-line bar with the customer,
  the timer, Mute and Hang up (or the wrap-up countdown once the call
  ends). On a phone it is a bottom sheet. The incoming-call card can be
  moved as well.
- The window now has tabs. **Notes** keeps the outcome, notes and call
  card, and adds a one-click call-back reminder (in 1 hour, 3 hours,
  tomorrow 10:00, in 2 days, or a time you pick) that creates a
  call-back task for you, with Undo. **Customer** shows the owner, open
  deal, last WhatsApp message and consent, the open tasks (tick one
  done) and cases, with links to the customer page and the WhatsApp
  chat. **History** lists your earlier calls with this customer, with
  their outcomes and notes. See section 11 of `docs/yeastar.md`.

### Sidebar: grouped by area of work

No migration.
- The long list at the top of the sidebar is now split under headings
  by area of work, with Dashboard on its own above them:
  **Collaboration** (Team chat, Meetings, Calendar), **Conversations**
  (WhatsApp inbox, Calls, WhatsApp groups), **Customers** (Contacts,
  Pipelines, Journeys) and **Bank submissions** (Cases, Submission
  groups, Banks). Team leaders also get **Team** (Team inbox, Team
  contacts, Team activity). Admins also get **Campaigns & automation**
  (Broadcasts, Automations, Flows), which replaces the one-row "Sales &
  marketing" and the "AI & automation" headings, and **Integrations**
  (Compass, OpenDesk). Settings stays at the foot. A heading shows only
  when there is something under it the person may open.
- Team inbox and Team contacts have icons of their own, no longer the
  same as Team chat's and WhatsApp groups'. Rows are a little more
  compact on desktop to make room for the headings: an agent's sidebar
  still fits a browser window 900 px tall without scrolling, and
  scrolls a little in a shorter one.

### Team activity: OpenWA numbers count as phone numbers

**Migration required:** apply `supabase/migrations/145_team_activity_openwa.sql`.
- An OpenWA number is paired to a phone like a Whapi number and carries
  the same ban risk, so Team activity now treats it the same way: its
  card shows "Phone number" with the warm-up and daily new-chat limits,
  its failures count as phone-number failures, a person's daily count
  includes chats started on it, the composer warns before a new chat on
  it, the bell alerts cover it, and the optional block refuses a new
  chat on it over the limit. The Safety Meter stays Whapi-only (it is
  Whapi's own API). See `docs/team-activity.md`.

### Phone system: calls stuck as live are settled

- A call whose end event never reached the CRM no longer stays
  "ringing" or "in progress" for ever. Two hours on, the phone-system
  cron reads the PBX's call records and settles it with its real
  outcome, talk time and recording; with no record after a day it is
  closed as answered (was in progress) or failed (was ringing) and
  marked `settled_without_cdr`. No tasks or bells. See section 10 of
  `docs/yeastar.md`. No migration.

### OpenWA: a third way to connect WhatsApp numbers

**Migration required:** apply `supabase/migrations/144_openwa_provider.sql`.
- A WhatsApp number can now be connected through OpenWA, a self-hosted
  linked-device gateway running beside the app, as well as Whapi and the
  Meta Cloud API. See `docs/openwa.md` for setting it up.
- A phone that links just after the connect dialog gives up is kept,
  not deleted when the dialog closes.
- A new number's first link no longer alerts owners that it is
  "connected again", and the Settings list no longer hides the
  "connected again" alert for a number that came back.
- Disconnecting while OpenWA is unreachable warns that the session may
  still be running on the gateway.
- Connects abandoned for 30 minutes are cleaned up on the gateway and
  removed.

### A new light theme

No migration. Visual only.
- Light mode is rebuilt around the brand: a cool blue-tinted page under
  soft-white cards, deep navy text and the brand blue for buttons, links
  and selection, instead of grey on grey. Still no pure-white surface.
- The side navigation is the brand navy in light mode (it was near
  black).
- Every form field now looks the same: soft white with a visible
  border. Grey-filled fields remain only where a value is read-only.
- More colour where it helps you scan: dashboard figures and shortcuts
  have their own colour, customers without a photo get a coloured
  initial in the inbox, and broadcast statuses are readable in light
  mode (scheduled, sending and failed used a pale text colour).
- Dialogs dim the page behind them in light mode, and the sign-in page
  has a soft brand-blue glow.
- Dark mode keeps its look. The few changes that show there too: the
  coloured dashboard tiles and initials, the blue timeline filter, the
  readable broadcast statuses, and primary buttons now change shade on
  hover (they gave no feedback before).

### Notifications move to a bell in the top bar

No migration.
- A bell next to the light/dark switch shows how many notifications
  are unread. Clicking it opens a dropdown with the latest
  notifications, "Mark all as read", and a "View all" link.
- The Notifications item is gone from the sidebar. The page still
  exists at `/notifications` (push notifications and "View all" open it).

### Team chat: choose who may message whom (migration 143)

**Migration required: 143** (`143_chat_dm_rules.sql`, apply as a
superuser or a BYPASSRLS role; apply it before
deploying, since the settings screen and the New message picker call
its functions).
- Settings → Team chat gains a Direct messages section: for each pair
  of roles (admin, team leader, coordinator, agent, viewer) an owner or
  admin picks *not allowed*, *same team only* or *everyone*. Owners can
  always message everyone.
- A pair that is not allowed cannot open a DM, and existing DMs between
  them are hidden from those people (not deleted; relaxing the rule
  shows them again). Admins can still open any DM through the audited
  read.
- Nothing changes until rules are saved. "Use recommended" fills in:
  agents and viewers may message their own team leader, admins and
  coordinators, not each other.

### Bank coordinators join their submission groups (migration 142)

**Migration required: 142** (`142_coordinator_whatsapp_numbers.sql`,
apply as a superuser or a BYPASSRLS role; the TS reads the new column
and passes the new `sg_open` parameter, so apply it before deploying).
- Settings → Members gains a WhatsApp number for each coordinator, the
  number they are added to their banks' submission groups with.
- When the submission tracker opens a WhatsApp group for a case with a
  bank, every coordinator of that bank who has a saved number is added
  to the group (up to 5 coordinator numbers, the request's
  `coordinator_phone` included), and each coordinator of the bank joins
  the group's access list as Coordinator. Their messages in the group
  are logged as the coordinator's. Submissions without a WhatsApp group
  are unchanged.
- A group's name defaults to `<company> x Taamul Credit`; a `subject`
  sent by Compass still wins.

### Calls screen shows people's calls by role

No migration.
- An agent's Calls screen lists only their own calls, a team leader's
  their own and their teams', an admin's everyone's. Team calls and the
  team's Missed calls no longer include other people's calls on
  customers the leader can see; those stay on the customer's page.
- A call between colleagues shows the other person (or "Ext 2122" when
  their extension is not mapped) instead of "Unknown caller"; a leader
  or admin looking at two others' call sees both sides.
- The Colleagues, Unrouted, and Groups & queues tabs are gone from the
  Calls screen; an old link to one opens My calls.

### Phone calls with several PBX records are combined

No migration.
- When the PBX sent several end-of-call records for one call (a ring
  group, a transfer, a no answer followed by voicemail or a failed
  record), the CRM kept only the last one, so a call could show the
  wrong status, talk time, start time and person. All records are now
  kept and combined: answered if any is answered, talk time of the
  longest answered one, the earliest start, and the answering person.
- A missed-call task opened by an early no-answer record is closed when
  an answered record follows.
- Calls stored earlier can be repaired with
  `npx tsx scripts/pbx-repair-call-legs.ts` (dry run), then `--apply`.
  It leaves tasks and recordings alone.
- The gateway's call-record backfill no longer drops every record of a
  call after the first (they all share one PBX id).
- Calls made before the PBX's live feed was connected can be imported
  from its call records with
  `npx tsx scripts/pbx-import-cdr.ts --from <ISO> --to <ISO>` (dry run,
  at most 24 hours), then `--apply`. It skips calls already in the CRM
  and never opens tasks, rings bells or settles call-backs; recordings
  are fetched by the cron as usual.

### WhatsApp groups and Submission groups redesigned as split views

- Both pages are now an Inbox-style split view: the list stays on the
  left, the selected group opens on the right (one pane at a time on a
  phone).
- WhatsApp groups: the chat sits in the middle and a "Group info" panel
  (members, invite link, join requests, settings, managers, leave)
  docks on the right on wide screens, or opens from the Info button.
  Old `?tab=` links open the matching section.
- Submission groups: rows and the header show the company the tracker
  sent instead of the raw submission id and the contact's WhatsApp
  name; the contact appears as "Contact: <name>" when it differs. The
  reference is shortened (copy for the full one), the tracker status is
  coloured, search matches the company, and a "My groups" filter was
  added. A submission without a WhatsApp group shows its details and
  people instead of an empty chat.
- The cases list and the case page show the linked contact's own name
  under the company ("Contact: <name>").

### Delete WhatsApp groups you left

- Owners and admins can delete a WhatsApp group your number has left
  from the CRM: "Delete from CRM" in the group's info panel or ⋮ menu,
  or "Delete all left groups" above the list under the Left filter.
  It removes the group and its saved messages from the CRM only;
  WhatsApp is not affected. Groups the number is still in can't be
  deleted. No migration.

### Cases show the company the submission tracker sent (migration 141)

**Migration required: 141** (`141_submission_customer_name.sql`, apply as
a superuser or a BYPASSRLS owner of `submission_groups`; the TS reads the
new column, so apply it before deploying).
- `POST /api/v1/submission-groups` now keeps the request's
  `customer.name` on the submission group. It used to be used only when
  the phone matched no contact, so most cases showed the contact's own
  name (often a person's WhatsApp name, or blank) instead of the
  company.
- The Cases inbox, the case page and the bank workspace case list show
  that name as the customer, falling back to the contact's name. CRM
  contacts are not renamed.
- Existing groups are backfilled from their subject: Compass titles a
  group `<company> - <ref>`, so the trailing ` - <ref>` (or our own
  ` · <submission id>`) is dropped; a subject that is only a phone
  number gives no name.

### Voice notes look and play like WhatsApp

No migration.
- A voice note in the inbox and team inbox is now a round play button,
  the clip's own waveform (click or drag it to jump), a running clock
  and a 1× / 1.5× / 2× speed pill, instead of the browser's audio bar.
  Starting one pauses any other that is playing; download stays.
- Browser-recorded notes now show their real length (Chrome used to
  show none) and can be seeked.
- Recording shows a live meter of your microphone, the clock (red in
  the last 30 seconds) and the 5:00 limit; the take can be played back
  before it is sent.

### Admins can set a member's password (migration 140)

**Migration required: 140** (`140_member_password_change.sql`, applied
as a superuser or BYPASSRLS role, like 092).
- Settings → Members has a key button on each row an owner or admin may
  change: it sets that person's password, shown in plain text and
  starting as a suggestion so it can be passed on, as in Add person.
- An admin can set the password of team leaders, agents, viewers and
  bank guests; the owner can set anyone's. Nobody sets their own here:
  that stays in Settings → Login & security.
- One login opens every workspace it belongs to, so the change is
  refused when the person also belongs to a workspace you do not
  administer above them.
- Each change is recorded as **Changed a password** in Settings →
  Privacy & compliance → Audit log, in every workspace the person
  belongs to.

### Settings: a side menu, search and a map of every section

No migration.
- Settings now has a menu down the left (on narrower screens, behind the
  bar at the top), grouping its sections as **My account**, **Workspace**,
  **WhatsApp**, **Inbox & CRM**, **AI & automation**, **Cases &
  collaboration**, **Privacy & compliance** and **Integrations**. It
  replaces the two rows of tabs.
- Moved: Members and Teams to Workspace; Cases, Deal rooms and Team chat
  to Cases & collaboration; Vault, Consent and retention and the Audit
  log to Privacy & compliance; Deals & currency to Inbox & CRM; the
  Journey bot beside AI Agents. The workspace's name and archiving are
  now **Workspace → General**.
- **Search settings** at the top of the menu finds a section by its name
  or what it is for (try "password", "currency" or "QR").
- The Overview lists every section you can open, each with a one-line
  explanation, or its live status: WhatsApp connection, members and
  pending invites, templates awaiting Meta, custom fields, the AI
  assistant.
- The account menu's **Settings** now opens the Overview rather than the
  WhatsApp connection.
- Links to a section (`/settings?tab=…`) are unchanged.

### Every chat message names its sender

No migration.
- In the Inbox, the Team inbox and the Campaign inbox, every message
  has a small line at the top of its bubble saying who sent it: the
  customer's name, the team member who replied (your own read
  "Name (you)"), **AI assistant**, **Bot** (flows, automations, the
  journey bot) or **Team** when no person was recorded (Compass
  notifications, the public API, and replies from before the CRM
  recorded who sent them). Hover the last three for what they mean.
- A quote of a message, the Forward preview and the photo viewer name
  the same sender. They used to say "You" for everything the business
  sent, whoever sent it.
- In a WhatsApp group's chat, outgoing messages are named too: the team
  member who sent it from the CRM, or **Your number** for one sent from
  the phone.

### OpenDesk: interested contacts from the Taamul sales app (migration 139)

**Migration required: 139** (`139_taamul_sales_interested.sql`).
- New endpoint `POST /api/taamul-sales/webhook` receives the sales app's
  signed "contact marked as interested" events.
- They are stored in a separate OpenDesk list, not in the CRM's
  contacts, and shown to admins under **Integrations → OpenDesk** next
  to Compass: customer, company, phones, trade licence, agent, call
  notes and lead, with search and a details view per contact.
- Set `TAAMUL_WEBHOOK_SECRET` and `TAAMUL_WEBHOOK_ACCOUNT_ID`; see
  `docs/taamul-sales.md`.

### Cases show the submission tracker's own status

No migration.
- The case page, the Cases inbox and a bank's Cases tab now show a
  submitted case's status exactly as the submission tracker (Compass)
  sent it, e.g. **UNDER_REVIEW**, instead of the CRM stage name. Leads,
  and cases the tracker has not reported on yet, still show their stage.
- The same goes for the customer page's Cases card, the case picker on a
  bank's page, and the Submissions table under Integrations → Compass
  (its column is now **Status**). Whatever name Compass sends is shown
  as sent; nothing is translated, re-cased or mapped.
- Each of Compass's status names has its own colour: To Submit sky,
  Inhouse Review indigo, Submitted blue, Bank Review violet, Awaiting
  Customer Response amber, Returned to RO orange, Awaiting Fulfillment
  teal, Approved green, Declined red. Any other status takes the colour
  of the stage it names, else of the case's stage. The Compass
  Submissions table shows the same coloured chip.
- The stage itself is unchanged underneath: SLA timers, closing a case,
  the stage filter, Move stage and the bank dashboard still use it.

### Deals follow the chat's tags (migration 138)

**Migration required: 138** (`138_tag_deals_follow_chat.sql`).
- A deal opened from a chat tag now carries the sub-tag in its title,
  e.g. **Jane Doe · ADCB**.
- Re-tagging a chat with another tag linked to a stage (Pipelines →
  Manage pipeline) moves the customer's open deal to that stage instead
  of leaving it; with no open deal, one is created as before. A tag
  linked to no stage moves nothing.
- Changing only the sub-tag updates the deal's title. A title someone
  edited by hand is kept.

### Case stages follow the submission's status (migration 137)

**Migration required: 137** (`137_submission_status_stage.sql`, apply as a superuser or BYPASSRLS role).
- A case now moves when Compass reports its submission's progress. Compass
  sends a status such as `UNDER_REVIEW` or `DOCUMENTS_REQUESTED` and no
  stage, so until now every open case stayed at **Submitted**. A status
  now moves the case to the stage of the same name (Under review,
  Documents requested, …); final statuses close the case as before. A
  stage Compass sends explicitly still wins.
- Applying the migration catches up once: every open case still at
  Submitted moves to the stage its submission last reported.

- Right-click menu: right-clicking anywhere in the app now opens Taamul Connect's own menu instead of the browser's: the actions of what you clicked (a chat in the Inbox list: open, open in new tab, customer page, copy phone or name; a message: reply, react, copy text, forward), then link, image and selected-text actions, then Back, Forward, Reload, Copy page link and a light/dark switch. Text fields keep the browser menu (spell check, paste), and holding **Shift** while right-clicking always gives the browser menu. A long-press on a message on a phone still pins its toolbar. No migration.
- Right-click menu in Team chat: a message offers reply in thread, react, copy text, copy link to message, pin or unpin, save or unsave, edit, edit history and delete (with its confirmation), each only where the message's own toolbar offers it; a channel or DM in the chat sidebar adds Mark as read (when it has unread messages) and Mute or Unmute to the usual link actions. A notification offers Open and, while unread, Mark as read; a calendar entry offers Open details plus what its popover offers (Join, Open meeting and Copy link for a meeting, Open contact for a task, and Edit and Delete for an event you organise, with the same "This event / All events" question); a meeting on the Meetings list offers Join (when the list shows it), Open details and Copy link. No migration.
- Workspaces: the workspace rail at the far left of the sidebar is gone. Switching workspace, and creating one (owners and admins), now happens in **Settings → My account → Workspaces**, which lists every workspace you belong to with your role, team-chat unread and mentions. A bank guest can open that one Settings section (from the account menu's **Workspaces** item) and nothing else of Settings. No migration.
- Cases: cases now come only from the submission tracker. The **New lead** button on the Cases page, **Open lead** on the customer page's Cases card and **New lead** in the customer page's menu are gone, and `POST /api/cases/leads` answers 405. Leads opened earlier stay and still attach to their submission. No migration.
- Spreadsheet and PDF limits: an `.xlsx` (broadcast audiences, approved-answers import) is refused when it places a cell past Excel's own grid (column XFD, row 1,048,576), places more than 2,000,000 cells, has more than 50 tabs, or unpacks to more than 50 MB per part or 100 MB in all. A knowledge-base PDF is refused past 500 pages, past 2,000,000 characters of text (split the file; it is not cut short), or when reading it takes over 20 seconds. No migration.

### Cases without WhatsApp groups (migration 136)

**Migration required: 136** (`136_submission_without_whatsapp.sql`, apply as a superuser or BYPASSRLS role).
Apply it **before** deploying this version: the app now reads
`submission_groups.wa_mode`, and without the column every submission-group
and case conversation read fails.
- A submission from Compass now always reaches the CRM as a case, even with
  no Whapi number connected. Whether it also gets a WhatsApp group is a new
  switch, **Settings → Cases → Open a WhatsApp group for each submission**,
  **off by default**; only owners and admins can change it.
- Off: a new submission opens the case only. Compass gets `201` (or `200`
  on a repeat), never `202`; it no longer needs a Whapi number, ignores a
  `channel_id`, and does not refuse an opted-out customer, because nothing
  is sent to them.
- On: each new submission also gets its WhatsApp group, exactly as before.
- A case keeps what it was opened with: turning the switch on or off only
  changes new submissions.
- The public API's submission group now carries `whatsapp.mode` (`"group"`
  or `"none"`). On a `"none"` submission a final status ends it and closes
  the case with nothing to close on WhatsApp.
- On a case without a WhatsApp group the Conversation tab says so instead
  of showing a composer, and a reply or documents request is refused with
  "This case has no WhatsApp group".

### Security hardening (migration 135)

**Migration required: 135** (`135_security_hardening.sql`). SQL only:
- Automations, automation steps, flows, flow nodes, broadcasts and broadcast
  recipients are now admin-only writes in the database too. Every screen and
  route already was, but an agent could write them straight through the API
  with their own sign-in (for example an active automation forwarding every
  customer message to an outside webhook, or a scheduled broadcast).
- Transferring ownership takes the per-person lock, so two concurrent
  transfers can no longer leave two owners.
- A team's new leader or members must be live staff: no bank guests, no
  deactivated people. Someone already on the team stays when it is saved.
- An invite link whose creator may no longer grant its role, or whose
  workspace is archived, now shows as expired on the join page instead of
  naming the workspace (redeeming it was already refused).
- Nobody can change their own `profiles.email` directly; email changes go
  through sign-in settings, as the app already does.

### Compass case sync (migration 134)

**Migration required: 134** (`134_compass_case_sync.sql`), as a superuser or
BYPASSRLS role. SQL only so far: `cases.external_url` / `external_changed_at`;
a per-account `managed_externally` switch (`case_settings_set`, owner/admin)
under which staff can no longer move the stage, edit bank/product/amount, set
the outcome reason or mark documents received/rejected on a submitted case
(`MANAGED_EXTERNALLY`; leads stay editable); `case_sync_from_submission`, the
API path that applies the submission app's stage, details, outcome reason and
documents (stale updates ignored); a webhook outbox fed by triggers
(`case.stage_changed`, `case.lead_created`, `submission_group.ready` /
`.failed` / `.ended`, `contact.opted_out`), queued only for subscribed
endpoints; and `compass_link_contact_by_phone`.

User-visible API and UI changes:

- `PATCH /api/v1/submission-groups/{submission_id}` also accepts
  `changed_at`, `stage`, `outcome_reason`, `bank`, `product`, `amount`,
  `compass_url` and `documents` (`status` optional then) and answers a
  `sync` block; stale updates are ignored, refusals are `422` with a code.
- New `GET /api/v1/case-stages` and `GET /api/v1/case-documents`
  (scope `submission_groups:read`).
- The webhook vocabulary gains `case.stage_changed`, `case.lead_created`,
  `submission_group.ready`, `.failed`, `.ended` and `contact.opted_out`,
  sent by the automations cron (at most once).
- Settings -> Cases: the switch **Submitted cases are managed in Compass**;
  a locked case answers `MANAGED_EXTERNALLY` and shows a banner with an
  Open in Compass link and the last sync time.
- `docs/compass.md` is now the full contract for the Compass team
  (base URL `https://<your-crm-host>/api/v1`, a third API key, sync,
  webhooks, go-live checklist); `public-api.md`, `cases.md` and
  `submission-groups.md` describe the sync and the lock.

### Coordinators (migration 133)

**Migration required: 133** (`133_coordinators.sql`), as a superuser or
BYPASSRLS role; asserted by `supabase/ci/verify-coordinators.sql`. An owner
or admin can give an agent or team leader one or more banks in Settings ->
Members, which makes them that bank's **coordinator**. An agent shares a
customer's chat with a bank's coordinator from the chat header; the
coordinator is notified, sees the chat in their inbox as "Shared · BANK",
can read it and reply from the chat's own number, and sees the contact read
only. A share lasts until it is revoked. See
[docs/coordinators.md](docs/coordinators.md).

### Banks: summary strip, case columns, new dashboard figures (migration 131)

**Migration required: 131** (`131_bank_dashboard_leads.sql`), as a
superuser or BYPASSRLS role, after 130. The bank page header shows open
cases, members now by role, open Action needed items and your role here.
The Cases tab adds the customer (linked), an SLA chip with the next due
date and a Lead chip, sorted most overdue first. The Dashboard adds
Pre-submission, With the bank, Account openings, Financing (count and
exact AED amount, replacing Amount in pipeline) and lead Conversion. Losing
access now explains that it returns with your next open case of the bank.
See `docs/cases.md`.

### Case leads (migration 130)

**Migration required: 130.** A case can now start as a lead: no
WhatsApp group, three pre-submission stages (Interested, Data collection,
Review) before Submitted. Agents open one with `POST /api/cases/leads`; a
later submission for the same contact and bank attaches to it. Staff open
a lead from the customer page (Cases card, **Open lead**); the case page
shows a lead banner and offers only the stage moves allowed, and the Cases
inbox marks leads with a Lead chip. A cold lead
ends as Withdrawn with the new outcome reason No response. Bank stage lists
must start with the three new stages (the settings screen checks this).
See `docs/cases.md`.

### Cases, CRM memory, the vault and assistant safety (migrations 120-129)

**Migration required: 120-129**, applied in number order, each as a
superuser or BYPASSRLS role. Their SQL is asserted by
`supabase/ci/verify-assistant-safety.sql`, `verify-vault.sql`,
`verify-cases.sql`, `verify-case-tools.sql`, `verify-case-sla.sql`,
`verify-case-inbox.sql`, `verify-bank-workspaces.sql`,
`verify-bank-dashboard.sql` and `verify-crm-memory.sql`.

### Cases

**Migration required: 122-128** (`122_cases.sql` to
`128_case_takeover.sql`). One case per submission group: the bank, product
and amount of a submitted application, its stages, tasks, required
documents, internal notes, bank contact log and SLA timers. Coordinators
work them from the inbox at `/cases` and the case page; every read of a
case's conversation by a coordinator, team leader, admin or owner is
audited. `/banks` gives each bank an internal space: threads, pinned
information, action items and a dashboard. Owners and admins configure
banks, stage lists, task templates, required documents and SLA timers in
Settings -> Cases. See [docs/cases.md](docs/cases.md).

### CRM memory

**Migration required: 129** (`129_crm_memory.sql`). A Memory panel on the
customer page and the case page keeps short staff notes of what was
agreed. Sensitive numbers are redacted (or vaulted) before a note is
stored, notes expire after 24 months, and owners and admins can forget a
customer's or a case's notes. See
[docs/memory-and-vault.md](docs/memory-and-vault.md).

### Vault

**Migration required: 121** (`121_vault.sql`). Emirates ID, IBAN,
passport, phone and account numbers in memory notes are encrypted by the
app and replaced by a token; vault admins reveal or erase a value with a
reason, every attempt audited, in Settings -> Vault. New environment
variables `VAULT_KEYS`, `VAULT_CURRENT_KEY` and `VAULT_BLIND_KEY`; they
are optional: without them memory still redacts those numbers,
irreversibly. See [docs/memory-and-vault.md](docs/memory-and-vault.md).

### Assistant safety

**Migration required: 120** (`120_assistant_safety.sql`). The idle
foundation for a future AI assistant: tool risk levels, human
confirmation of risky actions (`POST /api/assist/pending/[id]`), rate
limits, a loop guard and an append-only audit. No assistant exists yet,
so nothing calls it. See [docs/assistant-safety.md](docs/assistant-safety.md).

### Assistant middleware and prompt caching (019e, 019f)

**Migration required: 132** (`132_assist_agent_run.sql`), as a superuser or
BYPASSRLS role. Still idle (no assistant exists): the agent loop with
ordered hooks (`src/lib/assist/middleware.ts`), the built-in redaction,
context-budget and per-run audit middleware, and the three-tier prompt
cache layout (`promptcache.ts`). 132 adds the audit kind `agent_run`
(counts only) to `assist_audit`; asserted by
`supabase/ci/verify-assistant-safety.sql`. See
[docs/assistant-safety.md](docs/assistant-safety.md).

### Public API: submission groups carry their case

`POST /api/v1/submission-groups` takes optional `bank`, `product` and
`amount` and opens the group's case; `POST` and `PATCH` answers carry it as
`case`. A final status (`APPROVED`, `DECLINED`, `WITHDRAWN`, `CLOSED`)
moves a case not yet at a final stage. See
[docs/public-api.md](docs/public-api.md).

### Phone system: a simpler call report

`/calls/report` now opens on your own external calls today: one big
talk-time figure (with its change against yesterday or the previous
period), four small tiles (calls, answered, missed, average talk) and
today's call list. The charts, the remaining figures and, for everyone,
the by-person table sit behind "More details", which remembers being
left open. Periods are Today, Yesterday, This week, This month and
Custom (old links to last week or last month still open). Team leaders
and admins switch between Me, Everyone (`?user=all`) and one person; a
single "Export (CSV)" writes the figures and the call list together.

### Phone system: call report figures

**Migration required: 119** (`119_pbx_call_stats.sql`). It adds
`pbx_call_stats`, which returns everything the Call report page shows
for a period in one call: the headline figures and the previous
period's, calls per day and per weekday and hour in the workspace's time
zone, talk-length buckets, outcomes, a row per person, the most called
numbers and the longest calls. Owners and admins see the whole
workspace, team leaders their teams and themselves, everyone else their
own calls. `supabase/ci/verify-pbx-call-stats.sql` asserts it. The previous period
is like with like (the same length, and the page says which days it
covers), the answer rate's change reads in percentage points, and the
call list under the figures is exactly the calls they count: external
calls (inbound and outbound) by the person, the team's people or the
whole workspace, rather than every call the viewer can see.

### Calendar: a click on an event is no longer undone by a scroll

No migration. On the day and week grids, the event popover could open
and then vanish: the grid jumped back to an hour before now whenever the
page re-rendered or the workspace time zone arrived, carrying the
clicked event away. The grid now scrolls to now only when it first
shows a set of dates (opening, changing week or view), never in between.

### Submission groups: the 1:1 invite link is recorded

**Migration required: 118** (`118_submission_group_invite.sql`, apply as
a superuser or BYPASSRLS role, as 115). It adds
`submission_groups.invite_sent_at` and `invite_send_error` and the
service-role function `sg_note_invite`.

When WhatsApp refuses to add the customer and the invite link is sent to
them 1:1, the outcome is now kept on the group. The group page's header
shows "Invite link sent to the customer · <time>" or "Invite link could
not be sent", and the public API's group carries
`whatsapp.invite_sent_at`. The invite's text is still not stored.

### Submission groups: a sent message is recorded from Whapi's echo

When WhatsApp accepted a staff message but the CRM could not record it
(the sender saw "sent, but not recorded"), the stored copy stayed pending
and the cron marked it failed after 10 minutes although the customer had
it. Whapi's echo of the send now settles that copy as sent, matched on
its exact text within 15 minutes; a sender whose own record lost the race
to the echo is no longer told it was not recorded. No migration.

### Meetings: a removed person leaves the call at once

**Migration required: 116** (`116_meeting_removal_realtime.sql`, apply
as a superuser, as 106). It adds `meeting_removed_users` to the
realtime publication.

When the host removes someone, that person's room now switches to the
"removed" screen within about a second. Since 112 a removed person can
no longer see their own seat, so the room only found out at its next
heartbeat, up to 20 seconds later, and stayed in the call until then.
The room now listens for its own removal directly; the heartbeat check
remains as a fallback.

### Deletes that cascade no longer depend on trigger order

**Migration required: 117** (`117_deferred_cascade_fks.sql`). It
changes no data and no `ON DELETE` behaviour, and only rewrites catalog
rows of two meeting tables (each locked for a moment; it gives up after
5 s if a long transaction holds one — just run it again).

Deleting a meeting host's login reaches a removal or seat row by two
paths at once — a cascade through the meeting and a `SET NULL` on
`removed_by`. On a database restored from `pg_dump` the foreign-key
triggers fire in a different order than on one built from the
migrations, and a delete in the same transaction that created the row
then failed with `23503` (seen as `verify-calendar.sql` failing on a
restored copy; deletes in a later transaction were never affected). 117
makes `meeting_participants_meeting_fkey` and
`meeting_removed_users_meeting_fkey` `DEFERRABLE INITIALLY DEFERRED`, so
they are checked at commit, after the cascade.

### Submission groups (module 018a)

**Migration required: 115** (`115_submission_groups.sql`, apply as a
superuser or BYPASSRLS role, as 114). It adds the tables behind
submission groups: the groups, their access list, their own message log
and an append-only audit of archive views. Removing a Whapi number or
deleting a contact detaches its groups instead of blocking the delete.

The submission application opens one WhatsApp group per submitted case on
a Whapi number through the public API (`POST`/`GET`/`PATCH
/api/v1/submission-groups`, scopes `submission_groups:read` and
`submission_groups:write`). Staff are named by login email and work the
group from the CRM, every message prefixed `Name (Label): text`. A final
status ends the group; an ended group is read only through an audited
archive view (admins, and coordinators and team leads for 60 days). The
automations cron finishes pending creates, fails stale sends and retries
closes. See `docs/submission-groups.md`.

### WhatsApp groups on a Whapi number

**Migration required: 114** (`114_whatsapp_groups.sql`, apply as a
superuser or BYPASSRLS role). It adds the tables behind WhatsApp groups
on a Whapi number: the groups, their participants, the staff who
manage each one, the invite link (readable only by those managers) and
the group's own message log, which stays out of the inbox, flows,
automations and the AI. Owners and admins see every group; others see
the groups they created or manage, and team leaders their team's.

The Groups screen (`/groups`) creates a group from a Whapi number and
runs it: chat, members (adds paced at 5 per call, 3 s apart, 50 per
operation, with the invite link as the fallback; opted-out contacts are
skipped), settings and picture (JPEG/PNG up to 2 MB), the invite link,
join requests with a bell for managers, and a Managers tab. See
`docs/whatsapp-groups.md`.

Routes for a group's managers (`GET`/`PUT .../managers`), its picture
(`GET`/`PUT`/`DELETE .../icon`) and its own chat (`GET`/`POST
.../messages`, at most 20 sends a minute per group).

### Each person sees their own calls

A team leader no longer sees every call and incoming-call card of the
workspace: only their own, the people of the teams they lead, and the
customers they can see. Agents and viewers now also see a missed call
that rang their phone. Owners and admins still see every call.

A missed call's _Call back_ task and bell now go to a person the call
rang (the chat's agent or the contact's owner first, when they were
rung), else the chat's assigned agent, else nobody: the task waits
unassigned for an admin. It no longer goes to whoever created or
imported the contact, which had sent one owner every missed call. A
caller who rings again while their task is still open adds to that
task ("3 missed calls…") instead of opening another task and bell.

The Calls screen now opens on **My calls**: the calls you placed, took
or were the other party to, and the ones that rang your phone.
**Missed calls** shows your own missed calls and the missed-call tasks
assigned to you; team leaders can switch it to _Team_ and owners and
admins to _All_. The old Call log is now **Team calls** for team
leaders and **All calls** for owners and admins, and agents and viewers
no longer see it. The chat sidebar's call count is your own calls today.
`GET /api/pbx/calls` defaults to `scope=mine`, which now includes calls
that rang you, and takes `scope=my_missed`.

**Migration required:** `supabase/migrations/113_call_visibility.sql`.

### One customer page replaces the contact side sheet

Clicking a contact in Contacts or Team contacts (and "view contact" on a
saved contact card in the inbox) now opens the customer page at
`/contacts/<id>`; the side sheet is gone. The page carries the header
actions (send message, send template, edit), notes, details and custom
fields, deals and consent. Actions follow the role: delete is
admin-only. The full phone number is shown, a contact that does not
exist or that you cannot see answers "not found or no access", and the
top bar shows the right title on the page. Old `/contacts?c=<id>` links
redirect to the page.

### Only team leaders and admins create video meetings

Agents and viewers can no longer schedule or start a video meeting; they
join the meetings they are invited to and the ones open to the whole
workspace. The *New meeting* buttons (Meetings page, the calendar's
Create menu and "Video meeting instead" in the event dialog) are hidden
for them, and the API answers 403. Existing meetings keep their host.

**Migration required:** `supabase/migrations/111_meeting_creators.sql`.

### Meeting and push access fixes

- Someone removed from a video meeting no longer sees it at all until
  they are let back in: not the meeting, its people, its chat, its
  calendar entry or its reminders. Before, only rejoining and posting
  were blocked.
- Removing an admin from a meeting, and keeping admins in a meeting when
  invitees change, now go by the person's real workspace role. Before,
  the check read an old profile field that any user could set on
  themselves.
- A team-chat message that is deleted or edited before its push
  notification goes out is no longer pushed with its old text.

**Migration required:** `supabase/migrations/112_meeting_push_access.sql`.

### Calendar look

The day and week views show their hour labels again (an overlay had
been painting over them) and open an hour before the current time, with
a red marker showing the time now. Event chips show the title, the time
range, the location and the number of invitees; meetings and tasks carry
an icon. Month cells show each item's start time before its title, day
and week headers show the weekday above a large date, and the toolbar
shows the current time and the calendar's time-zone offset.

### Push notifications (database side)

The database now queues web push notifications: for every bell
notification (except the team-chat ones), for every team-chat message
in a channel you belong to (not your own; a muted channel only when you
are @mentioned), and for each inbound WhatsApp message (to the
assignee, else the people on that number, else owners and admins).
Each person's devices and preferences (on/off, per kind, quiet hours)
are stored per login, across workspaces.

**Migration required:** apply `supabase/migrations/109_push.sql` (as a
superuser or BYPASSRLS role: its triggers read the RLS-forced team-chat
tables). It adds `push_subscriptions`, `push_preferences` and
`push_outbox`, triggers on `notifications` and `internal_messages`, and
the service-role functions `push_enqueue`, `push_whatsapp_inbound`,
`push_claim`, `push_settle` and `push_purge`.

### Push notifications are delivered

The server now sends those queued pushes: a loop in each production
server process (every 3–10 s) plus a once-a-minute pass on the
automations cron, which also purges old outbox rows. Inbound WhatsApp
messages are queued as they arrive, rate-limited senders included. Set
`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` (server only) and
`VAPID_SUBJECT` to switch it on; see `docs/push.md`.

### Calendar (API and reminders)

Events can be read, changed and deleted by their organiser through
`/api/calendar/events/[id]`, either one occurrence of a repeating event
("this event") or the whole series ("all events"); a change that
collides with someone else's is refused rather than overwriting it. The
automations cron now rings calendar reminders once a minute (events,
meetings 10 minutes before and at the start, tasks 15 minutes before
due). See `docs/calendar.md`. Requires migration 108 (below).

### Calendar (database)

The database side of the staff calendar: events with attendees,
recurrence (an RRULE expanded in the app), per-person reminders, and
bell notifications for invitations, changes, cancellations and
responses, plus reminders for events, scheduled meetings and tasks due
in 15 minutes (`task_due`, reserved since 085, is now sent). Only an
event's creator may edit or delete it, admins included. Bank guests
never see the calendar.

**Migration required:** apply `108_calendar.sql` (as a superuser or
BYPASSRLS role). Reminders are rung by `calendar_reminder_sweep()` on
the service role; nothing calls it until the app's cron does.

### Video meetings

Staff can hold video meetings in the CRM at `/meetings`: schedule one
with invitees (each gets a bell notification) or press **Start now**,
then talk in an in-call grid with microphone, camera and screen share.
The host or an admin can end a meeting for everyone. Bank guests never
see meetings. Media runs through Cloudflare Realtime SFU; a 6-person
video meeting is roughly 15-20 GB of Cloudflare egress per hour (an
estimate), and the first 1,000 GB a month are free.

**Migration required:** apply `106_meetings.sql` (as a superuser or
BYPASSRLS role). Set `CLOUDFLARE_CALLS_APP_ID` and
`CLOUDFLARE_CALLS_APP_SECRET` (Cloudflare dashboard, Realtime, SFU)
in the server environment, never `NEXT_PUBLIC_*`, and restart. Without
them meetings can be scheduled but joining answers 503
`meetings_not_configured`. See docs/meetings.md.

### Video meetings: a removal sticks

Someone the host (or an owner or admin) removes from a meeting now stays
out for the rest of it: rejoining and the room's chat are refused until
the host lets them back in from **People → Removed → Let back in**.

**Migration required:** apply `110_meeting_removal.sql` (as a superuser
or BYPASSRLS role). See docs/meetings.md.

### Calling from the CRM is switched off by default

The CRM no longer places calls unless it is built with
`NEXT_PUBLIC_PBX_OUTBOUND_CALLS=on`. While off, every Call / Call back
button and the Calls screen's Keypad are hidden, `POST
/api/pbx/calls/dial` answers 403 `outbound_calls_off`, and the call-back
dialler marks due requests `skipped`, leaving their CALLBACK tasks to a
person. Incoming calls, call logs, recordings, voicemail and in-call
controls are unchanged. Set the variable and rebuild to turn calling
back on (docs/yeastar.md §11).

### Phone: Linkus features in the CRM

Agents can do from the Calls screen what they did in Yeastar's Linkus
app. No migration.

- **Dialling.** Every agent and above may dial any extension or outside
  number. Before, a typed number needed a team leader. Do-not-contact
  customers stay blocked; viewers and bank guests cannot dial. A blind
  transfer is unchanged: any extension, but an outside number below team
  leader only if it belongs to a customer you can see.
- **Keypad.** A dial pad on the Calls screen, with your recent numbers
  kept in your own browser.
- **Colleagues.** A directory of the phone system's extensions with each
  phone's state and a Call button.
- **Call from team chat.** A 1:1 direct message with someone who has an
  extension has a Call button.
- **My status.** A selector in the Calls header sets your extension's
  status on the PBX: available, away, business trip, do not disturb,
  lunch or off work.
- **Voicemail.** Your own extension's box: the first 100 messages, play,
  mark read, delete. Audio is streamed through the CRM, so the PBX's
  link and token never reach the browser.
- **Groups & queues.** Ring groups and queues with live agent state.
  Agents log in, log out and pause themselves; team leaders and above
  can do it for people in their workspace. Only groups with someone from
  this workspace are shown, and static agents cannot be logged in or
  out.
- **PBX setup.** The API application needs the extension update,
  voicemail, ring group, queue and agent permissions for these to work.
  See `docs/yeastar.md` sections 1 and 11 to 14.

### Calls: share a call into team chat

**Share to chat** posts a call card from three places: the Calls
screen, the customer page and the call wrap-up. It can go to a team or
private channel, or to a deal room's Team notes. It never goes to
WhatsApp.

- **What the card shows:** direction, who took the call, when, how
  long, the outcome, a short excerpt of the notes, and the customer with
  a link to their page.
- **Who sees it:**
  - Only colleagues who can see the call get the call's details.
  - The customer's name and link appear only to colleagues who can also
    see that customer; anyone else sees a masked number.
  - Everyone else sees only that a call was shared.
  - An erased call shows nothing.
- **Where it can't go:** a channel with a bank guest in it is never
  offered. A deal room's Team notes are offered, because guests never
  read them.
- **Wrap-up posts:** the wrap-up's "share call" used to post the
  customer's name and notes as plain text for every reader. It now posts
  the same card.

> **Migration required:** apply
> `supabase/migrations/103_chat_call_cards.sql` (re-runnable) as a
> superuser or BYPASSRLS role.

### Calls: unrouted calls for admins

A new **Calls → Unrouted** tab, for owners and admins, lists inbound
calls to a phone number that has no phone-system route. Until now, no
screen showed these calls.

- Calls are listed newest first, with the number that was dialled.
- Each number shows how many calls it received in the last 30 days and
  when the latest one came in, most recent first.
- A link opens Settings → Phone system → Routes, where a route can be
  added for the number.
- `GET /api/pbx/calls` takes `scope=unrouted` (refused below admin) and
  returns `didNumber` on every call.

### Phone system (Yeastar): event link health and a silence alert

- **Events card.** Settings → Phone system → **Events** now shows:
  - whether phone events are arriving: live, quiet for N minutes, or
    none yet;
  - whether they come by webhook or through the gateway;
  - how many of the PBX's 8 API sessions the CRM holds (at most one per
    credential);
  - the last time missing calls were filled in from the PBX's call
    records, how many were added, and how many could not be.

  An open page re-reads this about once a minute, so it doesn't go
  stale.
- **Silence alert.** If phone events stop for 15 minutes during working
  hours (09:00–20:00 Dubai), owners and admins get one bell. They get
  another when events resume. It only rings when events had already
  arrived earlier that working day. Webhooks have no heartbeat, so before
  the day's first event a quiet link can't be told apart from a call
  centre that opens late or is closed.
- **Event clock.** The "last event" time only moves forward, and a
  timestamp in the future is capped. A retried old event, or a wrong
  clock, can't make the link look live or silent when it isn't.

> **Migration required:** apply `supabase/migrations/104_pbx_health.sql`
> (re-runnable).

### Workspaces: archive and restore

An owner can archive a workspace from Settings → Workspace, and restore
it later from the **Archived workspaces** list on the same screen.

**What archiving does**
- Moves everyone working in the workspace to another of their
  workspaces.
- Revokes its invitation links.
- Stops its API keys. They work again after a restore.
- Closes its team chat, and its notifications leave everyone's bell.
- Nobody can open the workspace until an owner restores it. In the
  workspace rail its tile is dimmed for owners and hidden from everyone
  else.

**When archiving is refused** (the reason is shown):
- a WhatsApp number or the phone system is still connected;
- another workspace's phone routes or extensions point at it;
- someone works only in this workspace;
- the owner has no other workspace to move to.

`POST /api/workspaces/archive` does the same thing for scripts.

> **Migration required:** apply
> `supabase/migrations/105_workspace_archive.sql` (re-runnable) as a
> superuser or BYPASSRLS role.

### Automations: post to team chat

A new automation step, **Post to team chat**, posts a message into a
team or private channel as "automation", with the same `{{ … }}`
placeholders as Send message. It never posts into a DM, a deal room, an
archived channel, or a channel with a bank guest in it. The builder
leaves those channels out of its picker, and every run checks again.
Customer text copied into a post cannot add bold text or @mentions.
Each post records which conversation and contact it came from. If team
chat is off, the channel was archived or it no longer exists, the step
fails and the run log says why.

> **Migration required:** apply
> `supabase/migrations/102_automation_chat_post.sql` (re-runnable).

### Deal rooms: send files and call a participant

The deal-room composer now sends an image (JPEG or PNG, up to 5 MB) or
a document (up to 9 MB) to the group while its 24-hour window is open.
The file is kept in the deal file. The server checks that the file's
name and its first bytes match its type, which allows for
password-protected Office files, Unicode text and the types Windows
gives `.csv` and `.rtf`. Staff from agent up can call a participant
from the Members panel. The call rings their own desk phone, and the
customer's number is never sent to the browser. Do-not-contact
customers cannot be called. A bank officer can be called only while
that bank's guests are allowed, and the call is never recorded. The
call is refused while the workspace records calls with bank numbers,
unless that bank allows recording.

### Deal rooms: group costs, settings from WhatsApp, Team notes

- **Group costs per member.** Meta bills a group message once for each
  member it reaches, at that member's rate. The message cost tracker
  now records a group message per delivered member. The room's
  transcript shows the message's category and how many deliveries were
  billed, including receipts that arrived before the message was
  recorded. A repeated receipt counts once.
- **Group settings from WhatsApp.** A subject, description or
  join-approval change made in WhatsApp is copied onto the room, and its
  Team notes channel is renamed to match.
- **Team notes.** The room's Team notes get a short note when someone
  joins or leaves, a join request is waiting, the room is suspended or
  cleared, or the room is closed.
- **STOP in a group.** A member who writes STOP gets one Team note. It
  says whether their contact was marked opted out, could not be marked,
  or was not found. The contact is found however its number was saved,
  including local forms such as `050…`. If removing the member from the
  group fails, the transcript says so.

> **Migration required:** apply
> `supabase/migrations/100_deal_room_costs.sql` (re-runnable) as a
> superuser or BYPASSRLS role.
>
> `051_whatsapp_message_costs.sql` changed too, so that a fresh replay
> of every migration still works. Do **not** re-run it on a database
> that already has it. If you ever do re-run 051, re-apply 100
> afterwards.

### Phone system (Yeastar): missed calls on the customer page

- **Who was rung.** A missed call on the customer page names everyone
  the call rang, not just one person. The missed-call task's fallback
  owner comes from the same list.
- **Missed-call draft.** The "Draft WhatsApp" offer on a missed call now
  follows the Settings → Phone system switch, which was saved before but
  never used. The offer is off unless switched on, and it is never shown
  for a do-not-contact or opted-out customer.
  - The draft greets the customer by name and opens in that chat's
    composer for a person to send. It is never sent automatically.
  - When the draft is sent, the server checks consent again and refuses
    it if the customer has since been marked do-not-contact or opted
    out.
  - Ordinary typed replies are unchanged.
- **Downloading recordings.** Team leaders and above can download a
  recording from the customer page. Agents can still play recordings.

### Phone presence on every person's dot

Team chat (DMs and member lists), the inbox assign picker and the
customer page now show each person's phone status live: red while on a
call, grey with a line on Do not disturb, away on away / lunch /
business trip, grey when off work; otherwise the app's own presence. A
status chosen on the phone no longer fades after ten minutes, a long
call stays red (the phone-system cron keeps it fresh), and remapping an
extension or switching its presence monitoring off moves or clears the
status at once. The customer page no longer shows people without a desk
phone as offline. Workspaces without a phone system are unchanged.

> **Migration required:** apply
> `supabase/migrations/101_pbx_presence_mapping.sql` (re-runnable).

### Team leaders invite agents and viewers

Team leaders can invite agents and viewers to their workspace by link
(Settings → Members) and see and revoke the links they made; adding
someone with a password, changing roles, deactivating and removing
people stay with owners and admins. An invitation link now stops
working once its creator can no longer grant that role (removed,
deactivated or demoted). The create-workspace dialog lists Admin and
Supervisor (team leader) separately.

> **Migration required:** apply
> `supabase/migrations/099_leader_invites.sql` (re-runnable).

### Phone system (Yeastar) — call wrap-up and mandatory outcomes

After a call ends, the call panel counts down two minutes to add the
outcome (Interested, Docs requested, Call back, Not eligible, Wrong
number) and a note, then closes by itself; it comes back after a
reload. A live call always takes the panel, and unfinished wrap-ups
queue behind it; the ringing card always stays on top. Team leaders
and up can make outcomes mandatory (Settings → Phone system): the
wrap-up then can't be closed without an outcome, and anyone who leaves
one out gets one bell reminder linking to the customer. Only calls that
end after the switch is turned on are owed.

> **Migration required:** apply `supabase/migrations/097_pbx_wrapup.sql`
> (re-runnable).

### Deal rooms — add people, cancel a stuck room, alerts

Managers of a room can add team members from the members panel (team
leaders and up can also add a bank officer login, for a bank whose
officers may join customer groups and that has an approved officer in
the room). A room stuck in *creating* can be cancelled; if WhatsApp
creates its group later, that group is deleted (never another room's).
Owners and admins are alerted when a room can't be created (including
when WhatsApp refuses the request) or its group is suspended or
reinstated. **Fixed:** adding a bank officer login now requires
managing the room.

> **Migration required:** apply
> `supabase/migrations/096_deal_room_people.sql` as a superuser or
> BYPASSRLS role (re-runnable).

### Phone system (Yeastar) — recording retention, legal hold, call report

- **Recording retention is enforced.** Recordings older than the
  workspace's retention period (Settings → Phone system → Recording
  rules) are deleted by the phone-system cron, on every run (usually
  each minute); the call, its notes and its outcome stay. Age is counted
  from the later of the PBX's start time and when the CRM recorded the
  call, so a wrong PBX clock can't make a fresh call look old. A period
  only deletes once an admin has **confirmed** it: saving a first or
  shorter period shows how many recordings it would delete now and asks
  first, and the server refuses an unconfirmed shortening (so a stale
  tab can't shorten it unasked). A period saved before this release is
  *not* enforced until an admin saves it again.
- **Legal hold.** Owners and admins can place or lift a legal hold on a
  call's recording from the customer page, with a reason of at least
  five characters; every change is audited. Held recordings are skipped
  by retention and by the owner's erasure. Lifting a hold on a recording
  already past the period warns that it will be deleted.
- **Calls → By person** (team leaders and up): a per-person call report
  for today, this week, this month or up to 92 custom days — answered,
  outbound, missed, talk and ring time, outcomes — and a workspace
  total. Team leaders see their teams and themselves.

> **Migration required:** apply
> `supabase/migrations/093_pbx_recording_retention.sql` and
> `supabase/migrations/098_pbx_call_report.sql` (both re-runnable).

### Phone system (Yeastar) — incoming-call card and the Calls screen

- **The incoming-call card no longer shows the wrong customer's facts.**
  The next caller's card used to show the previous caller's owner, deal,
  last message and consent until its own load landed, and a customer the
  ringing agent may not see showed as "No owner · Calls OK" even when on
  do-not-contact. Facts now belong to their customer and call; for a
  hidden customer the card shows only the name, the owner and the
  consent ("Do not contact" / "Opted out"), and never "Calls OK" for
  them. The last WhatsApp time carries its date when it isn't today, and
  the card says "Owned by …" when the customer belongs to someone else
  ("Transfer to owner" appears only when that owner has an extension and
  isn't you).
- **Create contact for a new caller** opens the contact form with the
  caller's number filled in, beside the ringing card (Answer and Decline
  stay usable, and an Escape elsewhere doesn't close it), and links the
  new contact to the call even if the call ended meanwhile.
- **The ring timer** counts from when the call (last) started ringing,
  on the database clock, so it survives a reload, a transfer and a
  skewed browser clock.
- **Calls** is in the sidebar for staff once the phone system has an
  extension, with a badge for open missed-call tasks; bank guests are
  turned away from /calls on the server. Call back (on a missed call and
  on the customer page's task strip) is disabled for a do-not-contact
  customer and shows the reason; owners and admins can still call with a
  logged reason. Missed calls from numbers with no contact can be called
  back by team leaders and up.

> **Migration required:** apply
> `supabase/migrations/094_pbx_call_live_rang_at.sql` (re-runnable).

### Deal rooms from the customer, the deal and the inbox

Deal rooms can now be opened from the customer page, a deal's sheet in
Pipelines and the inbox contact panel. Each lists that customer's (or
deal's) rooms and offers **New deal room** with the customer (and deal)
filled in. Shown only while the workspace has a Meta number, never to
bank guests.

### Fixed

- **Team chat:** Saved items and Settings → Team chat's list of private
  channels to read never loaded (an ambiguous database query: PostgREST
  refused it).
- Settings → Phone system → Bank numbers: saving the list deletes only
  the numbers the admin removed. Before, saving could delete numbers
  that were added after the screen was loaded.
- A broadcast's page now shows "Broadcast not found" for a deleted,
  hidden or mistyped broadcast, instead of a raw database error.

### Team chat: channel settings, mute and edit history

Channel admins, and workspace owners and admins (in a private channel
only as members), can now rename a channel, change or clear its topic,
archive and unarchive it from the gear menu in the channel header, and
remove members from the members panel; every change is audited.
Archived channels sit in a collapsed **Archived** group in the channel
list and open read-only. Anyone can mute a channel or DM from the same
menu: a muted chat rings the bell only for a direct @mention, is dimmed
in the list, and its plain unread no longer counts in the Team chat or
workspace badges. Owners and admins can view an edited message's
earlier versions. A viewer is told that agents and above open deal
rooms (it used to say "coming soon"), shared conversation cards open a
team leader's team inbox, and the audit log shows a channel edit's old
and new name and topic. See `docs/internal-chat.md`.

> **Migration required:** apply
> `supabase/migrations/091_chat_channel_admin.sql` as a superuser or
> BYPASSRLS role (re-runnable). It changes `chat_unread_counts`'s return
> type, so re-running 087 after it fails: re-run 091 afterwards.

### Workspaces: rename, and an audit log of membership changes

**Settings → Workspace** lets admins rename the workspace and change the
short name on its rail tile; the rail and headers update without a
reload (`PATCH /api/account` now accepts `short_name`). **Settings →
Audit log** gains a *Workspace* source: members added, removed,
re-roled, deactivated or reactivated, a bank guest's bank changing,
renames, ownership transfers, and team chat switched on or off. Only the
workspace's owners and admins can read it; it is append-only. See
`docs/workspaces.md`.

**Fixed:** Settings → Team chat's on/off switch failed with "permission
denied" for everyone (migration 057's column grants on `accounts`
predate the column).

> **Migration required:** apply
> `supabase/migrations/092_workspace_audit.sql` as a superuser or
> BYPASSRLS role (re-runnable).

### Notifications

The notifications page now lists every workspace's notifications, as
the sidebar badge counts them; a row from another workspace shows that
workspace's name, and opening it switches there and opens its screen.
Clicking a notification opens its screen for every kind: missed calls
and tasks the customer page, deal-room events the room, channel alerts
the WhatsApp settings (admins), team-activity alerts Team activity (team
leaders too). Each kind has its own icon. "Mark all read" covers what
the page lists.

### Fixed

- **Deal rooms:** a team leader can approve or reject a bank officer
  only in a room they manage (any team leader could, by id); a create
  that WhatsApp refused closes the form instead of inviting a second,
  duplicate room; join requests show in the open room as they arrive.
  > **Migration required:** apply
  > `supabase/migrations/095_deal_room_approve_scope.sql` (re-runnable).
- **Background jobs:** a once-a-minute job on the automations cron
  (journey tick, phone system) skipped a minute whenever the pinger's
  request landed a few milliseconds early, so it ran about every two
  minutes.
- **Error pages:** a crashed screen keeps the sidebar and offers *Try
  again*; an unknown address shows a 404 page with a link home (it used
  to be Next's bare default page).
- **Bank guests** no longer get a 403 from `/api/pbx/me` on every page.
- The invitation page's sign-in buttons are valid links (a button was
  nested in a link).

### Phone system (Yeastar) — pause storing recordings

Admins can pause the CRM's copies of call recordings, for a server
with little disk: **Store call recordings on this server**, the first
switch under **Recording rules** in the phone-system settings. While it
is off the CRM stops downloading recordings; nothing on the PBX
changes, and Yeastar keeps recording calls as before. Calls that end
meanwhile are not downloaded later, and the customer page shows
"Recording not stored in the CRM. It is still on the PBX." Recordings
already stored stay. See `docs/yeastar.md`, section 8.

> **Migration required:** apply
> `supabase/migrations/090_pbx_recording_storage.sql` (re-runnable)
> **before** deploying the app.

### Phone system (Yeastar) — browser softphone

Agents whose softphone is switched on can answer, decline and control
calls in the CRM tab through the Yeastar Linkus SDK for Web, which the
operator hosts (`NEXT_PUBLIC_LINKUS_SDK_URL`; the PBX's address goes in
`NEXT_PUBLIC_PBX_ORIGIN`, both build-time). Without it, calls keep
ringing the desk phone. The Content-Security-Policy now also allows a
self-hosted Supabase origin for media, so recordings keep playing once
the policy is enforced. See `docs/yeastar.md`, section 12.

### Phone system (Yeastar) — database

The database for the Yeastar P-Series phone system. Calls land on the
customer's timeline next to their WhatsApp chat (direction, number,
extension, ring and talk time, outcome and notes); an agent sees the
calls they were on and those of customers they can see, team leaders
and up every call of the workspace, bank guests none. Recordings are
kept in a private storage bucket no browser can read: every play is
logged, and playback is held until the English/Arabic recording notice
is confirmed played (a workspace can switch that requirement off). It
also holds PBX connections (credentials encrypted, service role only),
number routing, extension mapping, the live screen pop and presence.
The owner can erase a customer's call records on request, unless a
recording is under legal hold. Missed-call tasks come with the event
processor.

> **Migration required:** apply `supabase/migrations/089_pbx.sql`
> (re-runnable) **before** deploying the app.

### Deal rooms

A deal room is a real WhatsApp group on the workspace's verified Meta
number, made from the chat screen for one customer and, optionally,
one deal. The customer's consent is recorded before any group exists,
and a group holds at most 8 members including the business number.
People who opted out or are marked do-not-contact are refused.

- **Invites.** Each person gets the group's invite link in their own
  1:1 chat, as the group-invite template an admin picks in Settings →
  Deal rooms. A join request from an expected number is approved
  automatically; any other waits for the relationship manager.
- **Messaging.** Free text goes out inside the group's 24-hour reply
  window (any member's message opens it for everyone) and approved
  templates outside it. Files members send are saved to the deal file
  automatically.
- **Close room.** Saves a transcript to the deal file, removes everyone
  and deletes the group. A room stuck in "creating" is finished or
  failed by a background job (`/api/deal-rooms/cron`, also run every 2
  minutes by the automation cron).
- **Bank officers** can join only for a bank whose DSA terms an admin
  has checked, and an agent's bank officer waits for a team leader's
  approval. Members never see each other's phone numbers in the CRM,
  and a bank guest sees only the names, roles and messages of their own
  rooms. Each room also has a staff-only Team notes tab that never
  reaches the group.

Subscribe the Meta app to the four `group_*` webhook fields and use a
Meta number that is an Official Business Account; setup is in
`docs/meta-cloud-api.md` (Deal rooms).

> **Migration required:** apply `supabase/migrations/088_deal_rooms.sql`
> (re-runnable; re-apply if you applied an earlier copy — it gained the
> `deal_room_settings` table) **before** deploying the app.

Admin routes for the phone system: extension sync and mapping, number
routing to workspaces, recording settings and bank numbers
(`/api/pbx/*`, no new migration); operator notes in `docs/yeastar.md`.

Phone-system event processor and the signed webhook
(`POST /api/pbx/yeastar/events/{token}`): calls, the screen pop,
presence, recordings to fetch, and a task plus bell for each missed
call. `089_pbx.sql` gains `calls.recording_file` and `calls.meta`
(re-runnable; re-apply it if you applied an earlier copy).

### Phone system (Yeastar) — recordings, call-backs, cron

`GET /api/pbx/cron` (also run by the automations cron, once a minute)
copies pending recordings into private storage, dials due call-backs
between 09:00 and 20:00 Dubai time from the owner's free extension,
retries failed events (three times), and purges old rows. A call-back
left _dialing_ for 30 minutes with no result (a restart mid-dial, or a
lost call-end event) is released on the next run, at any hour: settled
from the call's record if it ended, left alone while the call is still
on, otherwise counted as one unanswered attempt. See
`docs/yeastar.md` (sections 7–10).

> **Migration required:** `089_pbx.sql` gained
> `pbx_events_raw.attempts` and `callback_requests.pbx_call_id`, and
> `pbx_purge()` now drops events that failed all retries after 30 days.
> Re-apply the file (it is re-runnable).

Calling from the CRM: call lists, this month's totals, team presence,
recording playback (5-minute links, downloads for team leaders and up,
every access logged, held until the notice is confirmed) and attaching
a recording to a deal as a reference; no new migration. See
`docs/yeastar.md` section 11.

### Internal team chat

Slack-style chat for the team, inside each workspace: open team
channels, private channels, direct messages and group DMs (up to 8
people), one-level threads, @mentions (including @channel and @here),
reactions, pins, saved messages, unread counts and search that works for
Arabic and English. A customer's WhatsApp conversation can be shared
into a channel as a read-only card; the card shows its live status only
to people who can open that chat in the inbox. Mentions and direct
messages ring the notifications bell. Nothing typed in a channel can
reach WhatsApp. Owners and admins can read a private channel they are
not in only through an audited action that records the reason, and an
owner can erase one person's messages on a lawful request. Internal
chat can be switched off per workspace.

> **Migration required:** apply
> `supabase/migrations/087_internal_chat.sql` (re-runnable)
> **before** deploying the app.

### Edge security for the WhatsApp webhooks

Both WhatsApp webhooks (Whapi and Meta) now screen every authenticated
delivery against Postgres stores that every app instance shares, so
limits and clocks agree across instances: replay keys per number (a
redelivery within 24 hours is skipped), 4 messages per second per sender
(a message over the limit is kept in the inbox but not auto-answered)
and an IP sanity limit. The webhooks never answer 429; a delivery whose
event another delivery is still processing is answered 503, so the
provider redelivers it. Behind a proxy, set `EDGE_CLIENT_IP_HEADER`
(`cf-connecting-ip` behind a Cloudflare tunnel) and, for
`x-forwarded-for`, `EDGE_TRUSTED_PROXY_HOPS`; see _Edge security_ in
`docs/whapi.md` and `docs/meta-cloud-api.md`. The automations cron
purges expired rows at most every 15 minutes (or schedule
`SELECT public.edge_purge()` with pg_cron); correctness does not depend
on it.

Sign-in now goes through `POST /api/auth/login`, which locks out 5
failures per email and IP, or 20 per IP, within 10 minutes for 15
minutes, before GoTrue sees the password; the login page shows "Try
again in N minutes". The public API locks out an IP that presents bad
keys the same way, answering `429 rate_limited`. See `docs/security.md`.

> **Migration required:** apply
> `supabase/migrations/084_edge_security.sql` (re-runnable)

### Journey bot: WhatsApp journeys from first message to closed deal

In the app: each customer's panel in the inbox shows their journey —
stage, reply window, next reminder and the advisor decisions that stage
accepts — next to their marketing consent and do-not-contact flag; a
**Journeys** page shows every journey by stage; and **Settings → Journey
bot** switches the bot on, checks which templates are still missing or
unapproved, and edits the bot's session messages and button titles.

The journey bot (module 016, "Welcome to Close") now answers on
WhatsApp for accounts whose admin switches it on (`enabled` in
`PUT /api/journeys/settings`):
it welcomes the customer, pitches a POS terminal, business account or
business loan, and walks them through quote or eligibility,
documents, the partner's decision and fulfilment, parking quiet
customers and re-engaging them once. Advisors record the steps only a
person can take — quote ready, fit, documents complete, partner
approved, close with a reason — through the new journey APIs
(`/api/journeys`, `/api/journeys/{id}/advisor`, `/api/journeys/start`
for a cold start, `/api/journeys/settings`). Marketing messages go
only to customers with a recorded opt-in, and STOP / UNSUBSCRIBE (and
the Arabic equivalents) opt out at any point. Contacts gain a consent
register beside the existing opt-out — a marketing opt-in, which
always names its source, and a do-not-contact flag — with an
append-only history. A STOP reaches the contact's opt-out at once,
even while the journey bot is off, and only an admin can change or
clear a do-not-contact. "Call me back" opens an advisor task and queues
a callback request for click-to-call. Timers and quiet-hours sends run
from `GET /api/journeys/cron`, which the automation cron also runs
every minute. The templates the bot needs, its timing and consent
rules are in `docs/journey-bot.md`.

> **Migration required:** (re-)apply
> `supabase/migrations/086_journeys.sql` — it is re-runnable and has
> gained columns since it was first published (journey copy, delivery
> claims).

### Workspaces: one login, several businesses

A workspace rail at the far left of the sidebar shows every workspace
you belong to (with unread chat badges); click one to switch, or use
**+** (owners and admins) to create a workspace and invite its first
people, choosing Admin, Team leader, Agent, Viewer or Bank guest.

A person can now belong to more than one workspace (account) — for
example Taamul Credit and TrafeeqPay — with a separate role in each,
and switch between them. Each workspace keeps its own contacts, chats,
numbers and settings apart: everything you see follows the workspace
you are working in. Teams and number allocations survive switching.
An existing login can be added by email only by an owner or admin of a
workspace that person is active in, and someone removed from their only
workspace leaves as a viewer (a bank guest as a guest) of an empty one,
never its owner.
An owner or admin can create a new workspace and add its first people
in one step, and adding a member by an email that already has a login
adds that person to your workspace, with no new password.

Someone in more than one workspace switches from the sidebar; the app
reloads in the chosen workspace, and other open tabs follow. See
`docs/workspaces.md`.

A new role, **Bank guest**, is for bank officers invited into deal
rooms and channels: a guest sees none of the inbox, contacts, deals or
settings.

> **Migration required:** apply
> `supabase/migrations/082_account_role_bank_guest.sql` and then
> `supabase/migrations/083_workspaces.sql` (both re-runnable, in that
> order, each in its own run — 082 adds an enum value that 083 uses)

### Tasks: call-backs and follow-ups on contacts

A shared task list for the follow-ups that used to live in someone's
head or a chat note: call a customer back, chase a document, follow
up on a deal. A task has a title, an optional note and due date, an
assignee, and can be linked to a contact, a chat and a deal. People
create tasks themselves; the phone system (a missed call) and the
journey bot (an advisor step) open them automatically, once per
event, so a redelivered webhook never opens a second task. Assigning
a task to someone else rings their bell; assigning it to yourself
does not. A task follows its customer the way chats do: you see the
tasks you hold or created and those on contacts you can see, a team
leader also their team's, admins every task. See `docs/tasks.md`.

> **Migration required:** apply
> `supabase/migrations/085_tasks.sql` (re-runnable)
> **before** deploying the app.

### AI agent: approved answers only, and a sensitive-data warning

A new answer mode for the auto-reply bot, **Approved answers only**:
the bot never writes text. It sends one answer an admin approved, word
for word, or hands the chat to a person. Answers are imported from the
review spreadsheet (sheet `Knowledge_Base`); only rows marked Approved
are ever sent, and an answer still saying `[TO CONFIRM …]` cannot be
approved. A file without a Status column that edits an approved answer
files it as To confirm until it is approved again. TypeSafe picks the answer from a shortlist; a pricing, legal
or angry message, a weak match (below the minimum score, 0.8 by
default), a missing Arabic answer, or TypeSafe being unavailable all
hand the chat to a person. Answers for internal staff never reach
customers. The mode needs `TYPESAFE_API_KEY` and the account in
`TS_ACCOUNT_IDS`. See `docs/ai-agent.md`.

In either mode, an optional **sensitive-data reply** is sent instead of
an answer when a customer shares an Emirates ID, a card number or an
IBAN. The default mode and settings are unchanged.

> **Migration required:** apply
> `supabase/migrations/081_approved_answers.sql` (re-runnable)
> **before** deploying the app.

### AI safety check: no Central Bank or bank/lender claims

The AI reply guardrail now holds, for a person to review, any draft
that describes the business as registered with, licensed or regulated
by the Central Bank of the UAE (CBUAE), or as a bank or a lender —
in English or Arabic, whatever the knowledge base says (reason
`CODE_REGULATOR_CLAIM`). The one rewrite is told to describe the
business as a Dubai-based financial broking firm and Direct Sales
Agent working with UAE partner banks. No migration.

### Tagged campaign chats move to the Inbox

A chat in **Broadcasts → Campaign inbox** now moves to the **Inbox**
as soon as it is given a chat tag, and stays there while it carries
one — tagging a chat is filing it for the team. This covers tags set
from the chat header and by automations and Flows; removing the tag
puts a chat the bot is still answering back in the Campaign inbox.
Chats that already carry a tag move on upgrade. No migration.

### Broadcast audiences from Excel files

The broadcast wizard's **Upload CSV or Excel** audience now takes an
Excel `.xlsx` file as it is (the first sheet), so an export no longer
has to be re-saved as CSV — which is where long numbers turned into
`9.71505E+11`. Headers such as **Phone Number**, **Customer Name** and
**Company Name** are recognised alongside `phone`, `name` and
`company` (also when importing contacts from CSV), and every column
can still be mapped to a template variable. Rows without a phone
number are skipped and counted. A new option, **Numbers without a
country code are UAE mobiles (add +971)**, off by default, accepts
locally written UAE mobiles (`050 123 4567`, `501234567`); without it
they are refused as before. Old `.xls` workbooks are refused with a
request to save as `.xlsx` or CSV. No migration.

### Pipelines for every member, and deals from chat tags

Pipelines is now in every member's sidebar. Each deal belongs to one
person: its assignee, else whoever created it. Admins and owners see
every deal and can narrow the board to one person with **Showing**; a
team leader sees their own deals and their teammates' (**My team**,
**My deals**, or one teammate); everyone else sees only their own. The
database enforces this (`can_view_deal`), so the contact panel and the
dashboard's pipeline figures follow the same rule. Agents create and
reassign deals for themselves only, leaders for their teammates too.
Creating pipelines and editing stages stays admin-only.

In **Manage pipeline** an admin can link a stage to a main chat tag
(**Auto-add chats tagged**). When a chat is given that tag, with or
without a sub-tag, a deal is created in that stage for the chat's agent
(the person it is assigned to or who started it, else whoever tagged
it). The deal is never moved by later tagging, and no second deal is
made while the contact has an open one in that pipeline. Tags set by
automations and flows count too.

> **Migration required:** apply
> `supabase/migrations/080_pipeline_ownership_and_tag_deals.sql`
> (re-runnable) **before** deploying the app. Then link the stage you
> want (e.g. New Lead ← Interested customer) once in Manage pipeline.

### Settings reorganised

Settings is now a row of category tabs, each with sub-tabs. The URL is
`?tab=<sub-tab id>`; AI Agents uses `?tab=ai-<tab>`.

- **Overview**
- **My account**: Profile, Login & security, Appearance
- **WhatsApp**: Connections, Numbers & access, Routing, Templates,
  Message costs
- **Inbox**: Chat tags, Quick replies, Custom fields
- **Team**: Members, Teams
- **AI Agents**: Overview, Assistant, Auto-reply, Knowledge, Safety
  checks, Playground, Usage. The sidebar "AI Agents" link redirects here.
- **Integrations**: API keys, Deals & currency

Renames: "AI safety checks" is now Settings → AI Agents → Safety checks
(Partner banks sits under it); "Which number sends what" is Settings →
WhatsApp → Routing; the old AI Agents "Setup" is split into Assistant,
Auto-reply and Knowledge.

One home per setting, so duplicates are gone: team number access is set
only in Numbers & access (Settings → Teams shows it read-only); removing
a Cloud API number is in Numbers & access, like a Whapi one; the AI's own
number moved from Routing to AI Agents → Auto-reply → Reply on; the team
leader is offered the same way everywhere; Settings → Quick replies is
translated.

AI Agents fixes in the same release:

- Leaving AI Agents with unsaved changes (for another Settings tab, or
  by a link) asks first; moving between AI Agents tabs keeps the edits.
- **Reply on → Only on** always pins the AI to one number: Save writes
  the picked number (the default number when none was picked) as the
  AI's route. An account that never saved a route is not pinned, and
  its Overview now says so: "The default number and others of its
  type", not "Only on the default number".
- The embeddings key has a **Remove key** button (with a confirm).
  Focusing the masked key field no longer deletes the stored key on the
  next Save, and a blank key field never clears a key.
- On a phone the Settings and AI Agents tab rows fade at the edge where
  more tabs are hidden, and keep the active tab in view.

No migration required. Docs paths updated in `docs/`.

### Reply on every WhatsApp number

Settings → AI has a switch, **Reply on every WhatsApp number**. On, the
AI answers each chat on the number the customer wrote to (Whapi or Cloud
API); off, only on the number routed for AI auto-reply. A chat a person
pinned to another number is skipped. Settings → WhatsApp → Which number
sends what hints when the switch is on. See
[docs/ai-agent.md](./docs/ai-agent.md).

> **Migration required:** apply
> `supabase/migrations/079_ai_reply_all_numbers.sql` (re-runnable)
> **before** deploying the app. The bot tolerates a pre-079 database (it
> keeps answering on its routed number), but Settings → AI fails to load
> until 079 is applied.

### Partner banks, Important chats and open-question retrieval

Each account sets its own partner banks, chats the AI hands over are
pinned in the Inbox until a person acts, and the bot retrieves for the
customer's open question rather than only the last message. See
[docs/typesafe.md](./docs/typesafe.md) and
[docs/ai-agent.md](./docs/ai-agent.md).

> **Migration required:** apply
> `supabase/migrations/078_partner_banks_and_attention.sql`
> (re-runnable) **before** deploying the app. It adds
> `ts_account_settings.partner_banks` and `conversations.ai_attention_at`,
> and extends the 077 reply trigger to clear it. Without it, partner
> banks fall back to the built-in list (saving one answers "Partner
> banks need database migration 078") and the Important pin never
> shows, but a hand-off, **Take over**, **Resume** and sending or
> discarding a held draft also write `ai_attention_at`, so on a pre-078
> database those writes fail: the hand-off is not saved (the chat is
> not paused and gets no note) and the Take over, Resume and draft
> buttons return an error. Apply it without `-1` so the backfill does
> not hold table locks.

- **Partner banks.** Settings → AI safety checks → Partner banks: tick
  built-in banks (default Mashreq, RAKBANK, NBF, Wio, Ruya, UBL), add
  others with their abbreviations, or take suggestions from _Found in
  your knowledge base_. The guardrail blocks a draft naming any other
  bank, and the bot is told the list. Uploading a bank's documents does
  not make it a partner.
- **Important chats.** A chat the AI hands over is pinned at the top of
  the Inbox with a red Important label, an _Important · N_ filter, and a
  red bar with Take over and Resume. A person replying, taking over,
  resuming or acting on a held draft clears it.
- **Open-question retrieval.** Knowledge lookup uses every customer
  message since the bot last spoke; a "Hi" after an unanswered question
  still retrieves for the earlier question.
- **Changed.** Hand-off notes read as plain sentences ("🤖 AI needs a
  person ...").

### AI agent v2

The auto-reply bot gains model tiers with per-message routing, a
rewrite-then-review path for held drafts, pause and resume around people
replying, and a record of why it did or did not answer. See
[docs/ai-agent.md](./docs/ai-agent.md).

> **Migration required:** apply
> `supabase/migrations/077_ai_agent_v2.sql` (re-runnable) **before**
> deploying the app. The new code selects the new `ai_configs` columns,
> so on a pre-077 database the AI config load fails and the bot stops.
> It adds the Small and Large model tiers (filled once for existing
> accounts from the provider), the pause and auto-resume settings,
> `conversations.ai_paused_reason`, the held-draft columns, the
> `ai_reply_events` table and the `ai_handoff` notification type. Apply
> it without `-1` so the backfills do not hold table locks.

- **Model tiers.** Settings → AI has Small, Standard and Large models.
  *Route each message to the right model* (on by default) lets
  TypeSafe Jev judge each message in parallel with triage; without
  TypeSafe a simple rule decides. Greetings skip knowledge retrieval,
  but only when every customer message since the bot last spoke is
  one: "Hi" after an unanswered question retrieves for that question.
  Urgent or ready-to-apply customers never get the Small model. A model
  the provider rejects is retried once on the Standard model.
- **Held drafts.** A draft the TypeSafe guardrail holds is rewritten
  once by the Large model; if it is still held, the chat goes to a
  person with the draft in the inbox banner (Send draft, Edit, Discard).
- **Pause and resume.** A person replying in a chat pauses the bot
  there. *Give the chat back to the AI after* resumes it on the
  customer's next message. Hand-offs and Take over never auto-resume.
  The banner shows why the bot is paused and offers **Resume & reply**.
- **Why didn't the AI reply?** Every dispatch records an outcome; the
  banner says why the last message went unanswered, and Settings → AI
  shows a 7-day activity card.
- **Fixed.** The bot no longer stands down for every message when any
  keyword automation exists, only when one matches. Two quick messages
  get one reply that answers both (`AI_BURST_WAIT_MS`, default 3 s). A
  WhatsApp send failure after the bot drafted a reply now hands the chat
  to a person. Hand-offs ring a bell for owners and admins when no
  hand-off agent is set.

Adds an optional **second WhatsApp number** on Meta's Cloud API,
alongside the existing Whapi channel, with an admin selector for which
number sends what.

> **Migration required:** apply
> `supabase/migrations/046_multi_channel_whatsapp.sql` (lets
> `whatsapp_config` hold one row per provider per account, records which
> number carried each message, and adds the `whatsapp_routes` table
> behind the selector). Existing installs keep working unchanged: the
> single connected channel becomes the account default and every task
> inherits it.

> **Migration required:** also apply
> `supabase/migrations/047_ai_knowledge_fts_any_term.sql`. Keyword
> search over the AI knowledge base previously required _every_ word of
> the customer's question to appear in a chunk, so a natural question
> almost never matched and accounts without an embeddings key ran the
> bot with an effectively empty knowledge base.

> **Migration required:** and
> `supabase/migrations/048_campaign_conversations.sql`, which records on
> each conversation the campaign the customer replied to. The Campaign
> inbox and the bot's campaign context both read it.

> **Migration required:** and
> `supabase/migrations/049_ai_auto_reply_campaign_only.sql` for the
> _Campaign replies only_ switch on the AI agent (off by default).

> **Migration required:** and
> `supabase/migrations/050_contact_card_messages.sql`, which adds the
> `contacts` message type and the `contact_cards` column that shared
> contact cards are stored in.

> **Migration required:** and
> `supabase/migrations/051_whatsapp_message_costs.sql` for the
> message-cost ledger behind Settings → Message costs (the rate card,
> the market map, the per-message ledger and its reporting views).
> Optional afterwards: load Meta's full rate card with
> `scripts/load-meta-rate-card.ts`.
>
> If you applied 051 before this change, **apply it again** — the file
> is re-runnable and `record_whatsapp_message_cost` has been corrected
> (see _Fixed_ below). Deliveries already in the ledger keep the
> category and cost they were written with; re-run only affects
> receipts that arrive afterwards.

> **Migration required:** and
> `supabase/migrations/052_ai_escalation_gates.sql` for the escalation
> gates on the AI agent (keyword list, retrieval threshold, strict
> grounding, handoff message, the handoff reason on conversations, and
> the `ai_knowledge_gaps` log). Every gate is off by default, so an
> existing install behaves as before until an admin turns one on.

> **Migration required:** and
> `supabase/migrations/053_broadcast_scheduling.sql` for scheduled
> broadcasts and quiet hours (`header_media_url`, `quiet_hours`, and
> the index the scheduler reads). **Scheduled campaigns are delivered by
> `GET /api/whatsapp/broadcast/cron`** — point your pinger at it
> alongside the automation and flow crons, same `x-cron-secret`
> header. Until it is pinged, a scheduled campaign stays _scheduled_
> and its page offers _Send now_.

> **Migration required:** and
> `supabase/migrations/054_campaign_flow_continuation.sql` for
> campaigns that continue as a conversation (`follow_up_flow_id` on
> broadcasts, `broadcast_id` on flow runs, and the `cap` handoff
> reason). Existing campaigns and flows behave exactly as before until
> a campaign is pointed at a flow or a flow's off-script setting is
> changed — with one exception noted under _Changed_: the AI agent now
> hands off at its reply cap instead of going silent.

> **Migration required:** and
> `supabase/migrations/055_message_forwarding.sql`, which adds
> `messages.is_forwarded`. Both webhooks and every outbound send write
> it, so **apply it before deploying this build** — without it every
> message insert fails.

> **Migration required:** and
> `supabase/migrations/056_compass_integration.sql` for the Taamul
> Compass integration (the `compass_contacts` and
> `compass_notifications` tables). Nothing else depends on it; until it
> is applied only the `/api/v1/compass/*` endpoints and the Taamul
> Compass screen fail.

> **Security — action required on every self-hosted install:** disable
> public signup in GoTrue (`DISABLE_SIGNUP=true`,
> `ENABLE_PHONE_SIGNUP=false` in a self-hosted Supabase `.env`, or turn
> off "Allow new users to sign up" in the dashboard), then restart the
> auth service. The app has no signup screen, but GoTrue's own
> `/auth/v1/signup` stays open by default and hands anyone with the
> public anon key a session — and, before 057, a phone signup could
> use it to make itself owner of any account. Members are provisioned
> with the service role and keep working. See `docs/docker.md`.

> **Migration required:** and
> `supabase/migrations/057_security_hardening.sql`. Closes schema holes
> reachable with the public anon key: profile self-insertion into any
> account, anonymous listing of every tenant's files in the
> `chat-media` / `flow-media` / `avatars` buckets, a cross-tenant read
> of the AI knowledge base (047 had undone 032's fix), and
> `SECURITY DEFINER` helpers any client could call to exhaust a
> conversation's AI reply cap, disable a webhook or rewrite broadcast
> counters. Also makes `ai_configs`, `webhook_endpoints` and
> `api_keys` admin-only to read, scopes `flow_runs` and
> `broadcast_recipients` like the conversations they describe, and
> stops an agent opening a thread on a contact they can't see.

> **Migration required:** and
> `supabase/migrations/058_dashboard_aggregates.sql` — the dashboard
> charts are now computed in SQL instead of downloading every message
> of the last 30 days into the browser (which was also silently wrong
> past 1,000 rows). **Apply before deploying this build**, or the
> dashboard charts fail to load.

> **Migration required:** and
> `supabase/migrations/059_rls_performance.sql`. Rewrites the
> conversations / messages / contacts row-level-security policies so
> Postgres can use an index on `account_id` instead of scanning every
> tenant's rows and calling the visibility function per row — who can
> see what is unchanged — and adds the indexes the inbox, thread,
> contacts list and inbound webhook were missing.

> **Migration required:** and
> `supabase/migrations/060_whatsapp_channel_access.sql` for multiple
> Whapi numbers. It lets `whatsapp_config` hold any number of Whapi rows
> (the Meta number stays one per account), records the exact number on
> every conversation and message (`channel_id`), and adds
> `whatsapp_channel_members` plus the visibility rule behind number
> allocation. **Apply before deploying this build**: the send and
> inbound paths write `channel_id`. Existing installs are unchanged
> until an admin allocates someone to a number, because a number with
> nobody on it stays shared.

> **Migration required:** and
> `supabase/migrations/061_conversation_send_channel.sql` for choosing
> a chat's sending number. It adds `conversations.send_channel_id`, the
> `conversation_events` table (the notes in the thread) and the
> `set_conversation_send_channel` function, and extends the visibility
> rule. **Apply before deploying this build**, because the send path
> reads `send_channel_id`. Every existing chat stays on automatic.

> **Migration required:** and
> `supabase/migrations/062_channel_access_hardening.sql`, from a
> security and correctness review of 060 and 061:
> - Allocations and a chat's number or pin are tied to their own
>   account by composite foreign keys.
> - The number guards now run when a chat is created, not only when it
>   is edited.
> - A pin can only be set through the chat's number picker, so every
>   pin leaves a note.
> - Signed-in users can no longer insert customer messages.
> - Access lists and the default number are each saved in one
>   transaction.
> - The visibility check is one flat function again, for speed.
> - A tiny index backs the media proxy's new visibility check.
>
> **Apply before deploying this build**, because the app calls
> `set_channel_members` and `set_primary_channel`.

> **Migration required (before deploying this build):** apply
> `supabase/migrations/065_channel_health_notifications.sql`. It lets
> the notifications table hold the new *number disconnected* /
> *number reconnected* alerts. Without it no alert can be stored:
> each sweep marks a logged-out number disconnected, cannot save the
> alert, puts the status back and logs `[channel-health] … the alert
> was not saved`, so the number keeps showing connected; a number that
> comes back is marked connected without its notice.

> **Migration required (before deploying this build):** apply
> `supabase/migrations/066_broadcast_status_reconcile.sql`, then run
> once, as postgres, `SELECT public.reconcile_broadcast_recipient_statuses(NULL, '60 days');`
> to repair older campaigns. It adds
> `reconcile_broadcast_recipient_statuses()`, which replays Meta's cost
> ledger onto broadcast recipients a delivery receipt missed (a receipt
> that arrived before the recipient was recorded left it at *sent*),
> stores Meta's failure reason on failed recipients, and marks a
> campaign whose recipients all failed later as *failed*. The app runs
> it after each delivery pass and on every broadcast cron tick, and
> skips it quietly until the migration is applied.

> **Migration required:** apply
> `supabase/migrations/076_contact_opt_out.sql` (re-runnable) **before**
> deploying the app. It adds `contacts.opted_out_at` (when a customer
> asked not to be messaged) and fills it from any existing `opted-out`
> contact tag. Every broadcast now leaves those customers out, and only
> an admin (or the AI bot) can set or clear the mark. The
> `tags` / `contact_tags` tables are left in place, unused.

> **Migration required:** apply
> `supabase/migrations/075_chat_tags.sql` (re-runnable) **before**
> deploying the app. It adds the `chat_tags` table (admin-defined,
> colour-coded main tags with optional sub-tags, one level deep) and
> `conversations.chat_tag_id` / `chat_sub_tag_id`. A chat carries at
> most one main tag and one sub-tag of it; the database refuses any
> other pair, and switching a chat's main tag drops its old sub-tag.
> Deleting a main tag deletes its sub-tags and clears them from every
> chat. Members read the list, admins and owners edit it.
> `conversations.status` is unchanged, so automations and the public
> API keep working as before.

> **Migration required:** apply
> `supabase/migrations/073_team_activity_accuracy.sql` and then
> `supabase/migrations/074_team_activity_team_leaders.sql` (both
> re-runnable), before deploying the app.
> - 073 corrects the Team activity figures. Its one-time backfill fills
>   `messages.channel_id` / `conversations.channel_id` where the number
>   was unambiguous at the time.
> - 074 opens the report to team leaders, scoped to their team, and adds
>   `team_activity_alerts.recipient_id`.
>
> The new page reads keys that only 073 and 074 produce, and team leaders
> are refused without 074.

> **Migration required:** apply
> `supabase/migrations/072_allocation_grants_no_visibility.sql`
> (re-runnable). It replaces `can_view_conversation` and
> `can_view_contact` so that allocation to a WhatsApp number (directly
> or through a team) no longer shows a member every chat on it. Apply it
> together with the app: the inbox no longer assumes allocated agents
> see other people's chats.

> **Migration required:** apply
> `supabase/migrations/071_team_number_allocation.sql` (re-runnable)
> **before** deploying the app. It adds `whatsapp_channel_teams`, the
> `direct` / `via_team` flags on `whatsapp_channel_members`, the triggers
> that keep team-derived access in step with team membership (and drop
> a removed member's teams and allocations), and the atomic
> `update_team` / `set_channel_access` RPCs the Teams and Numbers &
> access saves now use, over `set_team_members` / `set_channel_teams` /
> `set_team_channels`. Without it, Settings →
> Numbers & access and Settings → Teams fail to load (500).

> **Migration required:** apply
> `supabase/migrations/070_contact_avatars.sql` (re-runnable). It adds
> `contacts.avatar_checked_at`, which throttles profile-picture lookups
> to one per contact per week. Until it is applied the inbox keeps
> showing initials, and its picture request answers 500 (logged, not
> shown).

> **Migration required:** apply
> `supabase/migrations/069_member_deactivation.sql` (re-runnable). It
> adds `profiles.deactivated_at` / `deactivated_by`, the
> `set_member_active` RPC, and makes the RLS role helpers ignore a
> deactivated member. The app reads the new column defensively, so an
> older database keeps working; the Deactivate button needs 069.

> **Migration required (before deploying this build):** apply
> `supabase/migrations/068_team_activity.sql` (`psql -v ON_ERROR_STOP=1
> -f …`; re-runnable). It adds the Team activity limits
> (`team_activity_settings`), the alert log behind the once-a-day bell
> alerts, the `team_activity_alert` notification type, and the report,
> drill-down, per-person, send-check and alert-sweep functions. The
> send path asks `team_activity_start_check` before a person's message
> on a Whapi number and lets the message through if it is missing, so
> an older database keeps sending; the page itself needs 068.

> **Migration required (before deploying this build):** apply
> `supabase/migrations/067_conversation_human_engaged.sql` statement
> by statement (not with `-1`). It adds `conversations.human_engaged_at`,
> which triggers set the first time a conversation is assigned or a
> person sends a message in it, and fills it in for conversations
> people are already on; and `ai_auto_reply_live()`, which tells any
> member whether the bot is on. The Inbox, the Campaign inbox and the
> Inbox's unread dot all read both, and fail to load without them.

> **Migration required (before deploying this build):** apply
> `supabase/migrations/064_typesafe_account_settings.sql` as one
> transaction, after 063. It adds `ts_account_settings`, the
> per-account switches behind Settings → AI safety checks; the
> `ts_decision_log.intervened` column and `ts_activity_summary()`,
> which the panel's activity view reads; and an index the opt-out watch
> uses. No row means off, so nothing changes until an admin switches
> the layer on.

> **Migration required (before deploying this build):** apply
> `supabase/migrations/063_typesafe_decision_layer.sql` as one
> transaction (`psql -1 -v ON_ERROR_STOP=1 -f …`). It adds:
> - per-account threshold policies with two-person activation, enforced
>   on every path, and a one-admin emergency stop (`ts_retire_policy`);
> - an append-only decision log, labels, and the usage and
>   label-agreement views;
> - two new AI hand-off reasons, `triage` and `guardrail`.
>
> It also changes `claim_ai_reply_slot` to refuse a thread that was
> handed off or assigned while a reply was being drafted. With
> `TYPESAFE_API_KEY` set, this build reads 063's and 064's tables on
> every inbound message, so apply both first.

### Added

- **One tag system: chat tags replace contact tags everywhere.** The
  older contact tags are gone from every screen — the contact panel,
  the chat list's filter, the Contacts page, contact form and import,
  and Settings (*Fields & tags* is now **Custom fields**; old
  `?tab=tags` links open Chat tags). Their jobs use chat tags instead:
  **broadcasts** go to, or exclude, everyone with a chat tag or a
  sub-tag such as *Interested · ADCB*; **automations** gain the
  trigger *Chat tag set*, the step *Set chat tag* and the condition
  *Has chat tag*; **flows** set and branch on chat tags; the **Contacts
  page** shows and filters by each contact's chat tag. In the public
  API, conversations carry `chat_tag` and `chat_sub_tag`; contacts keep
  a deprecated `tags` field that is always empty (`tags` sent on create
  or update is ignored, and `?tag=` returns nothing), plus a new
  `opted_out_at`. The MCP tools drop their tag parameters.
- **Opted-out customers are skipped automatically.** When a customer
  asks the AI bot to stop, they are marked **Opted out** (a badge in
  the contact panel and on the Contacts screens), and every broadcast
  leaves them out — the wizard shows how many it skipped, and a
  customer who opts out after a campaign was planned is skipped when it
  sends. Before, they were only tagged, and an admin had to exclude the
  tag by hand.
- **Chat tags, in place of Open / Pending / Closed.** Admins set up
  colour-coded tags in **Settings → Chat tags** — for example *New
  customer*, *Interested customer*, *Not interested* — in the order
  they want. A main tag can have sub-tags with a heading of its own,
  such as *Interested customer* → **Bank**: ADCB, Emirates NBD, FAB. In
  a chat, the tag sits under the customer's name: pick one main tag,
  and if it has sub-tags the sub-tag menu opens straight away
  ("Bank: ADCB"). A chat carries one main tag and one sub-tag of it;
  switching the main tag drops the old sub-tag. The chat list shows
  each chat's tag and filters by main tag or sub-tag (Open / Pending /
  Closed filters are gone; the status itself is kept for automations
  and the public API). Agents and up tag the chats they can see;
  viewers can't. (Contact tags were later retired in their favour;
  see above.)
- **A chat's tag and sub-tag read as one pill.** In the chat header and
  the chat list, the main tag is the bold, tinted half and its sub-tag
  is joined on the right in a lighter tint of its own colour
  (*Interested customer* | ● ADCB), so the two are never mistaken for
  two separate tags; the sub-tag's heading (*Bank*) shows on hover. Tag
  text takes a shade of the tag's colour. In the list the pill sits on
  the right of each row, beside the unread count, and may take most of
  that line: the message preview shortens first.
- **A rebuilt chat header.** Two rows: the customer (photo, name,
  number — on desktop, click it to open or close the contact panel),
  the sending number, who is on the chat and the refresh and panel
  buttons; then the chat's tags. In a narrower chat the sending number
  shows just its name (its phone joins once there is room), your own
  chats read "Me" and long names truncate, so the customer's name keeps
  its room; tooltips and menus show everything in full.
- **Broadcasts to Compass customers.** The broadcast wizard's audience
  step has a fifth option, *Compass contacts*: pick an order (top or
  bottom of the Compass list, newest or oldest added, name A→Z or Z→A),
  a start position and how many numbers — e.g. 100 numbers from the
  bottom of the list. The step shows which numbers it will take ("1–100
  of 4,213"), and the personalize step can map a template variable to
  any Compass field, ERP attributes included. Only customers with a
  phone number count; numbers that fail the contact rules are skipped,
  and recipients become CRM contacts owned by the admin who sends.
  Exclude tags and the frequency cap apply as for any audience. A slice
  over 1,000 numbers that Compass changes while it is being read is
  refused, with nothing sent, rather than sent to the wrong people.
- **Team activity for team leaders.** A team leader can open Team
  activity and sees only their own team. In the bell, they are told when
  someone in their team reaches the daily new-chat limit.
- **Team activity in plain language.** The page now starts with "Needs
  attention today", one card per person or number. Below that are three
  everyday figures with what "safe" looks like, then a card per person
  with a traffic light and one line of advice, and phone numbers with a
  new-chats-today bar. The charts and a "How we count" explanation are
  folded away.
- **Allocate a WhatsApp number to a team.** In Settings → Teams (or the
  Teams section of Settings → Numbers & access), tick the numbers a team
  works. Everyone in the team and its leader get the number, as if
  allocated one by one. Someone who joins the team gets it, and someone
  who leaves loses it, unless they were also allocated by name.
- **Settings → Teams redesigned:** an overview of each team's leader,
  members and numbers, plus who is not in a team yet. Teams are edited in
  a side panel with search, renaming and an explicit Save.
- **WhatsApp profile pictures in the inbox** for chats on Whapi numbers:
  the chat list, the thread header and the contact panel show the
  contact's photo instead of an initial. The picture is copied into your
  own storage (WhatsApp's links expire) and refreshed weekly; a contact
  who hides their picture, or who only wrote to the Meta number, keeps
  the initial. See `docs/whapi.md` → Profile pictures.

- **Deactivate a member** (admins, Settings → Team members). A
  deactivated person stays on the roster with their role, chats and
  history, but cannot sign in: their Supabase Auth login is banned, an
  open session is signed out, and RLS returns them nothing even on an
  access token issued before the switch. Reactivate gives access back.
  The owner and your own row can't be deactivated, and deactivated
  members are no longer offered as assignees or picked by round-robin.

- **Team activity** (admins, sidebar → Team → Team activity). Per person and
  per WhatsApp number, for today, yesterday or the last 7, 30 or 90
  days: chats started (and how many with new contacts), how many got no
  reply and the reply rate, messages sent, messages piled on contacts
  who stopped answering, failed sends, response time, customers waiting
  now, broadcasts, the busiest day, the fastest 10 minutes, chats
  started at night, links in a first message and the same opener sent
  to many people. Each person and number gets a status (OK, Watch, At
  risk) with what to fix and what to tell them, and a click opens the
  chats behind the numbers. Whapi numbers also show Whapi's own Safety
  Meter rating. See `docs/team-activity.md`.
- **Warnings before a risky message.** On a Whapi number the inbox
  composer (and Contacts → Send message) warns as a person nears their
  daily new-chat limit, when they or the number reach it, and when the
  contact has not answered the last few messages. Once an admin has
  saved the limits, owners, admins and the person get a bell alert,
  once a day, when someone goes over the limit or a number reaches its
  own. An admin can also switch on **Block new chats over the limit**,
  which refuses (with a clear error) a person's message that would
  start a chat past the limit. Replies always go out, including a late
  answer to a customer who wrote last, and owners and admins are never
  blocked. The per-person limits count chats started on Whapi numbers
  only.
- **WhatsApp number health monitor.** Every five minutes (from the
  automation cron, or `GET /api/whatsapp/health/cron`) each Whapi
  number is probed without waking it. When one is logged out or its
  token stops working it is marked *disconnected* and every owner and
  admin gets a notification that says what to do and who does it (scan
  the QR code at panel.whapi.cloud on the phone that holds the number);
  another notification follows when it is back. The inbox warns above
  the composer while a chat's number is disconnected.
- **Failed replies can be retried.** A reply WhatsApp refused stays in
  the thread as *Not sent*, with Retry and Discard, and a failed text
  goes back into the composer. Retry is offered only when the gateway
  definitely refused the send, never when it may have gone out.
- **Contact numbers are checked where people type them** (contact form,
  contact screen, CSV import, the broadcast CSV upload, `POST
  /api/v1/contacts`, Compass contact sync): spreadsheet notation
  (`9.71505E+11`), a number without a country code, fewer than 10
  digits, and malformed +971 numbers are refused with a message asking
  for the country code. A number saved without it used to take the
  customer's inbound messages while every reply went to a WhatsApp
  address that does not exist.
- **Settings → WhatsApp flags webhooks that are not this CRM's**, since
  they receive every message on the number.
- **Settings → AI safety checks.** Admins switch the TypeSafe layer on
  and off for their account, choose **Monitor only** or **Live**, pick
  the checks and the languages it may act on, and see what it did: a
  seven-day summary (hand-offs, opt-outs, replies held or blocked,
  excerpts removed, outages, cost, latency) and every decision, with
  the contact. The server now needs only `TYPESAFE_API_KEY` and
  `TS_LOG_HASH_KEY`; `TS_ACCOUNT_IDS`, `TS_ENABLED_*` and `TS_SHADOW`
  became optional install-wide overrides (`TS_SHADOW` defaults to
  `false`). **Live** acts on the built-in thresholds unless two admins
  approved custom ones.
- **Opt-outs are caught on every conversation**, not only the ones the
  bot answers. When *Watch conversations your team handles* is on (the
  default), an inbound message the bot did not judge is triaged after
  every reply has gone out, and in Live a clear opt-out tags the
  contact `opted-out`. It never hands over or replies.
- **TypeSafe decision layer for the AI bot (module 013, off by
  default).** Three checks run on the TypeSafe (Jev) API around the
  auto-reply bot, for each account that switches them on in Settings →
  AI safety checks:
  - **Triage**, before any model call. It hands the thread to the team
    when the customer asks for a person or complains, or might be
    complaining. It also catches free-text opt-outs, where the bot stays
    silent and the contact is tagged `opted-out`. A message that tries
    to steer the bot gets knowledge-base-only answers.
  - **Passage filter**, after knowledge-base retrieval. Irrelevant and
    injected excerpts are dropped, and excerpts that contradict the
    customer's premise are set apart.
  - **Guardrail**, just before the send. It holds or blocks replies
    that:
    - promise approval;
    - quote a figure no source contains;
    - name a non-partner bank;
    - ask for an OTP;
    - share another customer's details.

    The draft is quoted in the hand-off note for the team. Its
    deterministic checks keep acting even while the model is in shadow
    for the reply's language.

  **Monitor only** logs every decision and changes nothing; **Live**
  acts on the built-in thresholds, or on custom ones an owner or admin
  proposed and a **different** one approved. With *English only* (the
  default), Arabic, mixed and other-script traffic is logged only until
  calibrated. Checks in monitor mode add no latency to replies.

  Before any customer text leaves the server, it is redacted (Emirates
  ID, IBAN, cards, phones, e-mail, passport and licence numbers, any
  long number). Only keyed hashes are logged, and deleting a contact
  erases its identifiers from the log. An invalid `TS_*` value turns the
  layer off and says so in the service log; it never stops the bot.

  Setup, rollout, emergency stop and calibration are in
  `docs/typesafe.md`. The pre-eligibility check (E) is included in
  `lib/typesafe` but not wired, since the app has no eligibility step
  yet.
- **Switch a chat's sending number mid-conversation.** The thread header
  has a number picker on every chat, including existing ones.
  *Automatic*, the default, replies on the number the customer last
  wrote to, as before. Picking a number sends everything in that chat
  from it until someone switches again: agent replies, API replies, and
  flows, automations and AI replies in the chat. Each switch leaves a
  note in the thread, e.g. "Alice switched this chat to Support".
  People only see the numbers they may use: every number for admins,
  otherwise their allocated numbers plus shared ones. The database
  enforces this too. A pinned chat stays with the team that had it when
  the customer answers on the new number, and that number's people can
  see it as well. A reply that quotes a message carried by the other
  number is sent without the quote on WhatsApp; the thread still shows
  it.

- **Several WhatsApp numbers, each with its own people.** New admin
  screen **Settings → Numbers & access**: connect another Whapi
  number, name each one ("Sales", "Support"), pick the default, and
  allocate numbers to specific members. People on a number see every
  chat on it, which makes it a shared inbox for them, and their new
  chats start from it. A number with nobody on it works exactly as
  before, and admins still see everything. Replies always leave on
  the number the customer last wrote to. Flows, automations and AI
  replies stay on that number too, unless the admin has routed that
  task to the Meta number. The inbox labels each chat with its number
  when an account has more than one. Settings → WhatsApp gets a
  switcher for each Whapi number's connection panel. See
  `docs/whapi.md` → *Several numbers*.

- **Taamul Compass (ERP) integration.** Compass syncs its customers
  into a dedicated table (`POST /api/v1/compass/contacts`, batch upsert
  keyed by Compass's id, bad records reported per index) and sends
  status notifications (`POST /api/v1/compass/notifications`). A
  notification always goes out on the **Whapi** number — it fails with
  `whapi_not_connected` rather than falling back to Meta — lands in the
  customer's existing chat without changing who handles it, and is sent
  at most once per `idempotency_key`. New API-key scopes
  `compass_contacts:read`, `compass_contacts:write`,
  `compass_notifications:send`; new admin screen **Taamul Compass**.
  Integration guide for the Compass team: `docs/compass.md`.
- **Forward a message to other chats.** Hover a message in the inbox →
  _Forward_, pick up to five chats, send. Text, photos, videos, voice
  notes and documents can be forwarded; templates and button messages
  go out as their text; locations and contact cards cannot. It is a
  re-send rather than a WhatsApp-native forward (only Whapi has one,
  and only within a single channel), so the recipient sees no
  "Forwarded" label — the inbox does. Each target is an ordinary agent
  send: it follows that customer's number, and on the Meta number it
  fails outside the 24-hour window like any free-form message. An
  attachment the gateways can't fetch directly (Meta media, or a Whapi
  link with mirroring off) is copied into `chat-media` first.

- **"Forwarded" label on inbound messages.** A message the customer
  forwarded from another chat is now marked as such in the thread, on
  both the Whapi channel and the Meta number.

- **Personalize a CSV campaign from the file itself.** When the
  audience is an uploaded CSV, the _Personalize_ step lists every
  column of the file as a source for each template variable — with
  row 1's value shown as the example — so `{{1}}` can be an
  `order_id`, a `due_date`, or any other column the contact record
  doesn't have. Each recipient gets their own row's value, including
  contacts that already existed in the CRM under a different name.
  The preview on that step now renders the file's first row.

- **Campaigns that keep going.** A broadcast can name a Flow to start
  for each recipient on their first reply (wizard → _When they reply_;
  `flow_id` on `POST /api/v1/broadcasts` and the MCP `send_broadcast`
  tool). The reply that started it — the tapped template button or the
  typed text — is seeded into the run as `{{vars.campaign_reply}}` /
  `{{vars.campaign_reply_id}}`, so the flow can branch on it without
  asking again. The campaign page shows the linked flow; the run log
  records which campaign started a run.
- **The AI agent inside a Flow.** A new off-script setting on every
  flow (_Off-script replies_ panel in the editor) — _Let the AI agent
  answer, then continue the flow_: when the customer types a question
  instead of picking an option, the agent answers it in the context of
  the step (it is told the prompt and the options) and asks them to
  pick one; the run stays where it is, so the buttons still work. If
  the agent is off, at its cap, on the other number, or the thread has
  a human, the options are re-sent as before; if the agent hands off,
  the run ends and the human takes over. Existing flows keep the
  re-prompt default. The panel also exposes the re-prompt count and
  what happens after it, which previously could only be set through
  the API.
- **Video and document template headers can be uploaded.** The template
  editor and the broadcast wizard's personalise step now offer _Upload
  video_ / _Upload PDF_ next to the URL field (MP4/3GPP ≤16 MB, PDF),
  with an inline player for video, instead of image-only upload with a
  bare URL box for everything else. This matters most for a template
  created and approved in Meta's dashboard: it syncs with a video
  header but no link, and WhatsApp needs the video on **every** send —
  the review sample is never reused — so without a URL the send was
  refused. Upload once in the editor and every send of that template
  carries it.
- **A broken flow no longer strands the customer.** When a run hits an
  unrecoverable error on a message — a node deleted while a customer
  was on it, a send that failed — the run ends as _failed_ and the same
  message is handed to the AI agent and automations, instead of being
  swallowed as "handled". `docs/campaign-journeys.md` describes the
  whole Flow → AI → human chain and what answers at each moment.

- **Broadcast CSV template.** The _Upload CSV_ audience step now links
  a downloadable template (`name,company,phone`) and keeps the
  `company` column: contacts created from a broadcast upload used to
  land with only a name and number, so `{{company}}` variables and the
  contacts screen were blank for them. Only `phone` (E.164) is
  required; the header check and column names are unchanged, so
  existing files still upload.

- **AI agent escalation gates.** Three deterministic checks now run in
  front of the auto-reply bot, each handing the thread to a human with
  a recorded reason instead of letting the model answer, and each
  configured under Settings → AI → _Escalation gates_:
  - _Escalation keywords_ — words or phrases in any language (`refund*`,
    `complaint`, `شكوى`, …) that send the message straight to the
    handoff agent without spending a token. Word-boundary matching; a
    trailing `*` matches word beginnings.
  - _Retrieval threshold_ — the minimum similarity the best
    knowledge-base match must reach; below it the bot hands off and the
    question is logged under _Unanswered questions_ on the same page,
    so the knowledge base can be extended where customers actually ask.
    Needs an embeddings key; short conversational turns (under four
    words) skip the gate.
  - _Strict grounding_ — the knowledge base becomes the bot's only
    source of facts; it may greet and clarify but never states a price,
    timeline, or policy it cannot quote.
    A _handoff message_ is sent to the customer when a gate hands off, so
    they are not left waiting in silence. A provider error or timeout is
    now a handoff too (previously the bot logged the error and the
    customer heard nothing), and the internal note the bot leaves names
    the reason. The Playground exercises the same gates and shows which
    one fired.
- **Scheduled broadcasts.** The wizard's last step now offers _Send
  now_ or _Schedule_ with a date and time; a scheduled campaign is
  delivered server-side by the new broadcast cron, so the tab need not
  stay open. Its page shows the appointment and a _Send now_ override.
- **Quiet hours** on a broadcast — a do-not-send window in your time
  zone. A send that would land inside it (now or scheduled) is moved to
  the moment the window ends, and the wizard says so before you
  confirm.
- **Frequency cap** on a broadcast audience — skip contacts who
  received any campaign in the last _N_ days, whatever list they came
  from (CSV included).
- **Message costs.** Settings → Message costs shows what the Meta
  Cloud API number is spending, priced from the `pricing` object on
  every delivery receipt Meta posts: this month so far, spend per
  month stacked by category, per number (with the position against
  the free tier of 1,000 service messages a month that starts on
  1 October 2026), and per recipient market. Deliveries to a market
  the rate card does not cover are counted and flagged as _no rate on
  file_ rather than silently priced at zero; loading Meta's published
  CSV with the new `scripts/load-meta-rate-card.ts` closes the gap.
  Meta's own billable flag on a receipt overrides the local rules,
  and costing runs last in the webhook and fails open, so a rate-card
  problem can never cost an inbound message. The Whapi channel is a
  flat subscription and is not metered. Admin and owner only.

- **Campaign inbox.** A second tab under Broadcasts listing the
  conversations that started as a reply to a campaign while the AI bot
  is answering them, with a per-campaign filter and, on every row,
  which campaign it came from. Each conversation is listed in exactly
  one place — the Inbox lists every other one. A campaign conversation
  moves to the Inbox for good once a person steps in (it is assigned
  to anyone, or a person replies; releasing the assignment or a reply
  to a later campaign does not bring it back), and it is in the Inbox
  whenever the bot is not answering it: handed off, paused, never
  answered (a reply on a number the bot does not run on, say), or with
  the AI auto-reply switched off. The Inbox's unread dot counts only
  conversations the Inbox lists. Admin and owner only, like the rest
  of the section.
- **The AI bot knows which campaign a customer is answering.** When a
  broadcast recipient replies, the thread is stamped with that
  campaign and the bot is told the campaign name and message, so its
  first reply is about the offer the customer received rather than a
  guess at what they want.
- **Sync templates from Meta.** Settings → Templates has a _Sync from
  Meta_ button that pulls every template registered on the connected
  WhatsApp Business Account — name, language, category, header, body,
  footer, buttons, approval status — into the CRM. Until now only
  templates submitted _from_ the CRM were listed, so an account whose
  templates were built in Meta Business Manager saw an empty list and
  could not start a broadcast. The Templates panel and the Settings
  overview counts are also account-wide now instead of per author.
- **AI agent: _Campaign replies only_.** A switch in Agents → Setup that
  restricts the bot to conversations that came from a broadcast, so a
  business can run bot-handled campaigns on a number that also takes
  ordinary customer chat handled by people.
- **Upload a file to the AI knowledge base.** Agents → Knowledge has an
  _Upload file_ button next to _Add document_: a PDF (with a text
  layer), .txt, .md, .csv or .json is extracted and indexed like pasted
  text. Scanned PDFs are rejected with a clear message rather than
  saved empty.
- **Shared contact cards render as cards.** A contact the customer
  shares from WhatsApp — on either number — now shows in the thread
  as a card with the name, every phone number, email and company,
  plus a _Save to contacts_ action that creates the CRM contact (or
  opens the existing one when the number is already known). Previously
  the numbers were discarded at the webhook and the thread showed a
  bare "[contact] Name" line.
- **`scripts/bot-pack.ts`** loads a Taamul bot-pack (one product line,
  or the manifest for all four merged into one agent) into an
  account's AI agent and knowledge base, and runs the pack's test
  cases through the same path the live bot uses.

- **The inbox agrees with itself about who owns a chat.** The
  conversation list now shows the owner's name on a chat nobody has
  formally assigned, instead of the bare word _Unassigned_, and the
  **Agent** filter returns those chats under that owner's name. The
  amber person icon still marks a chat as unclaimed, so the triage
  signal survives — and **Unassigned** still lists exactly the chats
  nobody has taken, which now deliberately overlaps with their owner's
  name.
- **The chat header names whoever is on the thread.** The Inbox header
  now carries the agent working the conversation next to the status and
  Assign controls, instead of leaving a bare **Assign** button on every
  thread nobody had formally claimed. It shows the assignee when there
  is one; otherwise the last agent who actually replied, falling back to
  the chat's owner — hover it to see which of the three you are looking
  at, and whether the thread is still unassigned. Outbound sends from
  the composer now record who sent them, which is what makes the
  "replying" case possible; threads answered before this update fall
  back to the owner until the next reply.
- **The inbox now says whose chat each one is.** Every conversation in
  an admin's inbox — and in a team leader's `/team-inbox` — carries the
  name of the agent holding it, with unassigned threads called out in
  amber so the ones nobody has picked up are visible at a glance. A
  plain agent's inbox is unchanged: every chat there is already theirs.
- **A chat you start is yours from the first message.** Writing to a
  contact who has no thread yet now opens it assigned to you, so it
  shows your name in the inbox instead of Unassigned. Admins reassign to
  anyone and team leaders within their own team, exactly as before —
  this only sets the starting point. Inbound chats from strangers are
  deliberately left unassigned: that is the triage queue.
- **Filter the inbox by agent.** The same views get an **Agent** filter
  next to Tags and Company — pick a teammate to see everything they are
  handling, or **Unassigned** to work the queue nobody has claimed. It
  combines with the existing status, tag, company and search filters,
  and clears with **Clear all**.
- **Meta WhatsApp Cloud API as a second number.** Connect a Cloud API
  number in Settings → WhatsApp and keep your Whapi channel for
  conversations. It must be a _different_ phone number — registering a
  number on the Cloud API removes it from the WhatsApp app, so no number
  can be on both. See `docs/meta-cloud-api.md`.
- **Per-task number selection.** An admin can point each of inbox
  replies, broadcasts, automations, flows, AI auto-reply and the public
  API at either number, or leave it on the account default. The usual
  split is campaigns and automations on the Cloud API number (the
  sanctioned path for business-initiated messaging) and everything
  conversational on Whapi.
- **Meta inbound webhook** at `/api/whatsapp/meta/webhook`, authenticated
  by `X-Hub-Signature-256` over the raw body. Verification fails closed:
  with no app secret configured, callbacks are rejected rather than
  trusted. Both numbers deliver into the same inbox, and a contact stays
  a single conversation regardless of which number they used.
- **Template review lifecycle is live again** when a Meta number is
  connected. Saving a template in Settings → Templates also submits it
  to your WhatsApp Business Account for review, and approvals,
  rejections and quality ratings arrive on the template webhook. The
  submission is best-effort: if Meta rejects the payload the template is
  still saved and still sendable over Whapi, with the reason recorded.
  One template row serves both numbers — Whapi renders it locally and
  needs no approval.
- New optional environment variables `META_APP_SECRET`,
  `META_VERIFY_TOKEN`, `META_API_VERSION` and `META_TIMEOUT_MS`, for a
  single-app self-host that would rather configure Meta's app-level
  secrets once than per account. See `.env.local.example`.

### Changed

- **The inbox looks and reads like WhatsApp.** WhatsApp Web's own
  palette in light and dark mode, independent of the accent theme:
  green bubbles for what we sent with the bubble tail, the time and
  ticks tucked into the last line, blue ticks once read, and the beige
  or dark chat wallpaper. In the chat list an unread chat is
  unmistakable — bold name and preview, a green time and a green count
  — while a read one is plain; the status dot that looked like an
  unread marker is gone (Pending and Closed now say so in words), rows
  are separated by hairline dividers, and times read `14:05`,
  `Yesterday`, `Monday`, `23/09/2026`. Status filters are WhatsApp-style
  chips with **Unread** always in view. Opening a chat with unread
  messages shows an **"N unread messages"** divider above the first
  one. The header gives the contact's name priority, folding labels
  away in a narrow pane, and the "who is on this chat" chip now opens
  the assign menu itself. Also fixed: on a phone the chat list was
  wider than the screen, cutting off times and unread counts.
- **The sidebar is grouped.** Dashboard, Notifications, Inbox and
  Contacts stay at the top for everyone. Below them, under small
  headings, come **Team** (Team inbox, Team contacts, Team activity),
  **Sales & marketing** (Pipelines, Broadcasts), **AI & automation**
  (Automations, Flows, AI Agents) and **Integrations** (Compass), and
  Settings sits apart at the foot. A heading shows only when there is
  something under it the person may open, so agents and viewers see just
  the top four, and team leaders also get Team.
- **Send failures say what actually happened.** A Whapi refusal is
  followed by a quick status check of the number, so agents see
  "logged out of WhatsApp — re-scan the QR code" rather than "token
  invalid or revoked", which sent admins to re-save a token that was
  fine. Compass notifications answer `409 whapi_not_connected` while the
  number is disconnected, instead of a 502 and an empty chat.
- **Broadcasts** stop sending, leaving recipients pending for Resume,
  when the number itself fails (logged out, token revoked, subscription
  lapsed), instead of failing every remaining recipient. A Meta
  template with an image, video or document header but no media is
  refused at launch (`400 template_media_missing`). Delivery ticks and
  `message.status_updated` webhooks no longer go backwards.
- **An AI reply WhatsApp fails to deliver hands the thread to a
  person** (reason `error`); it used to fail silently.
- **Meta webhook:** callbacks for a number not connected here are
  summarised once an hour per number (messages, statuses, how many are
  signed by this app) instead of one log line per request; template
  callbacks for a WABA not connected here are acknowledged without a
  signature check (a latent 401 while `META_APP_SECRET` was unset could
  have made Meta disable the app's subscription); template quality and
  components callbacks reach the template handler.
- **Meta connect** refuses a different number while one is connected
  (409) instead of silently overwriting the live number, lets the WABA
  id of the connected number be corrected once Meta lists the number
  under the new WABA, and checks that the phone number belongs to the
  WABA before subscribing it (400).
- **Meta webhook robustness:** a POST mixing template changes and
  messages processes both halves (the messages used to be dropped with a
  200); a database error while looking up the WABA or phone number id
  answers 503 so Meta retries; a malformed or forged body is answered
  200 `ignored` instead of a 500.
- **Compass notifications** check the Whapi number the customer's chat
  actually uses before refusing with `409 whapi_not_connected`, and a
  synced phone that is not a valid international number is refused with
  `422 invalid_phone` (it was "sent" to nobody).
- **Contact numbers:** a national number typed without its country code
  (e.g. `98765 43210`) is refused instead of being stored as +98…; a
  trunk 0 after any country code is removed; UAE 600/800 numbers are
  accepted; a `.0` suffix, letters, or more than 64 characters are
  refused instead of silently altered. `POST /api/v1/messages` and v1
  broadcast recipients follow the same rule, and `/messages` matches an
  existing contact by the normalized number.
- **Inbox:** a failed text is put back only in its own chat; when a send
  may have gone out (a timeout or a gateway error) there is no Retry and
  the toast says it may still have reached the customer; a "sent but not
  saved" error no longer deletes the attachment the delivered message
  links to. An attachment kept for Retry is left in storage if the tab
  is closed before it is retried or discarded.
- **Broadcasts:** a campaign stopped by a failure of the sending number
  records the reason on the recipient where it stopped; a delivered
  receipt no longer drops a read receipt that arrives at the same
  moment.

- **Contact detail sends split across the two numbers.** With both a
  Whapi channel and a Meta Cloud API number connected, opening a
  contact and choosing _Send message_ now goes out on the Whapi number
  and _Send template_ on the Meta number — a free-form text is what
  Whapi is for, and an approved template is the only thing that opens
  a business-initiated conversation on Meta. A caption under the two
  buttons names the number each will use. Single-number installs are
  unchanged: both actions use the one connected number. (The dashboard
  send endpoint gained an optional `provider: 'whapi' | 'meta'` pin
  behind this; the inbox composer leaves it unset and keeps following
  the customer's number.)
- **The AI agent hands off at its reply cap.** Once _Max replies per
  conversation_ is reached, the thread is handed to a human with reason
  _reply cap_ (internal note, handoff agent if one is set, the handoff
  message to the customer if one is set) instead of the bot silently
  ignoring every further message. A thread the bot has left is still a
  thread someone must answer.
- **Replies follow the customer's number.** An agent replying in the
  inbox now answers on whichever number the customer last wrote to,
  rather than a single configured channel. On Meta this is also what
  keeps the reply inside the 24-hour service window the customer opened.
- **AI auto-reply answers only on its own number.** With two numbers
  connected, the bot replies to messages that arrive on the number it
  is routed to and leaves the other number to humans — so routing it to
  the Meta number gives you a Meta-only bot. Single-number installs are
  unchanged.
- **The AI bot can say goodbye before handing off.** When it decides a
  human should take over, a closing line it wrote ("a relationship
  manager will contact you within working hours") is sent first instead
  of the customer seeing silence. Counts against the per-conversation
  reply cap like any other bot message.
- **Clearer send failures.** Gateway rejections are translated before
  they reach you — most usefully Meta's closed 24-hour window, which
  previously surfaced as a bare numeric code.
- Disconnecting one number no longer disturbs the other; any task routed
  to the removed number falls back to the account default.

- **Renamed the product to Taamul Connect.** The app title, sidebar,
  UI strings (`en` and `ko`), docs and package names now read Taamul
  Connect. The npm packages are `taamul-connect` and
  `taamul-connect-mcp`; the Docker Compose project is
  `taamul-connect`.

  Nothing you have integrated breaks. Every renamed identifier keeps
  accepting its old value:

  - **API keys** — new keys mint as `taamul_live_…`; existing
    `wacrm_live_…` keys keep authenticating. The prefix is not a
    secret and carries no scope, so there is nothing to rotate unless
    you want to.
  - **Outbound webhooks** — deliveries now send `X-Taamul-Event`,
    `X-Taamul-Webhook-Id` and `X-Taamul-Signature`, _and_ continue to
    send the identical `X-Wacrm-*` headers. Receivers verifying the
    old names need no change. The old names are deprecated and will
    be dropped in a future release.
  - **MCP server** — reads `TAAMUL_BASE_URL` / `TAAMUL_API_KEY` /
    `TAAMUL_ENABLE_WRITES` / `TAAMUL_ENABLE_BROADCASTS`, falling back
    to the `WACRM_*` names, so an existing client config keeps
    working.
  - **Sessions and preferences** — the auth cookie name is
    deliberately unchanged (renaming it would sign everyone out).
    Theme, mode, inbox panel and flow-editor preferences are read
    from their old `localStorage` keys once and migrate on next
    write.

  No database migration is required.

  Two things are **not** renamed automatically because they name
  objects outside this repo: the systemd units, log files and
  checkout path in `scripts/sync-tunnel-url.sh`, and the
  `github.com/ArnasDon/wacrm` URLs in the GitHub issue templates and
  `SECURITY.md`. Update those to match your own deployment and
  repository.

  If you run Docker Compose, the project name changed, so the old
  containers are no longer tracked. Run `docker compose -p wacrm
down` once before bringing the new project up. There are no named
  volumes, so no data is involved.

### Fixed

- Broadcasts: a template variable that came out blank for some
  recipients (a Compass field or CSV cell they lacked, a contact with
  no email) failed every one of them on Meta with `(#131008) Required
  parameter is missing`, and on Whapi sent "Hi ,". Each variable in the
  Personalize step now has an *If empty, use* fallback, and the step
  warns how many CSV rows, or how many customers in a sample of a
  Compass selection, would get a blank. A blank value that still
  reaches a Meta send is refused before the gateway call, and the
  recipient's error names the variable; a #131008 from Meta is worded
  plainly too. Values are fixed when a broadcast is created, so an
  affected campaign is fixed by creating it again with a fallback, not
  by *Retry failed*.
- Team activity figures and warnings were inaccurate:
  - Since a second phone number was connected, older chats belonged to no
    number, so per-number and per-person totals read low.
  - "Messaged without an answer" only looked back 7 days.
  - "Customers waiting" counted threads that ended weeks ago.
  - Chats started minutes earlier already counted as "no reply".
  - Compass notifications showed up as replies.
  - "At the limit" meant different things on the page, in the bell and in
    the message box.
  - The reply-rate warning told people to reach a rate they were already
    above.
  - Failures on the official number were blamed on agents.
  - Near-identical first messages that differed only by a name went
    unnoticed.
  - New phone numbers now have a lower daily limit (10) for their first
    two weeks.
- Number allocation: an agent allocated to a WhatsApp number (or in a
  team allocated to it) could see every other agent's chats and
  contacts on that number. Allocation now only controls which numbers
  they send from and start new chats on; they see their own and
  assigned chats (team leaders also their team's), and admins and owners
  see everything. Settings wording and docs updated to match (migration
  072).
- Inbox: after a Whapi channel was re-paired to a different phone, the
  number picker, the conversation list and the alerts kept showing the
  old number, which was only stored when the token was saved. Settings
  showed the new one. The channel health check and Settings → WhatsApp
  now store the number Whapi reports paired, so these screens follow it
  within one health tick.
- Inbox: a chat that receives (or sends) a new message now jumps to the
  top of the list, as in WhatsApp; it used to stay where it was until a
  reload. Chats with no messages at all — left behind when a first send
  failed — no longer appear, and no longer sit above every real chat.
- Re-saving a Whapi token while the phone was logged out erased the
  number's stored phone number.
- Inbound contact lookup preferred whichever of two near-duplicate
  contacts the database returned first; it now prefers the exact number,
  then the oldest.
- Broadcast failure reasons were never stored ("-" on every failed
  recipient); the legacy broadcast route logged full customer phone
  numbers.

- **Multi-number review.**
  - *Wrong number:*
    - Reactions go out through the number that carried the message.
    - The AI replies only when the number it would answer from is the
      one the customer wrote to. An explicit AI route to one Whapi
      number keeps the other Whapi numbers human-only.
    - A quoted reply to an older message is sent unquoted when it
      could have been carried by another number.
  - *Robustness:*
    - One number with an unreadable token no longer stops every other
      number from sending.
    - When no default is flagged, the fallback is a Whapi number, not
      Meta.
    - An agent on no number no longer starts new chats from a number
      allocated to someone else.
    - A pin set while an inbound message is being processed is no
      longer overwritten.
    - Switching back to automatic re-syncs which number the chat is
      on.
  - *Speed:* fewer database round trips per send.
  - *Screens:*
    - The chat header fits on phones.
    - Rapidly switching chats no longer mixes up their number or their
      notes.
    - Routing dropdowns show names instead of `__inherit__`.
    - The inbox list no longer loads twice on open.
- **Security.**
  - *Outside the multi-number work:*
    - Delivery-status callbacks only touch the authenticated account's
      messages and broadcasts.
    - A Meta callback that batches several numbers is split and each
      part is filed under its own number and account.
    - Automation read/edit/delete/duplicate routes are scoped to the
      caller's current account, so a removed admin can no longer edit
      automations they wrote. Any admin of the account can now open an
      automation, not only its author.
    - The legacy media proxy only serves media that a message the
      caller can see points at.
    - Webhook URLs are checked for private addresses when saved.
  - *Public API:*
    - Pagination cursors are validated as strict timestamps.
    - The send error no longer carries raw database text.
  - *Legacy broadcast endpoint:* capped at 100 recipients per call.

- **A large CSV broadcast import failed with a page of HTML instead of
  an error.** Importing an audience looked up every phone number in the
  file in one request, and PostgREST echoes the whole
  `?phone_normalized=in.(...)` filter back in the `Content-Location`
  response header. Past roughly 250 rows that header outgrew the
  default 4 KB buffer in a reverse proxy sitting in front of a
  self-hosted Supabase, which answered 502 — so the upload stopped with
  the proxy's "Bad gateway" markup quoted back as the reason, while the
  identical query was fine against Supabase directly. The lookup is now
  chunked like the insert beside it. Self-hosters behind a proxy should
  also raise its response-header buffers; see `docs/docker.md`.

- **A tapped template button got no reply from the AI agent.** A
  campaign sent without a follow-up Flow whose recipient answered by
  tapping a quick-reply button ("Get a quote") was never handed to the
  bot: button taps were reserved for Flows and _interactive reply_
  automations, and the agent's transcript only read typed messages, so
  with neither in place the customer heard nothing back. The agent now
  answers a tap nothing else claimed, reading the tapped title as the
  customer's message; it still stands down when a Flow consumed the tap
  or an active _interactive reply_ automation owns the buttons.
- **The AI agent's _Campaign replies only_ switch did nothing.** The
  setting (migration 049) was saved and shown but never checked when
  a message arrived, so the bot answered every chat on its number
  regardless. It is now enforced: with the switch on, the bot only
  answers threads a broadcast reply has stamped.
- **A resumed broadcast lost its media header.** The wizard passed the
  image / video / document URL per request and never stored it, so a
  Resume or Retry sent the template's stored sample instead. The URL is
  now persisted on the campaign and used by every server-side pass.
- **A media header chosen in the broadcast wizard never reached the
  Cloud API.** The provider-neutral send layer forwarded the header URL
  to Whapi but dropped it on the Meta branch, so a video / image /
  document template synced from Meta (which carries no stored media
  link) failed every recipient with _"video header requires a media
  link or id at send time"_ even though the wizard had the URL. The URL
  is now folded into the Meta send.
- **Inbound messages from a contact whose number was typed with spaces
  were silently dropped.** The duplicate-contact lookup pre-filtered on
  the raw `phone` column, so a contact saved as `971 50 123 0043` was
  invisible to the webhook; the insert then tripped the unique index
  and the message never reached the inbox. The lookup now filters on
  the normalised column the index is built on.
- Every screen under the dashboard (`/flows`, `/agents`,
  `/notifications`, `/team-inbox`, `/team-contacts`) now redirects a
  logged-out visitor to `/login` at the edge, like the rest. Data was
  never exposed — RLS and the client-side guard still applied — but the
  page shell was served before the redirect fired.

## [0.8.1] — 2026-07-10

Fixes inbound chats fragmenting into multiple threads for the same
number.

> **Migration required:** apply `supabase/migrations/036_conversation_contact_dedup.sql`
> (merges any existing duplicate conversations into the oldest thread —
> no messages are lost — then adds a `UNIQUE (account_id, contact_id)`
> index so one contact can only ever have one conversation).

### Fixed

- **Message costs no longer zero-rates a template send.** Meta attaches
  the `pricing` object to the `sent` receipt and does not always repeat
  it on `delivered`. A delivery with no category of its own was filed
  as _service_ — free, and invisible to the _no rate on file_ counter —
  so a marketing or utility send could disappear from the ledger
  entirely. Such a delivery now adopts the category already recorded
  for the same message, and the pre-per-message `user_initiated` origin
  maps to _service_.
- **Message costs: "Free service messages used" counts.** The tile read
  the ledger's quota flag, which is only ever set once the 1,000-message
  allowance is what makes a message free — so it showed a flat zero
  until 1 October 2026 while the per-number rows beneath it counted
  normally. It now reads the same free-tier figure they do.
- **Message costs: a service message Meta bills is no longer also
  counted as free.** Meta's `billable` flag overrides the local rules,
  but the row kept its quota-free mark, charging the message and
  spending an allowance slot for it.
- **Message costs: an unrecognised category is shown, not dropped.** A
  category outside the known list (a pre-per-message `business_initiated`,
  or one Meta adds later) vanished from the stacked chart — leaving the
  bars short of the headline total — and rendered as a raw translation
  key in the breakdown list.

### Changed

- The migrations workflow now also replays
  `supabase/ci/verify-message-costs.sql`, which drives
  `record_whatsapp_message_cost` with real receipt shapes and asserts
  the ledger rows it writes. The costing rules live in SQL, so `npm
test` cannot reach them, and a wrong rate is silent by nature — it
  under-reports spend without erroring.
- **AI knowledge base keyword search matches natural questions.** See
  the migration note above.
- **Broadcast audience → Upload CSV actually offers a file picker.**
  The option, its copy and the send-side handling all existed, but the
  panel with the upload button was never rendered, so choosing it left
  nothing to click. A `phone` column (E.164) is required; `name` is
  optional.
- **CSV audiences no longer fail on contacts that already exist.**
  Sending to a CSV matched the file's numbers against the raw phone
  string of the sender's own contacts, so a number a teammate had
  already saved — or the same number written with spaces or a `+` —
  was re-inserted and rejected by the per-account unique phone index
  (`duplicate key value violates … idx_contacts_account_phone_normalized`).
  Matching is now on the normalized number, account-wide.

- **Duplicate chats for a single contact.** An inbound message could
  create a second conversation for a contact under a race (Meta retries a
  delivery, or a batch fans out to concurrent runs). Once two existed,
  the `.single()` lookup errored on every later message and the webhook
  created yet another conversation each time, snowballing into a wall of
  duplicate chats. The find-or-create now resolves to the oldest existing
  thread and a DB unique index makes the one-conversation-per-contact
  rule authoritative. The same hardening was applied to the public-API
  conversation resolver. (Issue #363)

## [0.8.0] — 2026-07-08

Polishes the AI auto-reply bot: it's now **visible and controllable from
the inbox**, its **handoff actually hands off**, and its **token spend is
logged**.

> **Migration required:** apply `supabase/migrations/033_ai_reply_polish.sql`
> (adds `messages.ai_generated`, `ai_configs.handoff_agent_id`,
> `conversations.ai_handoff_summary`, and the `ai_usage_log` table).

### Added

- **"AI" badge in the inbox.** Replies the bot sent are tagged with a
  small ✨ AI badge, so agents can tell an automated reply from their own
  or a Flow's at a glance. (New `messages.ai_generated` flag; only the
  auto-reply bot sets it.)
- **Take over / Resume from the thread.** A banner on AI-handled
  conversations lets an agent **Take over** (pauses the bot for that
  thread and assigns it to them) or **Resume AI** (hands the thread back
  and clears the pause). Backed by `POST /api/ai/autoreply/[id]`.
- **Real handoff.** When the bot bails (can't help, or hits the reply
  cap) it now (1) routes the conversation to a configurable **handoff
  target** — a specific agent, or the unassigned queue — and (2) leaves a
  short **internal note** summarizing the exchange for whoever picks it
  up. Assigning fires the existing assignment notification. Pick the
  target under **AI Agents → Setup → Hand off to**.
- **Token-usage logging + dashboard.** Every draft and auto-reply records
  its provider token counts to the new `ai_usage_log` table
  (admin-readable). A new **AI Agents → Usage** tab (admin-only) charts
  daily token spend on your BYO key with per-mode and per-model
  breakdowns, backed by `GET /api/ai/usage`. Counts only — no message
  content is stored or shown.

### Changed

- Auto-reply now has an **account-wide rate limit** (30/min) on top of
  the existing per-conversation cap, so a burst of inbound can't run your
  provider key past its limit. Over the limit, inbounds simply wait in
  the inbox for a human instead of being auto-answered.

## [0.7.0] — 2026-07-02

Promotes the AI assistant to a first-class **AI Agents** section in the
sidebar — it's no longer tucked inside Settings.

### Added

- **AI Agents (sidebar).** A dedicated `/agents` area with two tabs:
  - **Playground** — a test chat to message your agent and see its
    grounded, multi-turn replies (and where it would hand off to a human)
    _before_ it ever answers a real customer. Runs the exact same path as
    the auto-reply bot (knowledge-base retrieval + your provider), and
    works even before you flip the master switch on, so you can try, then
    enable. Backed by `POST /api/ai/playground`.
  - **Setup** — the provider/key, business context, knowledge base, and
    auto-reply controls (moved here from Settings → AI Assistant).

### Changed

- The AI configuration moved out of **Settings → AI Assistant** into the
  new **AI Agents** section. No data change — same account config, new
  home. No migration required.

## [0.6.0] — 2026-07-02

Adds an **AI knowledge base** so the assistant (0.5.0) can answer from
your own content instead of handing off. Paste FAQs, policies, or
product details under **Settings → AI Assistant → Knowledge base**; the
relevant excerpts are retrieved into every draft and auto-reply.

### Added

- **Knowledge base with hybrid retrieval.** Lexical Postgres full-text
  search works for every account with no extra credentials. Optional
  **semantic search** (pgvector, OpenAI `text-embedding-3-small`) turns
  on when you add an **embeddings key** — semantic-primary, topped up
  with lexical to fill the result set. Anthropic-only accounts (Anthropic
  has no embeddings API) keep the lexical path with zero extra setup.
- **Knowledge base manager** in Settings — add/edit/delete documents and
  a **Reindex** action to backfill embeddings after adding a key. Both
  drafts and the auto-reply bot are grounded in the retrieved excerpts,
  and the prompt still instructs the model to hand off (auto-reply) or
  say it will follow up (draft) when the KB doesn't cover the question.
  **Migration required:** apply `supabase/migrations/030_ai_knowledge.sql`
  (enables `pgvector`; adds `ai_knowledge_documents` + `ai_knowledge_chunks`
  and an `embeddings_api_key` column on `ai_configs`).

## [0.5.0] — 2026-07-02

Adds the **AI reply assistant** — bring-your-own-key. Each account
pastes its own OpenAI or Anthropic key under **Settings → AI
Assistant**; wacrm calls the provider directly with that key, so
there's no per-seat AI fee and your conversation data never leaves
your own infrastructure for a wacrm-run service. The key is stored
AES-256-GCM-encrypted at rest (same as WhatsApp tokens) and never
returned to the client after saving.

### Added

- **AI-drafted replies in the inbox.** A ✨ button in the composer
  (agent+) reads the recent conversation and drops a suggested reply
  into the box for the agent to edit and send. Read-only server-side —
  `POST /api/ai/draft` never sends or stores anything. Respects your
  business context / persona from the settings prompt.
- **AI auto-reply bot.** When enabled, inbound messages that no
  deterministic Flow consumed and that have no agent assigned get an
  automatic LLM reply. Bounded by a per-conversation cap
  (`auto_reply_max_per_conversation`, default 3) and a clean human
  handoff: when the model can't confidently help — or the customer
  asks for a person — it stays silent and leaves the message for a
  human, and won't auto-reply on that thread again until re-enabled.
  Flows always win over the bot.
- **Settings → AI Assistant** (admin+ to edit): pick provider + model,
  paste your key, add business context/tone, toggle the assistant and
  auto-reply, set the per-conversation cap, and **Test key** against
  the provider before saving.
- Providers: OpenAI (Chat Completions) and Anthropic (Messages) behind
  one interface; model is a free-text field with sensible defaults, so
  you can point it at any current model your key can access.
  **Migration required:** apply
  `supabase/migrations/029_ai_reply.sql` (adds `ai_configs` +
  per-conversation auto-reply columns on `conversations`).

## [0.4.0] — 2026-07-01

Completes the public API (#245): **outbound event webhooks** so
automations can _react_ to activity instead of polling.

### Added

- **Outbound event webhooks (`/api/v1/webhooks`).** Register an HTTPS
  endpoint (scope `webhooks:manage`) to be POSTed to when an event
  happens in your account — `message.received`, `message.status_updated`,
  or `conversation.created`. Manage endpoints with
  `GET/POST /api/v1/webhooks` and `GET/PATCH/DELETE /api/v1/webhooks/{id}`.
  Each delivery is signed with an `X-Wacrm-Signature`
  (HMAC-SHA256 over `timestamp.body`) so receivers can verify
  authenticity and reject replays; the signing secret is returned once
  at creation and stored encrypted. Delivery is best-effort — an
  endpoint that fails repeatedly is auto-disabled after a threshold of
  consecutive failures. See `docs/public-api.md`.
  **Migration required:** apply
  `supabase/migrations/028_webhook_endpoints.sql`.
  ([#245](https://github.com/ArnasDon/wacrm/issues/245))

## [0.3.0] — 2026-07-01

Multi-user accounts ship. Every wacrm install is multi-tenant on the
database side: a single user's signup creates a fresh "account", and
every row is scoped to that account rather than to the user directly.
This release also opens the user-visible **Members** surface — invite
teammates by link, manage their roles, transfer ownership — to all
users. The `'account_sharing'` beta gate that hid it during
development is removed (mirrors the Flows soft-GA in 0.2.0). Existing
self-hosted instances keep working: every existing user is backfilled
as the sole owner of their own account and sees identical data, and a
solo owner who never invites anyone sees the same single-user app they
always did.

### Added

- **Public REST API (`/api/v1`) — groundwork.** A scoped, revocable
  **API key** system so you can drive wacrm from your own scripts and
  automations. Create keys under **Settings → API keys** (admin+),
  grant only the scopes each integration needs, and authenticate with
  `Authorization: Bearer <key>`. Keys are account-scoped and stored
  hashed (plaintext shown once). This release ships the auth layer,
  scopes, per-key rate limiting, the management UI, and a
  `GET /api/v1/me` probe to verify a key. See
  `docs/public-api.md`. **Migration required:** apply
  `supabase/migrations/026_api_keys.sql`. ([#245](https://github.com/ArnasDon/wacrm/issues/245))
- **Public REST API — data endpoints.** Built on the key auth above,
  so external automations can read and drive the CRM:
  - `POST /api/v1/messages` — send a text / template / media message to
    a phone number; finds-or-creates the contact + conversation
    (`messages:send`).
  - `GET/POST /api/v1/contacts`, `GET/PATCH /api/v1/contacts/{id}` —
    list (search + tag filter), create (find-or-create by phone), read,
    and update contacts, including tags (`contacts:read` /
    `contacts:write`).
  - `GET /api/v1/conversations`, `GET /api/v1/conversations/{id}`, and
    `GET /api/v1/conversations/{id}/messages` — browse conversations and
    their message history with delivery status (`conversations:read` /
    `messages:read`).
  - `POST /api/v1/broadcasts` + `GET /api/v1/broadcasts/{id}` — launch a
    template broadcast to a recipient list and poll its progress
    (`broadcasts:send`).
    All list endpoints share one cursor-pagination contract
    (`{ data, meta: { next_cursor } }`). No migration required — the
    scopes already existed and the tables are unchanged. Outbound event
    webhooks (react to inbound messages) are the remaining roadmap item.
    See `docs/public-api.md`. ([#245](https://github.com/ArnasDon/wacrm/issues/245))

### Changed

- **Tenancy moves from per-user to per-account.** RLS on every
  domain table (contacts, conversations, messages, broadcasts,
  automations, flows, pipelines, templates, tags, …) now checks
  account membership via a new SECURITY DEFINER helper
  `is_account_member(account_id, min_role)` instead of
  `auth.uid() = user_id`. The `user_id` columns stay on every row
  for assignment / audit but no longer enforce isolation.
- **WhatsApp config is one-per-account, not one-per-user.** The
  `whatsapp_config.UNIQUE(user_id)` constraint is replaced by
  `UNIQUE(account_id)`.
- **`flow_runs` idempotency key swaps to `(account_id, contact_id)`**
  so two accounts sharing a contact phone number can each run their
  own flows independently.
- **The signup trigger (`handle_new_user`) now also creates a
  personal account** and links the new profile to it as `owner`.

### Changed

- **Flow-media storage is now account-scoped.** Migration 016
  pathed uploaded files under `auth.uid()/...`, which orphaned
  flow media when a teammate left a shared account. New uploads
  go under `account-<account_id>/...` and any account member
  with the right role can edit them. Legacy paths remain
  writable by the original uploader for backward compatibility.
- **Webhook contact lookup now pre-filters in SQL.** Previously
  pulled every contact in an account just to JS-filter to one
  row by phone — fine when account = one user, painful when
  account = team. Pre-filter by phone suffix on the database
  side; re-apply `phonesMatch` on the (typically 0-2 row)
  candidate set.

### Migration required

- `supabase/migrations/020_account_sharing_followups.sql` —
  composite partial indexes on `automations(account_id,
trigger_type) WHERE is_active` and `flows(account_id) WHERE
status='active'` for the engine dispatch hot path; updated
  `flow-media` storage RLS to allow account-member writes under
  the new path convention. Idempotent.

- **Role-aware UI gating across the app.** The inbox composer's
  send button + textarea, the "New broadcast / automation / flow"
  buttons, the "Add pipeline / deal" buttons, and the "Add /
  Import contact" buttons are now disabled-with-tooltip for
  viewers (and for agents on settings-class actions). Choice:
  show-but-disable rather than hide, so the UI never feels
  silently broken to a teammate looking at a feature they don't
  yet have permission for.
- **Sidebar surfaces the active account** above the user info
  whenever the account name differs from your own — i.e. once
  you've renamed the account or joined a shared one. A default
  solo account is named after you, so the strip stays hidden to
  avoid duplicating your name in the footer.
- **Members is open to all users.** The `account_sharing` beta
  flag that hid the Settings → Members tab and the sidebar
  account strip during development is gone; the multi-user
  surface is now part of the standard app. (Same soft-GA move as
  Flows in 0.2.0.)

### Fixed

- **Inbound WhatsApp messages now land in the shared inbox.** The
  webhook + automations + flows engines used to route inbound
  events by `user_id`, which after the 017 migration only matched
  the WhatsApp config owner's automations / flows — teammates'
  rules never fired. PR 8 of the multi-user series flips every
  lookup to `account_id` so any member of the account sees the
  inbound message and any teammate's automation or flow can react
  to it. Also fixes incipient NOT NULL violations on
  `automation_logs`, `automation_pending_executions`, `flow_runs`,
  and `deals` — those tables gained `account_id NOT NULL` in 017
  but the engines hadn't yet been updated to populate it.

### Added

- **Duplicate phone numbers are now prevented across contacts.** A
  phone number can no longer become more than one contact in the same
  account. Adding a contact whose number already exists is blocked
  with a link to the existing record (and a softer warning for
  near-matches that share their last 8 digits); CSV import de-dupes
  within the file and against existing contacts, reporting
  "X imported, Y duplicates skipped". The rule is enforced by a
  database unique index on the normalized number, so the WhatsApp
  webhook, the form, import, and any future path all agree. Existing
  duplicates are merged into the oldest contact on upgrade (their
  conversations, deals, notes, and tags are re-pointed, nothing is
  lost). Closes #212.
- **Configurable default deal currency.** Each account can now pick
  its default currency under **Settings → Deals** (admin+); the app
  previously hardcoded USD throughout. New deals default to it, and
  pipeline-stage totals, the dashboard "Open Deals Value" card, the
  pipeline-value donut, and automation-created deals all use it.
  Existing deals keep the currency they were saved with — totals are
  shown in the account default with no exchange-rate conversion (one
  currency per account). Full guide:
  [Default currency](https://wacrm.tech/docs/settings#deals).
- **Members tab in Settings.** The user-facing surface for the
  multi-user APIs below, available to everyone (no beta flag). From
  Settings → **Members** an admin or owner can: see who's on the
  account with their role and join date, invite teammates by
  generating a one-time share link (pick the role + optional
  expiry), revoke pending invites, change a member's role, remove a
  member, and — as owner — transfer ownership. Recipients accept via
  a public `/join/[token]` page. Full guide:
  [Members docs](https://wacrm.tech/docs/members).
- **Account & member management API** — server-side endpoints
  backing the Members tab. All routes are role-gated and
  return Supabase-RLS-scoped data.
  - `GET /api/account` — caller's account + role. Any member.
  - `PATCH /api/account` — rename the account. Admin+.
  - `GET /api/account/members` — list members. Email visible to
    admin+ only; agents/viewers see name + avatar + role +
    joined date.
  - `PATCH /api/account/members/[userId]` — change a member's
    role. Admin+. Owner promotion/demotion goes through the
    transfer endpoint instead.
  - `DELETE /api/account/members/[userId]` — remove a member.
    Admin+. The removed user keeps their login and is moved to a
    freshly-created personal account (mirror of the signup flow).
  - `POST /api/account/transfer-ownership` — owner only. Atomic
    swap with the named member.
- **Invitation API + redeem flow** — the no-email, link-only
  invite path that powers the Members tab's "Invite member" button
  and the `/join/[token]` accept page.
  - `GET /api/account/invitations` — list outstanding (admin+).
  - `POST /api/account/invitations` — create an invite, returns
    the plaintext token + share URL **exactly once** (we store
    only the SHA-256 hash on the row). Body
    `{ role, expiresInDays?, label? }`. Admin+.
  - `DELETE /api/account/invitations/[id]` — revoke (admin+).
  - `GET /api/invitations/[token]/peek` — public, per-IP
    rate-limited. Returns `{ ok, account_name, role, expires_at }`
    or `{ ok: false, reason }` so the join page can render
    "You're being invited to <Account> as <Role>".
  - `POST /api/invitations/[token]/redeem` — authenticated.
    Atomically moves the caller's profile to the inviter's
    account and cleans up the orphan personal account. Refuses
    with 409 if the caller's current account already contains
    domain data (no silent data loss).

### Migration required

Apply against your Supabase project before deploying this version:

- `supabase/migrations/017_account_sharing.sql` — introduces the
  `accounts` and `account_invitations` tables plus an
  `account_role_enum` type; adds `account_id` to every
  user-scoped table and backfills it; rewrites every RLS policy;
  replaces the new-user trigger. Idempotent. **No data loss** —
  every existing user is mapped to a freshly-created account
  with role `owner` and every existing row of theirs is linked
  to that account.
- `supabase/migrations/018_account_member_rpcs.sql` — adds three
  `SECURITY DEFINER` RPCs (`set_member_role`,
  `remove_account_member`, `transfer_account_ownership`) that
  back the member-management API. They self-check the caller's
  role and raise SQLSTATE `42501` / `22023` on forbidden / bad
  input so the API layer can map cleanly to 403 / 400.
  Idempotent.
- `supabase/migrations/019_invitation_rpcs.sql` — adds two
  `SECURITY DEFINER` RPCs: `peek_invitation` (anonymous read by
  token hash, returns a fixed-shape JSON envelope) and
  `redeem_invitation` (authenticated atomic move + orphan
  cleanup, with a domain-data safety check). Both bypass the
  RLS that would otherwise block their reads/writes. Idempotent.
- `supabase/migrations/021_account_default_currency.sql` — adds
  `accounts.default_currency` (`TEXT NOT NULL DEFAULT 'USD'`, with a
  3-letter-code `CHECK`) backing the configurable default currency.
  Idempotent; existing accounts backfill to `USD`. **Apply before
  deploying** — the app now reads this column when loading the
  account, so an un-migrated database breaks account loading.
- `supabase/migrations/022_contact_phone_dedup.sql` — adds the
  generated `contacts.phone_normalized` column, **merges existing
  duplicate contacts into the oldest** (re-pointing conversations,
  deals, notes, tags, custom values, and broadcast recipients — no
  data loss), then adds a `UNIQUE (account_id, phone_normalized)`
  index. Idempotent. **Apply before deploying** — CSV import reads
  `phone_normalized`, and the index is what enforces de-duplication
  for every write path. The one-shot merge runs inside the migration.

## [0.2.2] — 2026-05-29

Flow nodes can now send media. Closes the most-requested gap from user
feedback after the v0.2.0 Flows launch — flows were text-only and
couldn't deliver an invoice, receipt, product photo, or short demo
video mid-conversation.

### Added

- **`send_media` flow node.** Send an image (PNG / JPEG / WebP), video
  (MP4 / 3GP), or document (PDF, Word, Excel, PowerPoint, TXT) to the
  customer from any point in a flow. Pick a file in the builder, it
  uploads to the new `flow-media` Supabase Storage bucket, and Meta
  fetches the public URL at send time. Optional caption (1024 char cap,
  supports `{{vars.X}}` interpolation); documents also take an optional
  filename shown in the recipient's chat. Auto-advances after send —
  same suspend semantics as `send_message`.
  ([#156](https://github.com/ArnasDon/wacrm/pull/156))

### Migration required

Apply against your Supabase project before deploying this version:

- `supabase/migrations/016_flow_media.sql` — does two things:
  1. Adds `'send_media'` to the `flow_nodes.node_type` CHECK
     constraint. Without this the `send_media` node fails to save with
     a constraint violation.
  2. Creates the public `flow-media` Supabase Storage bucket (16 MB
     file-size cap, image / video / document MIME allowlist) plus
     per-user RLS policies (path prefix = `auth.uid()`). Without this
     the builder's file picker fails on upload. Same shape as the
     `avatars` bucket from migration 008 — the bucket is **public** so
     Meta can fetch the URL without credentials.

The migration is idempotent and safe to re-run.

## [0.2.1] — 2026-05-26

Bug-fix release. Plugs a silent inbound-message drop that triggered
when two users on the same instance saved the same WhatsApp
`phone_number_id`.

### Fixed

- **Inbound WhatsApp messages no longer silently disappear** when two
  users have claimed the same `phone_number_id`. Previously the
  webhook used `.single()` to look up the owning config, which errors
  `PGRST116` for both 0 rows _and_ ≥2 rows — the second user's save
  put the DB into the ≥2-row state and every inbound message was
  dropped while the log misleadingly reported _"No config found for
  phone_number_id"_. Three layers of fix: `POST /api/whatsapp/config`
  now returns **409** when another user has already claimed the
  number, the webhook lookup distinguishes 0 rows from ≥2 rows and
  logs the conflicting `user_id`s, and a new DB constraint
  (`UNIQUE(phone_number_id)`) prevents the bad state at the storage
  layer. Reported in
  [#136](https://github.com/ArnasDon/wacrm/issues/136), fixed in
  [#143](https://github.com/ArnasDon/wacrm/pull/143).

### Migration required

Apply against your Supabase project before deploying this version:

- `supabase/migrations/013_whatsapp_config_phone_number_id_unique.sql`
  — adds `UNIQUE(phone_number_id)` to `whatsapp_config`. **Fails
  loudly with a copy-pasteable resolution hint** if duplicate rows
  already exist; auto-deduping would destroy encrypted tokens, so
  the operator picks which row keeps the number. To check first:

  ```sql
  SELECT phone_number_id, array_agg(user_id) AS owners, count(*) AS n
  FROM whatsapp_config
  GROUP BY phone_number_id
  HAVING count(*) > 1;
  ```

  If that returns rows, `DELETE` the duplicate row(s) you want to
  drop, then re-run the migration.

### Note on multi-user setups

wacrm is intentionally **single-tenant per WhatsApp number**. RLS on
`conversations`/`messages` is `auth.uid() = user_id`, so a second
user physically cannot read messages routed to a different owner —
two users sharing one number was never supported. If you need
multiple humans handling the same inbox, run them under one shared
account.

## [0.2.0] — 2026-05-22

The **Flows** release. Adds a no-code, branching, button-driven WhatsApp
conversation engine that runs alongside Automations. Also ships a
5-theme color picker in Settings and opens Flows to all users.

### Added

#### Flows — branching chatbot conversations

- **Module + schema.** New `flows`, `flow_nodes`, `flow_runs`,
  `flow_run_events` tables with partial unique indexes that enforce
  one active run per contact. Widened `messages.content_type` CHECK
  to accept `'interactive'`; added `interactive_reply_id` column so
  the inbox can render button/list taps.
  ([#112](https://github.com/ArnasDon/wacrm/pull/112))
- **Runner engine.** `dispatchInboundToFlows` parses every inbound
  webhook, decides whether the message is a reply on an active run
  or a fresh trigger, advances the state machine, and reports back
  to the webhook so consumed messages don't also fire automations.
  Idempotent on Meta's `message_id`.
  ([#114](https://github.com/ArnasDon/wacrm/pull/114))
- **No-code builder UI** at `/flows`. Linear-list editor with
  per-node config forms, live validator, draft/active/archived
  status, and a 5-route REST API (`GET/POST /api/flows`,
  `GET/PUT/DELETE /api/flows/[id]`, `POST /api/flows/[id]/activate`,
  `GET /api/flows/[id]/runs`, `GET /api/flows/templates`).
  ([#115](https://github.com/ArnasDon/wacrm/pull/115))
- **Templates + v1.5 node types.** Three starter templates
  (Welcome menu, FAQ bot, Lead capture) cloneable from the New-flow
  dialog. Three new node types: `collect_input` (capture customer
  text into a variable), `condition` (branch on var / tag / contact
  field), `set_tag` (add or remove a tag). `{{vars.X}}` interpolation
  in send_message + collect_input prompts. Per-flow run-history
  viewer at `/flows/[id]/runs`.
  ([#117](https://github.com/ArnasDon/wacrm/pull/117))
- **Stale-run sweep cron** at `GET /api/flows/cron` — marks runs
  past their configured timeout (default 24h) as `timed_out` so
  abandoned conversations free up the contact for new triggers.
  Reuses `AUTOMATION_CRON_SECRET`.
  ([#114](https://github.com/ArnasDon/wacrm/pull/114))

#### Color themes

- **5 color themes** (Violet default, Emerald, Cobalt, Amber, Rose)
  selectable from a new **Appearance** tab in Settings. CSS variables
  scoped under `html[data-theme="..."]`, applied at runtime via
  `dataset.theme`, persisted to `localStorage`. Inline boot script in
  `layout.tsx` replays the choice before first paint so there's no
  flash of the default.
  ([#132](https://github.com/ArnasDon/wacrm/pull/132))
- **Theme tokenization sweep** — every previously hard-coded
  `violet-*` Tailwind class replaced with `primary` tokens across
  ~49 files. Picking a non-violet theme now themes the whole app,
  not just the chrome.
  ([#133](https://github.com/ArnasDon/wacrm/pull/133))

### Changed

#### Flows — soft-GA

- **Flows is now available to every authenticated user.** The
  per-account beta gate is gone; the sidebar entry + page header
  carry a small "Beta" chip as the only remaining signal.
  ([#134](https://github.com/ArnasDon/wacrm/pull/134))
- **Editor UX**:
  - Internal `node_key` + per-button/row `reply_id` identifiers
    hidden behind a per-node "Show advanced" disclosure.
    ([#118](https://github.com/ArnasDon/wacrm/pull/118))
  - `send_list` nodes can have multiple sections.
    ([#119](https://github.com/ArnasDon/wacrm/pull/119))
  - Collapsed node cards show a 1-line content preview per node
    type (text excerpt, button titles, condition summary, etc.).
    ([#120](https://github.com/ArnasDon/wacrm/pull/120))
  - Validation issues are clickable: jump to + flash the offending
    node.
    ([#121](https://github.com/ArnasDon/wacrm/pull/121))
  - Unsaved-changes "● Edited" indicator + `beforeunload` reload
    guard.
    ([#122](https://github.com/ArnasDon/wacrm/pull/122))
  - New-flow dialog actually widens to fit the 3 template cards
    (was capped at 384px by a baked-in `sm:max-w-sm` from shadcn).
    ([#129](https://github.com/ArnasDon/wacrm/pull/129),
    [#131](https://github.com/ArnasDon/wacrm/pull/131))
  - Validation panel pinned to the viewport bottom so
    activate-readiness follows the user as they scroll through nodes.
    ([#130](https://github.com/ArnasDon/wacrm/pull/130))

#### Engine reliability

- **Atomic `execution_count` increment** via SECURITY DEFINER RPC —
  prevents lost counts when two webhooks start runs concurrently.
  Mirrors the automations engine pattern.
  ([#124](https://github.com/ArnasDon/wacrm/pull/124))
- **Preload all flow_nodes once per dispatch** — one SELECT per
  inbound instead of one per advance-loop iteration. A 5-node
  auto-advance chain now costs 1 round trip, not 5.
  ([#125](https://github.com/ArnasDon/wacrm/pull/125))
- **Wasted re-read dropped** after reprompt reset; `loadActiveRun`
  switched to defensive `.limit(1)` so a migration glitch producing
  duplicates can't crash dispatch.
  ([#126](https://github.com/ArnasDon/wacrm/pull/126))

### Security

- **PII redacted from `reply_received` event payload** — customer
  text is no longer persisted to `flow_run_events.payload`; only
  the length is. A `collect_input` prompt asking "what's your card
  number?" used to leave the PAN sitting in the events table.
  ([#123](https://github.com/ArnasDon/wacrm/pull/123))
- **Constant-time cron-secret compare** on `/api/flows/cron`
  (`crypto.timingSafeEqual`) to close a theoretical
  timing-side-channel on the `x-cron-secret` header check.
  ([#127](https://github.com/ArnasDon/wacrm/pull/127))

### Fixed

- **`/flows` no longer spuriously redirects to `/dashboard`** when
  navigating in. Root cause: `useAuth` flipped `loading: false`
  before the profile fetch resolved. `use-auth` now exposes a
  separate `profileLoading` boolean.
  ([#128](https://github.com/ArnasDon/wacrm/pull/128))

### Migration required

Apply, in order, against your Supabase project:

1. `supabase/migrations/010_flows.sql` — Flows core tables, indexes,
   RLS policies, and the `messages` schema widening.
2. `supabase/migrations/011_profile_beta_features.sql` — adds the
   `profiles.beta_features` column. Surviving for future betas;
   Flows no longer reads it.
3. `supabase/migrations/012_flows_increment_counter.sql` — atomic
   counter RPC. Without this the engine still runs but
   `flows.execution_count` is racy.

Each migration is idempotent — safe to re-run if you're not sure
whether you applied a previous one.

### Removed

- **`src/lib/flows/feature-flag.ts`** + its tests. Flows is open to
  all users; the `profiles.beta_features` column itself survives
  for future beta gates.
  ([#134](https://github.com/ArnasDon/wacrm/pull/134))

---

## [0.1.1] — 2026-05-19

### Added

- Chat actions in the inbox: emoji reactions, reply-with-quote, and
  copy-text on individual messages. Hover on desktop, long-press on
  touch. Outbound reactions and replies forward to WhatsApp via the
  Cloud API; inbound reactions and swipe-replies from customers
  arrive through the webhook and appear in real time.

### Migration required

- Apply `supabase/migrations/009_message_actions.sql` to your
  Supabase project. It adds `messages.reply_to_message_id` and the
  new `message_reactions` table (with RLS and realtime). The
  migration is idempotent — safe to re-run.

### Changed

- The webhook no longer stores inbound customer reactions as fake
  text messages. They are written to `message_reactions` instead,
  so any custom queries that counted reactions as messages will
  need updating.

---

## [0.1.0]

Initial template release. Core CRM: inbox, contacts, pipelines,
broadcasts, automations (with a Wait-step cron drain), WhatsApp
Cloud API integration, Supabase auth + RLS.
