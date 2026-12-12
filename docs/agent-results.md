# Agent results report

Reports → Agent results (`/reports/agent-results`) shows, for each
person, what they **achieved** in a period first and how **busy** they
were only beside it. It is read-only; nothing on it sends or changes
anything.

The figures come from one database function, `agent_results_report`
(migration 419), so the page and its CSV export always agree. Apply 411
and 419 before deploying the build; without 419 the page says the report
needs migration 419 (the API answers 503).

## Who can open it

Owners and admins of the active workspace. The page is guarded on the
server, the API routes call `requireRole('admin')`, and the function
itself refuses anyone else (`NOT_ALLOWED`). Team leaders, agents,
viewers and bank guests cannot open it.

## Who is listed

Every active owner, admin, team leader and agent of the workspace, plus
anyone credited with an outcome in the period even if they have since
been deactivated. Viewers and bank guests never appear, even when
credited: the outcomes of someone since changed to viewer are left out
of the rows and so of the totals, which are the sum of the rows (the
funnel report still counts them). Rows are ordered by approved amount,
then funded cases, then name.

## Outcomes (the main columns)

A case is credited to **the agent on the case** (`cases.agent_id`) as it
stands when the report is opened. The period is the chosen days in the
workspace's time zone, start included, end excluded.

| Column                        | Counts                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Submitted**                 | Cases whose **first** move out of the pre-submission stages happened in the period. This is narrower than the funnel report, which also counts a case that has a submission group or an outcome; a case closed straight from review is approved or declined here but not submitted. A case is counted once, at that first move; one first submitted earlier never counts again. |
| **Funded**                    | Cases whose bank approval Compass has confirmed as Funded in the period (the win). A case still waiting for funding is not counted; a case approved before 2026-12-12 counts as Funded. Internally the `approved` key.                                                                                                                                                          |
| **Declined**                  | Cases that closed with the outcome Declined in the period.                                                                                                                                                                                                                                                                                                                      |
| **Unfunded**                  | Cases that closed Unfunded in the period (approved by the bank, then lost). Its own figure, never part of Declined.                                                                                                                                                                                                                                                             |
| **Funded rate**               | Funded ÷ (funded + declined + unfunded). Not shown when all three are 0.                                                                                                                                                                                                                                                                                                        |
| **Funded amount (AED)**       | The financing amount of those Funded cases.                                                                                                                                                                                                                                                                                                                                     |
| **Expected commission (AED)** | Each Funded case's amount × its bank's commission rate (Settings → Cases), rounded per case to 2 decimals, as on the funnel report. Revenue, not profit.                                                                                                                                                                                                                        |

## Activity (context only)

Shown muted, to the right, to explain an outcome, never to rank people.

- **Messages sent**: messages a person typed and sent from a company
  number in the period. Bot, automation and API sends, failed sends and
  personal-number chats are left out.
- **Calls made**: outbound phone-system calls the person placed in the
  period.

A column whose figures are all missing is hidden.

## Busy, no results

A row is flagged **Busy, no results** when the person's activity
(messages sent + calls made) is at or above the median of everyone with
any activity, is above 0, and they have **nothing submitted and nothing
funded** in the period. It is a prompt to look closer, not a verdict:
a new agent, or one working long cases, can be flagged in a short
period. No one is flagged when there are no activity figures.

## CSV export

"Download CSV" exports the table as shown, with the same period: one row
per person (with role and the flag as Yes or blank) and a Total row.
Every cell is quoted, and a cell that a spreadsheet would read as a
formula is prefixed with an apostrophe. The export
(`GET /api/reports/agent-results/export`) has the same access rule as
the page.

## Limits

A period may be at most **400 days** long; the function refuses a longer
or reversed one (`BAD_RANGE`).
