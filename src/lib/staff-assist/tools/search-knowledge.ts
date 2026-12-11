import type { ToolHandler } from '@/lib/assist/router';
import {
  argObject,
  asData,
  assertCaller,
  cleanText,
  onlyKeys,
  ToolArgError,
  type ReadToolDeps,
} from './common';

export const KNOWLEDGE_MAX = 5;

/**
 * Admin-APPROVED answers only (`kb_entries.status = 'approved'`, 081),
 * read through the caller's RLS client (members read the table). Every
 * audience, `internal_staff` included: the person asking is staff.
 * Drafts and to-confirm rows never come back.
 */
export function searchKnowledgeTool(deps: ReadToolDeps): ToolHandler {
  return async (rawArgs, ctx) => {
    assertCaller(ctx, deps);
    const args = argObject(rawArgs);
    onlyKeys(args, ['query']);
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (query.length < 2 || query.length > 200)
      throw new ToolArgError('query must be 2-200 characters');

    const { data, error } = await deps.rls
      .from('kb_entries')
      .select('ref, audience, category, question, answer_en')
      .eq('account_id', deps.accountId)
      .eq('status', 'approved')
      .textSearch('search', query, { config: 'simple', type: 'websearch' })
      .limit(KNOWLEDGE_MAX);
    if (error) throw new Error(`kb_entries: ${error.code}`);

    return asData({
      answers: ((data ?? []) as Record<string, unknown>[]).map((r) => ({
        ref: typeof r.ref === 'string' ? r.ref : null,
        audience: typeof r.audience === 'string' ? r.audience : null,
        category: typeof r.category === 'string' ? r.category : null,
        question: cleanText(r.question, 200),
        answer: cleanText(r.answer_en, 800),
      })),
    });
  };
}
