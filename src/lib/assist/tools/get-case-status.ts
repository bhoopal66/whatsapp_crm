import { CaseInbox } from '@/lib/cases/inbox';
import type { ToolHandler } from '../router';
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
 * Where a customer's case stands: stage, bank, SLA, missing documents.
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

    // Postgres applies the caller's case role; we only narrow the page.
    const page = await new CaseInbox(deps.admin).list(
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
