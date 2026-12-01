// ============================================================
// GET /api/v1/templates — the workspace's message templates (scope:
// templates:read), one per name and language, sendable ones first.
// `?all=true` also lists those the Meta number cannot send now, with
// the reason; `?language=` and `?name=` narrow the list. Not paginated:
// a workspace holds tens of templates (capped at 500 rows read).
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import {
  TEMPLATE_COLUMNS,
  listTemplates,
  type TemplateRow,
} from '@/lib/api/v1/templates';

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'templates:read');
    const url = new URL(request.url);
    const all = url.searchParams.get('all') === 'true';
    const language = url.searchParams.get('language');
    const name = url.searchParams.get('name');
    if (language && !/^[a-zA-Z_]{2,10}$/.test(language))
      return fail(
        'bad_request',
        "'language' must be a code such as en_US",
        400
      );

    let query = ctx.supabase
      .from('message_templates')
      .select(TEMPLATE_COLUMNS)
      .eq('account_id', ctx.accountId)
      .order('name', { ascending: true })
      .limit(500);
    if (language) query = query.eq('language', language);
    if (name) query = query.eq('name', name);

    const { data, error } = await query;
    if (error) {
      console.error('[api/v1/templates] list error:', error.code);
      return fail('internal', 'Failed to list templates', 500);
    }
    return ok(listTemplates((data ?? []) as TemplateRow[], !all));
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
