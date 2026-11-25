/**
 * Shares one tick of work between workspaces: a queue every account feeds
 * is never just "the oldest rows", or one account's backlog is all of them.
 */

/** Rows one tick takes (and one page reads). */
export const FAIR_PAGE = 50;
/** Pages read to find the accounts behind a backlog. */
const FAIR_MAX_PAGES = 10;

/**
 * Due rows in the order to work them: one row of each account per round,
 * oldest first inside an account, until `FAIR_PAGE` are taken or nobody has
 * any left. The first round is always whole. `page` reads the `FAIR_PAGE` oldest due
 * rows of accounts not in `excluded`; it is asked again, without the
 * accounts already seen, while a page comes back full.
 */
export async function fairDueRows<T extends { account_id: string }>(
  page: (excluded: string[]) => Promise<T[]>
): Promise<T[]> {
  const byAccount = new Map<string, T[]>();
  for (let i = 0; i < FAIR_MAX_PAGES; i++) {
    const rows = await page([...byAccount.keys()]);
    const seen = byAccount.size;
    for (const row of rows) {
      const own = byAccount.get(row.account_id);
      if (own) own.push(row);
      else byAccount.set(row.account_id, [row]);
    }
    if (rows.length < FAIR_PAGE || byAccount.size === seen) break;
  }
  const lists = [...byAccount.values()];
  const out: T[] = lists.map((own) => own[0]);
  for (let round = 1; round < FAIR_PAGE; round++)
    for (const own of lists)
      if (own[round] && out.length < FAIR_PAGE) out.push(own[round]);
  return out;
}
