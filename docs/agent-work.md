# Agent work

Agents can propose changes on a case for a person to approve. In this
release they propose two things only: **move a case to another stage**
and **add an internal note to a case**. Nothing is sent to a customer,
and nothing runs without a person.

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

## Operating notes

- Migration 428 must be applied before the build that ships these
  screens.
- A run that breaks unexpectedly after it started stays **Running** and
  is never run again; check the case and, if needed, make the change by
  hand.
- Rules for developers: `docs/agents/agent-work.md`.
