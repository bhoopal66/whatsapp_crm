import { CaseHttpError, loadCaseForCaller } from '@/lib/cases/http';
import { caseStore, caseToolsStore } from '@/lib/cases/server';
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

/** A case's required documents and which are still missing. */
export function listMissingDocumentsTool(deps: ReadToolDeps): ToolHandler {
  return async (rawArgs, ctx) => {
    assertCaller(ctx, deps);
    const args = argObject(rawArgs);
    onlyKeys(args, ['caseId']);
    if (!isUuid(args.caseId))
      throw new ToolArgError('caseId must be a case id');
    const caseId = args.caseId;

    // The case routes' own check (the case Assistant's too): the case's
    // account against the caller's ACTIVE account first, then their live
    // case role. Anything short of that is the routes' 404: "not found".
    let c;
    try {
      ({ case: c } = await loadCaseForCaller(
        { accountId: deps.accountId, userId: deps.userId },
        caseId,
        caseStore(deps.accountId)
      ));
    } catch (err) {
      if (err instanceof CaseHttpError && err.status === 404)
        throw new ToolArgError('case not found');
      throw err;
    }

    const list = await caseToolsStore().checklist(c.id);
    return asData({
      caseId,
      stage: c.stage,
      // No bank or product on the case means no checklist, not "nothing missing".
      hasChecklist: list.items.length > 0,
      required: list.items.length,
      received: list.items.filter((i) => i.status === 'received').length,
      missing: list.items
        .filter((i) => i.status !== 'received')
        .map((i) => ({
          document: i.label,
          status: i.status ?? 'not received',
        })),
    });
  };
}
