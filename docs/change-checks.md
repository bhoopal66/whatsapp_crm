# Change checker

The change checker looks at changes people make to a case and, when one
breaks a rule, tells two people at once in the bell: the person who made
the change (the **maker**) and the person who checks their work (the
**checker**). It runs rule checks only: no AI, and no customer text is
stored in a finding or written in a bell (ids, document codes, stage
names and dates only).

## The checks (v1)

| Check                      | Fails when                                                                                                                                                                            | Maker                                                              |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `case_stage_docs_missing`  | A case is moved to **Approved** or **Funded** while a checklist document was still _requested_ or _rejected_ at that moment.                                                          | Who moved the case.                                                |
| `case_final_open_tasks`    | A case is moved to a final stage (Funded, Unfunded, Declined, Withdrawn, Closed) while a task that existed then is _open_ or _blocked_. Approved is an open stage and is not checked. | Who moved the case.                                                |
| `case_file_wrong_contact`  | A customer document filed to a case belongs to a different customer than the case (both customers known).                                                                             | Who filed (registered) it.                                         |
| `case_file_expired_passed` | A case file passes although its expiry date is before the day it passed (Dubai time).                                                                                                 | Who classified it; for a file the intake classified, who filed it. |

A stage move made by no person (the Compass sync) has no maker: only the
checker is told.

"At that moment" is taken from records, not from the case as it is now.
For documents, each move to Approved or Funded records which checklist
documents were requested or rejected when it happened (a database
trigger, migration 427; codes only). A move made before 427 was applied
has no record: it counts a document only if its status was last set at
or before the move, so a document re-requested since is missed. For
tasks, the task status log gives each task's status at the move: a task
done then and reopened later is not counted.

## Who is told

The **checker** is the case's coordinator; if there is none, or the
coordinator made the change, the team leader of the case agent's team (of
the last one they had, once the agent has left); never the maker. A deactivated person or a bank guest is never told.
Each finding rings each person once. The bell opens the case.

## When it runs

The automations cron (`GET /api/automations/cron`) runs the checker every
5 minutes. Each run looks at the changes of the last 48 hours, so a
problem is usually told within minutes, and a cron that was down for up
to two days catches up. A change already found is never told again.

A finding stays **open** until its problem is gone (the document comes
in, the task is done, the file is moved or checked again); the next run
then marks it **resolved**. The maker, the checker, a Superadmin or an
admin can dismiss an open finding. The bell opens the case, and the
case's Overview tab shows its findings in a **Change checks** strip (only
when there is one): what was wrong, who made the change and when, and who
checks it, with **Dismiss** for the maker, the checker, a Superadmin or an
admin. Findings resolved or dismissed in the last 30 days are folded under
a toggle.

## Turning a check off

Every check starts on. A Superadmin or admin can turn a check off for
their workspace in Settings → Cases → Change checks (written through
`change_check_set`, migration 427). A check that is off is not run and its open findings are
left as they are.

## Setup

Apply `supabase/migrations/427_change_checks.sql`, then start the build.
Nothing else is needed: the cron that already runs the automations runs
the checker.
