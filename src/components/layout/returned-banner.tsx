'use client';

import { useTranslations } from 'next-intl';

import type { ReturnedBannerData } from '@/lib/staff-alerts/returned';

import { useCaseBanner } from './use-case-banner';

/**
 * A person's own cases in Returned to RO (migration 444), and for a team
 * leader those of people who have left (446), which wait for them to act:
 * an admin's words, or the built-in ones.
 */
export function ReturnedBanner() {
  const t = useTranslations('CaseBanner.returned');
  return useCaseBanner<ReturnedBannerData>(
    'returned_cases_banner',
    t('title'),
    ({ text, cases }) => {
      const count = t('count', { n: cases.length });
      return text ? text.replaceAll('{count}', count) : t('text', { count });
    }
  );
}
