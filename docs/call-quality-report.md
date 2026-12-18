# Call quality report

Reports → Call quality (`/reports/call-quality`) adds up the saved call
analyses (see _Call analysis_ in `call-transcripts.md`) per person, so a
leader can see who handles calls well, who needs coaching and whether it
is getting better, without opening every call. It is read-only; nothing
on it sends or changes anything.

The figures come from one database function, `call_quality_report`
(migration 459), so the page and its CSV export always agree. Apply 459
before deploying the build; without it the page says the report needs
migration 459 (the API answers 503).

## Who can open it

Owners and admins of the active workspace. The page is guarded on the
server, the API routes call `requireRole('admin')`, and the function
itself refuses anyone else (`NOT_ALLOWED`).

## What is counted

A call counts for the person it is credited to (the call's person, as in
the Call report), by **when the call took place**, in the chosen period
(start included, end excluded). Calls with no person are left out, and
viewers and bank guests never appear.

| Column                      | Shows                                                                                                                                                   |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Analysed of transcribed** | Calls with a saved analysis, of the calls with a finished transcript, and the share.                                                                    |
| **Average score**           | The mean coaching score (out of 10, one decimal) over the analysed calls that have one, and how many. A voicemail or garbled call has no score.         |
| **Change**                  | The average against the period of the same length just before. Under half a point either way reads as steady.                                           |
| **Scores**                  | How many scores were 1–5, 6–7 and 8–10 (the analysis's scale: 6–7 is polite and clear with the basics; 8 and up also found the need and agreed a step). |
| **Customer mood**           | The share of analysed calls where the customer's overall mood was positive, and negative.                                                               |
| **Highly engaged**          | The share of analysed calls where the customer's engagement was high.                                                                                   |

**Needs coaching** marks an average under 6 over at least 3 scored
calls. People are listed lowest average first, people without a score
last. The totals row is over every listed call: its average is the mean
of all scored calls, not of the people's averages.

## What it does not read

Only the numeric score and two fixed words of each analysis (the mood and
the engagement level) are read. No text the customer said and no
coaching advice leaves the table, so opening the report reads no
transcript and writes no call access log row. A score is a machine's view
of one call: use the report to choose which calls to listen to together,
not as a verdict.
