# Funnel report

Reports → Funnel (`/reports/funnel`) shows how the company chats that
started in a period moved through the sales pipeline: from a new chat
to a funded case. It is read-only; nothing on it sends or changes
anything.

The numbers come from one database function, `funnel_report`
(migration 254), so the page and its CSV export always agree. Apply
254 before deploying the build; without it the page says the report
needs migration 254 (the API answers 503).

## Who can open it

Owners and admins of the active workspace. The page is guarded on the
server, the API routes call `requireRole('admin')`, and the function
itself refuses anyone else (`NOT_ALLOWED`). Team leaders, agents,
viewers and bank guests cannot open it.

## The stages

The report follows a **cohort**: the company chats that started in the
chosen period, followed to wherever they have got by now. A chat that
started last month and was funded today counts in last month's
report, not this month's.

| Stage           | Counts a chat in the cohort when…                                                                                                                                                                                                                                                                                                |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **New chats**   | It is a company chat (not a personal number's chat) created in the period.                                                                                                                                                                                                                                                       |
| **Interested**  | Its main chat tag is the workspace's "Interested" tag now, or it ever arrived at that tag (see below), or its customer has a case (a case opens at Interested, so it implies it).                                                                                                                                                |
| **Case opened** | Its customer has a case (a lead or a submitted case) opened at or after the chat began.                                                                                                                                                                                                                                          |
| **Submitted**   | One of those cases left the pre-submission stages: it has a submission group, or it moved into a stage that is not pre-submission, Withdrawn or Closed, or it has an Approved, Funded, Declined or Unfunded outcome (a case the bank approved that is still waiting for funding counts here, as submitted, and goes no further). |
| **Funded**      | One of those cases is Funded: the bank approved it and Compass said it was funded. A case the bank has approved that is still waiting for funding is not counted as won. Cases approved before 2026-12-12 count as Funded.                                                                                                       |

Beside the funnel, not in it:

|               | Counts a chat in the cohort when…                                                                                            |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| **Declined**  | One of those cases has the outcome Declined.                                                                                 |
| **Unfunded**  | One of those cases was approved by the bank and then closed as Unfunded by Compass. Its own figure, never added to Declined. |
| **Withdrawn** | One of those cases has the outcome Withdrawn.                                                                                |

Rules that apply to every stage:

- **The "Interested" tag is found by name.** It is the workspace's main
  chat tag (not a sub-tag) named "Interested", in any letter case; if
  there are several, the first in the tag list. If there is none, the
  page says so, and only chats whose customer has a case count as
  interested.
- **Tag history.** When the chat tag log of migration 255
  (`chat_tag_history`) is installed, a chat that was tagged Interested
  at any time counts, even if it has since moved to another tag.
  Without 255, only the chat's current tag is read.
- **A customer counts once per stage**, however many cases they have:
  a stage counts chats, and a customer has one company chat.
- **Cases count only from the chat's start.** A case opened before the
  chat began belongs to an earlier conversation and is left out.
- **Conversion** on the page is shown two ways for each stage: as a
  percentage of the stage above it and as a percentage of new chats.
  When the stage it is divided by is 0, no rate is shown.

## Filters

All filters default to "All". Each narrows the cohort:

- **Period**: Today, Yesterday, Last 7 days, Last 30 days (the default)
  or Last 90 days. Days are calendar days in the workspace's time zone
  (the one saved in Team activity settings), else the viewer's, else
  UTC: the same rule as the Team activity page. The daily chart uses
  the same zone.
- **Lead source**: the customer's lead source (ad, web form, broadcast,
  added by hand, import, Compass, other), or "No source recorded".
- **Agent**: the person the chat is assigned to.
- **Number**: the company WhatsApp number the chat is on.
- **Bank**: applies to the **case stages only** (case opened,
  submitted, funded, declined, unfunded, withdrawn): a chat has no bank. With a
  bank chosen, New chats and Interested are unchanged (a case at any
  bank still counts as interest); only the case stages narrow to that
  bank.

## Funded amount

Beside the Funded count the report shows what those cases were worth:
the sum of the **financing amount (AED)** of the cohort's Funded
cases.

- **Each case once, per case not per customer.** A customer with two
  Funded cases adds both amounts, while the Funded stage still
  counts them as one chat.
- **Same cohort, same filters.** Only cases that count as Funded in
  the stage above are summed, so the period, lead source, agent and
  number filters narrow it, and the **bank filter applies** (only
  that bank's cases).
- **Cases without an amount** (the amount is empty or 0) add nothing
  and are counted separately: the page notes "N funded cases have no
  amount" under the total, so a low total is not read as a full one.
- **Where it shows.** The total beside the funnel, an "Funded amount
  (AED)" column in each breakdown table, and the bank table.
- **Needs migration 409.** Without it the report answers as before and
  the amount, the note and the column are hidden (the CSV columns are
  left empty).

## Expected commission

What Taamul expects to earn on the Funded cases of the cohort.

- **The rate.** One commission rate (a percentage) per bank, set by
  owners and admins in Settings -> Cases. A bank with no rate has none.
- **The sum.** Each Funded case's amount times its bank's rate,
  rounded per case to 2 decimals, then added up. The bank filter
  applies as for the funded amount.
- **No rate.** Funded cases with no bank, or at a bank with no rate,
  add nothing and are counted in a note ("N funded cases have no
  commission rate: no bank is set, or their bank has no rate"). Cases
  with no amount are counted only in the no-amount note.
- **A 0.00 that only means "no rate" is not shown.** While the
  expected commission is 0.00 and some funded case has no rate
  (before any rate is set, for instance), the figure and the column
  are hidden and the no-rate note says why. In a table, a row whose
  0.00 means the same shows a dash. A 0.00 with every case rated (a 0%
  rate) is shown.
- **Today's rate, for every period.** No history of rates is kept: the
  report applies each bank's current rate to every period, so changing
  a rate also changes the expected commission shown for past months.
- **Revenue, not profit.** No costs are subtracted.
- **Where it shows.** Beside the funded amount, and in an "Expected
  commission (AED)" column in each breakdown table and the bank table.
- **Needs migration 411.** Without it the figure, the note and the
  column are hidden.

## Breakdowns

Under the funnel, the same stages are split by lead source, by agent,
by number and by bank. The bank table shows the case stages only, and
a customer counts once per bank.

## CSV export

"Download CSV" exports the report as shown, with the same period and
filters, as one table: a Total row, two conversion rows (percentage of
the previous stage, percentage of new chats), then one row per lead
source, agent, number and bank. Bank rows leave New chats and
Interested empty. Two further columns, **Funded amount** and
**Funded without amount**, close every Total and breakdown row (empty
on the two percentage rows, and everywhere without migration 409).
Every cell is quoted, and a cell that a spreadsheet
would read as a formula is prefixed with an apostrophe.

The export (`GET /api/reports/funnel/export`) has the same access rule
and parameters as the page's data (`GET /api/reports/funnel`):
`range`, `lead_source`, `agent`, `bank`, `channel` and `tz`.

## Limits

- A period may be at most **400 days** long; the function refuses a
  longer one (`BAD_RANGE`). The page's presets stay well inside it.
- An unknown lead source is refused (`BAD_FILTER`); the API also
  refuses a malformed agent, number or bank code before asking the
  database.
