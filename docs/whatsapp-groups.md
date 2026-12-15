# WhatsApp groups

The **Groups** screen (`/groups`) lets staff create and work WhatsApp
groups from a connected number. It is the operator and user contract for
migration 114 (`lib/groups/*`).

## Which numbers

Groups run on a **Whapi** number or a **company OpenWA** number (migration
208), and, read + reply only, on a **personal OpenWA** number (a staff
member's own phone, 388; see below). Not on the Meta Cloud API number: Meta only lets a group invite people by
link, so its groups are the separate deal-room feature (see
`meta-cloud-api.md`). The number has to be connected and, for most
actions, an admin of the group.

### On an OpenWA number

What OpenWA can do depends on the gateway's engine, which is one setting
for the whole gateway:

- **Creating a group** works only on the Baileys engine. On
  whatsapp-web.js (the default) the gateway refuses it, and the app says
  so: create the group on a Whapi number instead. Changing the engine
  moves every OpenWA number, personal ones included, and they usually
  need their QR code scanned again.
- **Everything else works on either engine:** chat in the group, add and
  remove people, promote and demote admins, change the name, description,
  picture and settings, share or reset the invite link, join requests.
- **Groups the number is already in** (or is added to from a phone)
  appear after **Sync**: OpenWA does not announce a new group to the app.
- **Settings:** OpenWA has no "approve new participants" switch; changing
  it on an OpenWA group is refused.
- **Admin changes** made by someone else on WhatsApp are not reported by
  OpenWA, so the member list catches up on **Refresh** or **Sync**.
  Joins, leaves, join requests and name/description changes arrive live.
- **Attachments** people send in an OpenWA group show as their caption
  and type; the file itself is not copied into the app yet.

### Groups on personal numbers

A staff member's personal OpenWA number (190) brings the groups that
phone is already in (migrations 388, 389):

- **Who sees them:** the number's owner, the owner's team leader(s), and
  owners/admins, the rule the number's one-to-one chats follow (191).
  Being a group's creator or manager grants nothing on a personal group.
- **Read + reply only.** The same people may send. Adding or removing
  people, the invite link, the picture, managers, join requests, the name
  and description, leaving and deleting are refused (HTTP 409
  `personal_group_read_only`); the screen hides them and says
  "Personal number group: manage it on the phone." Each such group shows
  a **Personal** badge in the list and its header.
- **History:** a one-time import of each group's text history, up to
  2,000 messages per group; files sent before the import show as a
  placeholder.
- **Creating** a group on a personal number stays impossible.
- A group keeps its owner (`whatsapp_groups.personal_owner_id`) for
  good, even if the number is removed; with the owner's login gone it is
  left to owners/admins.

## Who can do what

- **See:** owners and admins see every group; other people see the
  groups they created or manage; team leaders also see their team's.
- **Add people:** anyone at agent level or above who can see the group
  (so a team leader can add to their team's groups too). Viewers can't.
  Our number must still be an admin of the group on WhatsApp.
- **Manage** (remove people, promote and demote, invites, settings, join
  requests) and chat in it: owners, admins, and agents or team leaders
  who created the group or are its managers. Being made a manager is
  the permission for that group: it works even when the group's number
  is allocated to other people (migration 218). Allocation still
  decides who chats one-to-one from the number and who creates groups
  on it. Viewers never manage, even when listed as managers.
- **Managers:** the Managers tab lists them. Only an owner, an admin or
  the creator can change the set; the creator always stays a manager.
- **Managers and their numbers are linked both ways.** Making someone a
  manager adds their saved WhatsApp number (the coordinator number in
  Settings) to the group; removing them as a manager removes that
  number. Someone with no saved number just sends from the app. This
  needs our number to be a group admin that has not left; otherwise the
  manager change is still saved and the screen says why the number was
  not changed. WhatsApp may refuse to add a number (privacy settings):
  share the invite link from the Invite tab. Our own number is never
  added or removed. The reverse direction (a saved number that joins
  the group becomes a manager) is a database trigger, migration 219.
- **Create:** agents and up, from a number they are allowed to use.

## What the screen does

Create a group (name, description, picture, first members, co-managers),
chat in it, add and remove people, promote and demote admins, change the
group's settings, share the invite link, and approve or reject join
requests. **Refresh** re-reads the group from WhatsApp.

- **Picture:** JPEG or PNG, up to 2 MB.
- **Chat:** at most 20 sends a minute per group, failures included.
  The composer works like the inbox's: photos, videos and documents
  (with a caption), voice notes, and quick replies. An attachment is
  uploaded to the `chat-media` bucket under `account-<id>/groups/`
  (never `staged/`, so the unsent-attachment sweep leaves it alone) and
  posted as `{ media: { kind, url, path, caption?, filename?,
  mimeType? } }`. The server accepts only an upload of the caller's own
  workspace in that folder and rebuilds the link on the app's public
  storage address, so the gateway is never handed another host. A voice
  note is stored as `audio`, with no caption. Templates, interactive
  messages, AI drafts and quoted replies stay inbox-only.
- **Join requests:** appear on the Requests tab when the group needs
  admin approval. Each new request rings a bell for the group's managers
  and admins; the bell opens the tab.

### Adding people who opted out

Creating a group or adding members skips anyone who opted out or is
marked do-not-contact, and lists them as left out. An owner or admin
sees **Add anyway** under that list (after creating a group, or in the
Add members dialog) and can add those people regardless. Anyone else
cannot: the server answers 403 `not_allowed`. The create step itself
still skips them. Each override is logged on the server with a count
only, no names or numbers.

### Deleting a group

An owner or admin can delete any group on the Groups page, permanently:
**Delete group** at the bottom of the group's info panel or in its ⋮
menu, or **Delete all left groups** above the list while the Left filter
is on.

- **Still in the group:** your number leaves it on WhatsApp first, and
  members see that. If the leave fails (a disconnected number, WhatsApp
  not answering), nothing is deleted and the reason is shown. If WhatsApp
  says the group is already gone, the delete carries on only once the
  number answers a health check as connected, because a wrong token gets
  the same answer. One call handles at most 10 such groups.
- **Already left:** nothing happens on WhatsApp.
- Either way the group, its members list, managers, invite link and saved
  messages are removed from the CRM. This cannot be undone: a record of
  the deleted group is kept per number, so neither Sync nor a webhook
  brings it back, even if someone adds the number to it again.
- A **submission group** cannot be deleted here. The option is hidden and
  the server refuses it.

**Sync skips submission groups.** It lists every group on the number, so
it used to copy them onto this page. A copy made before this change
stays, is not marked left by Sync and has no leave or delete option. The
server refuses both, so a bookmark or an old bell can't take the number
out of a live submission group.

## Funded or unfunded

The list is in two sections, as tabs. **Funded or unfunded** holds the
groups with a customer whose case the bank approved and which still waits
for Funded or Unfunded; **Work groups** holds all the others. A group moves
there by itself and comes back by itself when the case ends. Nobody moves
one by hand, and nothing is stored on the group.

- **How it is known:** a work group has no case of its own, so the link is
  the customer's phone number among the group's members. A number saved
  without its country code counts as a UAE one. A customer whose number
  WhatsApp hides in the group, or who is in it with another number than the
  one on the case, is not found.
- **Whose cases count:** only the ones you can see on the Submission
  groups page, agents and up. So a group can be in this section for an
  admin and under Work groups for someone who has no access to the case.
- The tab's number follows the search and the filters, which work inside
  the open section. Such a group also carries the **Not funded** tag.
- A green dot on the tab, while Work groups is open, says a group in it has
  messages you have not read (the sidebar's rule, below).
- A group opened from a link or a notification is shown in its section.

## Submission groups are on their own page

Since 2026-11-29 this page lists work groups only. A submission group (one
per case) is on the **Submission groups** page, and an old link to
`/groups/submission/<id>` still opens it. A copy an older Sync made of one
does not show here either. The sidebar counts are separate.

## Unread groups

The sidebar's **Groups** item shows how many groups have something new
for you (migration 146). Each person has their own read marker per
group; opening a group moves yours to now, and so does a message that
arrives while you have it open. Someone else reading a group does not
clear it for you.

The count is the groups you can see in the active workspace, minus
groups the number has left, that hold an **inbound** message that
arrived after your marker. Our own sends never count. A group you have
never opened counts only for an inbound message that arrived in the
**last 7 days**, so older history does not light up the day this ships
or the day you join. The count refreshes every minute, and at once when
you open a group.

"Arrived" is when the CRM received the message
(`whatsapp_group_messages.received_at`), not the time WhatsApp says it
was sent (`created_at`, which the chat shows). A message sent before you
opened the group but delivered after it (the phone was offline, the
gateway was catching up) still counts, and a sender whose clock runs
ahead does not re-light a group you just opened. Messages stored before
migration 146 count as arriving when they were sent.

## Group wall

**Group wall** (`/group-wall`, under Conversations) shows up to 8 groups
side by side, each with its latest 30 messages, live. It is read-only:
reading here never marks a group read (only opening it does), and
replying means opening the group. The chosen groups are kept in the
address (`?ids=`) and, per person and workspace, in the browser
(`group-wall:v1:<account>:<user>`); messages are never stored. **Files
only** narrows every column to files; **Refresh all** reloads them. Who
sees which group is the groups screen's rule.

A group linked to a bank for the case desk (`docs/case-desk.md`, "WhatsApp
groups linked to a bank") gets more:

- **Header.** The bank and its desk code; "Primary: <name> - Second:
  <name>", or *No coordinator*; chips *Filed today N* (the bank's files
  filed today, Dubai day, any channel) and *To sort N* (its sorting
  queue). The queue chip turns red as "To sort N - oldest 2 h 10" once
  the oldest file has waited 2 hours (the desk's second and lead
  alerts); a bank with neither coordinator gets a red *No coordinator*
  chip. The figures refresh with the column and every minute while the
  page is visible.
- **File tags.** Each file a staff member posted carries what became of
  it, as words on a coloured tag: *Filed - <case> - <document type>*,
  *New case <case> - code <caption code>*, *To sort - <reason>*,
  *Duplicate - already on the case*, *Could not file - <reason>*, or
  *Not filed* (sender's number is not a staff number; file not copied,
  turn on media copy for the number; file type not accepted). The tag
  reads the desk upload's state now, so a queued file a coordinator
  filed later shows *Filed* with its case. Text messages and files in an
  unlinked group carry no tag. A new file's tag appears a few seconds
  after the file. When the desk answered in the group, the file reads
  *wacrm replied* (the reply itself is in the log as our message).
- **Footer.** *Open <bank> sorting queue (N)*, a link to the desk's
  sorting queue tab, while files wait; otherwise *All sorted*. An
  unlinked group says *Not linked to a bank*; team leaders and up get
  **Link to a bank** there, and **Link settings** on a linked group (see
  "Link settings" in `docs/case-desk.md`).

## Anti-ban pacing

WhatsApp restricts numbers that add people in bulk. Adds are therefore
paced: **5 people per call, a 3 second pause between calls, at most 50
people per operation**. Anyone WhatsApp refuses to add directly (privacy
settings) gets the group's **invite link** sent to them 1:1 instead,
paced the same way. A failure that would repeat for everyone (number
disconnected, billing, not a group admin) stops the run on the first one.

## Consent

A contact who opted out is never added and never sent an invite link;
they are reported in the result instead. A group member who leaves does
not change their opt-out.

## What stays out of the CRM's other engines

A group's messages live in the group's own log. They never reach the
inbox, flows, automations, journeys, the AI or outbound webhooks, and
they do not count as customer conversations.

## Telling senders apart

Every sender in a group chat has a colour of their own, on the name and on
a stripe down the bubble's outer edge: each staff member who sends from the
CRM, and each phone number. In a WhatsApp group that includes the group's
own number, when someone sends from the phone. A hidden number (`@lid`)
counts as a number of its own. Automatic messages, and a message nothing
identifies, stay grey.

There are ten colours, and no two senders on screen share one until a chat
has more than ten. A person's colour comes from their id, so they usually
have the same one in every chat. It moves only to settle a clash with
someone else in that chat, and the same people always settle it the same
way, whoever wrote first. Only the messages on screen count: someone coming
into them or dropping out of them, for example when older messages are
loaded, can change the colour of a sender they clash with and, rarely, of
someone that sender then displaces. The colours are worked out in the
browser (`lib/groups/sender-colors.ts`): nothing is stored.

## Limits

Only the group's number sends; staff cannot send as themselves. A number that left or was removed shows the group as
read-only.
