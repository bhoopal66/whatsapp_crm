# Submissions report

Reports → Submissions (`/reports/submissions`) shows where every
submitted case stands in the submission tracker (Compass), how long bank
approval takes, and which cases are stuck with which coordinator. It is
read-only; nothing on it sends or changes anything.

What the coordinators answered the reminders belongs on it too, but the
reminders are a feature of their own that is not in the CRM yet: until
their questions exist (`reminders_installed`), the page leaves out the two
reminder columns, the latest reminder of a stuck case and the list of
replies.

The numbers come from one database function, `submission_dashboard`
(migration 445). Apply 445 before deploying the build; without it the
page says the report needs migration 445 (the API answers 503).

## Who can open it

Owners and admins of the active workspace. The page is guarded on the
server, the API route calls `requireRole('admin')`, and the function
itself refuses anyone else (`NOT_ALLOWED`).

## What is counted

| Figure                     | Means                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Open case**              | A case with a submission group that is not closed (Approved is open until Funded or Unfunded). Leads are left out.                                                                                                                                                                                                                                              |
| **Status**                 | The tracker's own word for the case, as Compass last sent it. Before Compass sends one, the case's CRM stage stands in, marked as such.                                                                                                                                                                                                                         |
| **Days in status**         | From the tracker's last status change (`submission_status_at`), else from when the group was opened: the same rule as the To submit alerts (438). The tracker sending the same status in another spelling starts the count again, as it does there.                                                                                                             |
| **Stuck**                  | An open case that has sat in one status for at least the chosen number of days (3, 5, 7, 14 or 30; 7 by default).                                                                                                                                                                                                                                               |
| **Approved in period**     | The first time the tracker said Approved for the case (`approved_at`, 422), else the case's first move into the stage Approved or Funded, falls in the period.                                                                                                                                                                                                  |
| **Submission to approval** | Approval minus the moment the case first left To Submit. Known only for cases whose log (below) begins in To Submit: one that was past it when 445 was applied is never measured, also when it goes back and leaves again. The tile says how many cases it measured.                                                                                            |
| **Opening to approval**    | Approval minus when the case got its submission group in the CRM (`cases.submitted_at`). Covers every approval; it includes the time spent in To Submit. A case the tracker had opened before that day (those brought over when Compass was linked, in late October 2026) counts only from it, so the approvals of the first weeks look shorter than they were. |
| **To Submit wait**         | For cases that left To Submit in the period: how long they had been in To Submit.                                                                                                                                                                                                                                                                               |
| **Reminders**              | The coordinator reminders' questions ("why not submitted", bank feedback). Unanswered ones are counted now; replies are those answered in the period.                                                                                                                                                                                                           |
| **Change in days**         | The approval-weighted average days to approval of the later weeks shown, minus that of the earlier weeks. Negative means faster.                                                                                                                                                                                                                                |

Amounts are shown only when the tracker sends any; Compass sends none.

Weeks start on Monday in the workspace's time zone (the one saved in
Team activity settings, else the viewer's, else UTC), as on the other
reports.

## The status log

The CRM used to keep only a submission group's current tracker status.
445 adds `submission_status_log`: one row each time the status changes
(compared case-insensitively, `_` read as a space, so a change of
spelling is not a change), at the status's own time. When 445 is applied
each group gets one seeded row with the status it has then. One that is in
To Submit on that day may have left it before and come back, which the CRM
cannot know: it is measured from its next exit. Nobody reads the table
directly; only the report function does.

The log never stands in the tracker's way: a change it cannot write is
saved all the same, with a warning in the database's log.

The list of stuck cases holds the 200 longest, and says so when there are
more.
