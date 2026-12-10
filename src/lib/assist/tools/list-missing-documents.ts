import { canReadCase } from '@/lib/cases/access';
import { CaseStore } from '@/lib/cases/store';
import { CaseToolsStore } from '@/lib/cases/tools';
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

/** A case's required documents and which are still missing. */
export function listMissingDocumentsTool(deps: ReadToolDeps): ToolHandler {
  return async (rawArgs, ctx) => {
    assertCaller(ctx, deps);
    const args = argObject(rawArgs);
    onlyKeys(args, ['caseId']);
    if (!isUuid(args.caseId))
      throw new ToolArgError('caseId must be a case id');
    const caseId = args.caseId;

    // The tenancy rule of lib/cases/http.ts: the case's account against the
    // caller's ACTIVE account first, then their live role on it. Anything
    // short of that reads as "not found".
    const store = new CaseStore(deps.admin);
    const c = await store.get(caseId);
    if (!c || c.accountId !== deps.accountId)
      throw new ToolArgError('case not found');
    const role = await store.role(caseId, deps.userId);
    if (role === null || !canReadCase(role))
      throw new ToolArgError('case not found');

    const list = await new CaseToolsStore(deps.admin).checklist(caseId);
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
