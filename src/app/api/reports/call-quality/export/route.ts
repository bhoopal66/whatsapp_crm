import { getLocale, getTranslations } from 'next-intl/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { buildCsv, csvFileName, csvResponse } from '@/lib/csv/build';
import { callQualityCsvRows } from '@/lib/reports/call-quality';
import { loadCallQualityReport } from '@/lib/reports/call-quality-server';

/**
 * GET /api/reports/call-quality/export?<same parameters as the report>
 *   → text/csv attachment
 *
 * The same figures as the page (callQualityCsvRows). Owners and admins
 * only. Cells are quoted and formula-neutralised by lib/csv/build.ts.
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('admin');
    const loaded = await loadCallQualityReport(
      supabase,
      accountId,
      new URL(request.url).searchParams
    );
    if (!loaded.ok) return loaded.response;

    const locale = await getLocale();
    const t = await getTranslations({ locale, namespace: 'CallQuality' });
    const tRoles = await getTranslations({
      locale,
      namespace: 'Settings.roles',
    });
    const { header, rows } = callQualityCsvRows(loaded.report, {
      person: t('columns.person'),
      role: t('csv.role'),
      transcribed: t('columns.transcribed'),
      analysed: t('columns.analysed'),
      scored: t('csv.scored'),
      avgScore: t('columns.avgScore'),
      prevAvgScore: t('csv.prevAvgScore'),
      change: t('columns.trend'),
      low: t('csv.low'),
      mid: t('csv.mid'),
      high: t('csv.high'),
      positive: t('mood.positive'),
      neutral: t('mood.neutral'),
      negative: t('mood.negative'),
      mixed: t('mood.mixed'),
      engaged: t('columns.engaged'),
      needsCoaching: t('coachingBadge'),
      total: t('total'),
      yes: t('csv.yes'),
      roleLabel: (role) => (tRoles.has(role) ? tRoles(role) : role),
    });
    return csvResponse(
      buildCsv(header, rows),
      csvFileName(`call-quality-${loaded.range.preset}`)
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
