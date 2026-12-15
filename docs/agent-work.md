# Agent work

Agents can propose changes on a case for a person to approve. They
propose three things only: **move a case to another stage**, **add an
internal note to a case** and **create an internal case task**. Nothing
is sent to a customer, and nothing runs without a person.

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

All three leave alone a closed case and a case with a withdrawal under
way, and keep at most 3 open proposals per case each. The two task
agents skip a task the case already has open (its own task of the same
title, or the desk's document task for the same document), never
propose the same task twice for the same finding or timer window (even
after a rejection), and give a case with no live agent or coordinator
no proposal. Each agent has a
switch on the **Case agents** card of Settings → AI → Agent tools
(Superadmins and admins); all start on.

## Operating notes

- Migration 428 must be applied before the build that ships these
  screens, 431 before the build that runs the case agents, and 433 and
  434 before the build that runs the bank pack agent (re-applying 431
  later needs 433 again after it). Without 434 no case agent can
  propose anything, and an approved task or build fails.
- A run that breaks unexpectedly after it started (the server was
  restarted during it, say) stays **Running** and is never run again;
  check the case and, if needed, make the change by hand. While it stays
  so, the agent does not propose that same action on the case again.
- When an approved action could not be done, its row says why in words
  (the case changed, a required document has no passed file, a form in a
  document could not be read, and so on).
- Rules for developers: `docs/agents/agent-work.md`.
