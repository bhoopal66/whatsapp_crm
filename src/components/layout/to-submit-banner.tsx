'use client';

import { useTranslations } from 'next-intl';

import type { ToSubmitBannerData } from '@/lib/staff-alerts/to-submit';

import { useCaseBanner } from './use-case-banner';

/**
 * Cases that stay in To submit (migration 438): a coordinator sees their
 * banks' cases, an owner or admin the ones that have waited longest.
 */
export function ToSubmitBanner() {
  const t = useTranslations('CaseBanner.toSubmit');
  return useCaseBanner<ToSubmitBannerData>(
    'to_submit_banner',
    t('title'),
    ({ admin, over, cases }) =>
      t(admin ? 'admin' : 'coordinator', { n: cases.length, over })
  );
}
