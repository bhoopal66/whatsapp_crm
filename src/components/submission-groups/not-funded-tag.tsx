'use client';

import { useTranslations } from 'next-intl';

import { cn } from '@/lib/utils';

/**
 * The "Not funded" tag (2026-12-12): approved by the bank, waiting for
 * Funded or Unfunded. The caller decides when it shows (`notFundedTag`
 * for a submission group, `caseNotFunded` for a case).
 */
export function NotFundedTag({ className }: { className?: string }) {
  const t = useTranslations('SubmissionGroups');
  return (
    <span
      className={cn(
        'bg-warning-soft text-warning inline-flex shrink-0 items-center rounded-full font-medium',
        className
      )}
      title={t('notFundedTitle')}
    >
      {t('notFunded')}
    </span>
  );
}
