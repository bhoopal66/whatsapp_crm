import { getLocale, getTranslations } from 'next-intl/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { buildCsv, csvFileName, csvResponse } from '@/lib/csv/build';
import { agentResultsCsvRows } from '@/lib/reports/agent-results';
import { loadAgentResultsReport } from '@/lib/reports/agent-results-server';

/**
 * GET /api/reports/agent-results/export?<same parameters as the report>
 *   → text/csv attachment
 *
 * The same table as the page (agentResultsCsvRows). Owners and admins
 * only. Cells are quoted and formula-neutralised by lib/csv/build.ts.
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('admin');
    const loaded = await loadAgentResultsReport(
      supabase,
      accountId,
      new URL(request.url).searchParams
    );
    if (!loaded.ok) return loaded.response;

    const locale = await getLocale();
    const t = await getTranslations({ locale, namespace: 'AgentResults' });
    const tRoles = await getTranslations({
      locale,
      namespace: 'Settings.roles',
    });
    const { header, rows } = agentResultsCsvRows(loaded.report, {
      person: t('columns.person'),
      role: t('csv.role'),
      submitted: t('columns.submitted'),
      approved: t('columns.approved'),
      declined: t('columns.declined'),
      unfunded: t('columns.unfunded'),
      approvalRate: t('columns.approvalRate'),
      approvedAmount: t('columns.approvedAmount'),
      expectedCommission: t('columns.expectedCommission'),
      messagesSent: t('columns.messagesSent'),
      callsMade: t('columns.callsMade'),
      busyNoResults: t('busyBadge'),
      total: t('total'),
      yes: t('csv.yes'),
      roleLabel: (role) => (tRoles.has(role) ? tRoles(role) : role),
    });
    return csvResponse(
      buildCsv(header, rows),
      csvFileName(`agent-results-${loaded.range.preset}`)
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
