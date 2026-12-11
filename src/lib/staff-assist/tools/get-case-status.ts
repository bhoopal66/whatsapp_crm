import { caseInbox } from '@/lib/cases/server';
import type { ToolHandler } from '@/lib/assist/router';
import {
  argObject,
  asData,
  assertCaller,
  isUuid,
  onlyKeys,
  ToolArgError,
  type ReadToolDeps,
} from './common';

/** The inbox page size; cases past it are not searched. */
export const CASE_SEARCH_WINDOW = 200;
export const CASE_RESULT_MAX = 5;

/**
 * Where a customer's case stands (a case the caller's case role does not
 * show is simply not in the page, so it reads as no match): stage, bank, SLA, missing documents.
 * Look up by contactId, caseId or submissionRef (exactly one).
 */
export function getCaseStatusTool(deps: ReadToolDeps): ToolHandler {
  return async (rawArgs, ctx) => {
    assertCaller(ctx, deps);
    const args = argObject(rawArgs);
    onlyKeys(args, ['contactId', 'caseId', 'submissionRef']);
    const given = ['contactId', 'caseId', 'submissionRef'].filter(
      (k) => args[k] !== undefined
    );
    if (given.length !== 1)
      throw new ToolArgError(
        'give exactly one of contactId, caseId or submissionRef'
      );
    const key = given[0];
    const value = args[key];
    if (key !== 'submissionRef' && !isUuid(value))
      throw new ToolArgError(`${key} must be an id`);
    if (
      key === 'submissionRef' &&
      (typeof value !== 'string' || value.trim() === '' || value.length > 40)
    )
      throw new ToolArgError('submissionRef must be 1-40 characters');
    const wanted = String(value).trim().toLowerCase();

    // The case inbox screen's own read (GET /api/cases): `case_inbox` with
    // the caller as the actor and their ACTIVE account; Postgres applies
    // the caller's case role, we only narrow the page.
    const page = await caseInbox().list(
      deps.userId,
      deps.accountId,
      { includeClosed: true, snoozed: 'all' },
      { limit: CASE_SEARCH_WINDOW }
    );
    const hits = page.rows.filter((r) =>
      key === 'contactId'
        ? r.contactId?.toLowerCase() === wanted
        : key === 'caseId'
          ? r.caseId.toLowerCase() === wanted
          : r.submissionRef?.toLowerCase() === wanted
    );
    return asData({
      cases: hits.slice(0, CASE_RESULT_MAX).map((r) => ({
        caseId: r.caseId,
        customer: r.contactName,
        bank: r.bankName ?? r.bankCode,
        product: r.product,
        stage: r.stage,
        isLead: r.isLead,
        closed: r.closedAt !== null,
        priority: r.priority,
        slaState: r.slaState,
        slaOverdueMinutes: r.overdueRank.slaOverdueMinutes,
        overdueTasks: r.overdueRank.overdueTasks,
        documentsMissing: r.documentsMissing,
        bankQueryOpen: r.bankQueryOpen,
        customerWaiting: r.customerWaiting,
        lastActivityAt: r.lastActivityAt.toISOString(),
      })),
      matched: hits.length,
      // False: the caller has more cases than the window, so "no match"
      // does not prove there is none.
      complete: page.nextCursor === null,
    });
  };
}
