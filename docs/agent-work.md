# Agent work

Agents can propose changes on a case for a person to approve. They
propose three things only: **move a case to another stage**, **add an
internal note to a case** and **create an internal case task**. Nothing
is sent to a customer, and nothing runs without a person. Two agents
add one more each: **build the case file** (bank pack) and, on a deal
room rather than a case, **summarise the room into its Team notes**
(deal room summaries, below; such a proposal goes to a manager of the
room).

## Who decides

A proposal goes to the case's agent; if the case has none (or that
person is deactivated), to its coordinator. Superadmins, admins and
anyone who can read the case can see it too. The assignee, a Superadmin
or admin, or a team leader who can read the case can approve or reject
it. A proposal not decided within 7 days expires (the automations cron
sweeps every 5 minutes).

## The Agent work screen

**Agent work** in the sidebar (agents and up). **For me** lists what is
waiting for you; team leaders and up also get **My team**. Each row
shows the agent, a link to the case, the action in words, the agent's
reason and the time left. Proposals decided or expired in the last 7
days stay listed below the open ones.

- **Approve** runs the action at once, as you, through the same safety
  check as the case Assistant (the change is made by you; the change
  checker treats you as its maker). The result shows under the row.
- If the safety check stops it before anything ran (for example the
  rate limit), it stays **Approved**. A proposal runs at most once: two
  clicks or two open tabs never run it twice.
- If the case changed meanwhile (it moved stage, closed) the run is
  marked **Failed** with a short code, and nothing changed.
- **Reject** drops it. To change what an agent proposed, reject it; an
  approval never takes new values.

## Agent tools (Settings → AI → Agent tools)

Superadmins and admins set, per tool and per workspace, how far it is
trusted:

| Level              | Meaning                                                                 |
| ------------------ | ----------------------------------------------------------------------- |
| _Suggest only_     | Shown only. There is no Approve button; make the change by hand.        |
| _Ask every time_   | The default. A person approves the exact action.                        |
| _Do it and report_ | Stored, but for now it works as _Ask every time_: nothing runs unasked. |

Lowering a tool is always allowed. _Do it and report_ needs a track
record for that tool in this workspace: at least 20 proposals decided in
the last 90 days, at least 95% of them approved (an approved run that
then failed still counts as approved). Tools that send or are dangerous
(sending messages, deleting or exporting contacts, changing roles,
ending groups) can never be set to it. The page shows each tool's
decided count, approval rate and why _Do it and report_ is not
available.

## Case agents

Three rule-based agents (no AI) run every 5 minutes from the automations
cron and only propose: two propose internal case tasks, one a case file
build:

- **Missing documents** (`missing_docs`): for each open change-check
  finding "stage reached with documents missing", one task per document
  still requested or rejected: "Collect <checklist label>".
- **SLA at risk** (`sla_risk`): for each running SLA timer with less than
  a quarter of its time left (and not yet out), one task "Act before the
  SLA is missed: <timer>", due when the timer is.
- **Bank pack** (`bank_pack`): for each open case in stage Review whose
  Ready check passes (every required document passed and valid for the
  bank's minimum; with the case file reviewer on, a person's sign-off)
  and that has no case file build yet, one "Build the case file"
  (`case_file_build`), for the case's coordinator while they still hold
  that bank, else the case's team leader. Approving builds the case
  file as the approver, exactly as _Assemble case file_ on the case page
  does: the required documents that passed their checks, as one PDF or
  as an index (the bank's file list decides), with the same rules on who
  (coordinator, team leader or admin) and when (File ready; not closed).
  The file is never sent anywhere. Proposed once per case until the case
  enters its stage again or a file passes; a ready case with nobody who
  could build it gets no proposal.

A fourth agent works on deal rooms, not cases:

- **Deal room summaries** (`deal_room_summary`): for each open deal
  room with at least 20 new group messages since its last summary (or
  since it opened), one "Summarise the deal room into Team notes"
  (`deal_room_summarise`) for a manager of the room (an admin of the
  room's chat, else the staff owner of its customer, if they can open
  the room); a room with neither gets no proposal. Approving makes the summary as the approver:
  the new messages are masked first (if that fails, nothing goes to the
  AI and nothing is posted), one AI call (AI usage mode
  `deal_room_summary`; AI must be on for the workspace), and the summary
  is posted only into the room's **Team notes**, which bank guests never
  read. Nothing is sent to the WhatsApp group, a guest or a customer. One
  summary reads the newest 200 messages; with more, its first line says
  how many it left out. A room is not proposed again while its proposal
  is open, nor for 24 hours after one was rejected, failed or expired.
  Erasing a customer empties the summaries of every room they are in,
  and every copy someone forwarded. Deleting one empties only those of
  the rooms opened for them: erase a person who was only a participant
  (a partner, say) before you delete them.

All three case agents leave alone a closed case and a case with a withdrawal under
way, and keep at most 3 open proposals per case each. The two task
agents skip a task the case already has open (its own task of the same
title, or the desk's document task for the same document), never
propose the same task twice for the same finding or timer window (even
after a rejection), and give a case with no live agent or coordinator
no proposal. Each agent, the deal room one too, has a switch on the
**Case agents** card of Settings → AI → Agent tools (Superadmins and
admins); all start on.

## Operating notes

- Migration 428 must be applied before the build that ships these
  screens, 431 before the build that runs the case agents, and 433 and
  434 before the build that runs the bank pack agent (re-applying 431
  later needs 433 again after it), and 436 before the build that runs
  the deal room summary agent (re-applying 431 or 433 later needs 436
  again after it; 436 refuses to apply while two open proposals of one
  action sit on the same record with no case: reject or expire one). Without 434 no case agent can
  propose anything, and an approved task or build fails.
- A run that breaks unexpectedly after it started (the server was
  restarted during it, say) shows **Running** for an hour and then
  **Failed**, "It was cut off part way". It is never run again by itself:
  look at the case or the deal room and, if needed, make the change by
  hand. The agent may then propose it again. This needs migration 437
  (re-applying 428 later needs 437 again after it).
- When an approved action could not be done, its row says why in words
  (the case changed, a required document has no passed file, a form in a
  document could not be read, and so on).
- Rules for developers: `docs/agents/agent-work.md`.
