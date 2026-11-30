'use client';

import { useTranslations } from 'next-intl';

import { caseRefStatus } from '@/lib/cases/ref-number';
import { cn } from '@/lib/utils';

/**
 * A case's number (migration 356) as a small tag: NEW-YY-NNNNN in the
 * info colour while it has no submission, SUB-YY-NNNNN in the success
 * colour once submitted. The prefix carries the meaning; the colour and
 * the title only repeat it. Renders nothing for a case without one.
 */
export function CaseRefTag({
  refNumber,
  className,
}: {
  refNumber: string | null | undefined;
  className?: string;
}) {
  const t = useTranslations('Cases.refNumber');
  const status = caseRefStatus(refNumber);
  if (!refNumber || !status) return null;
  return (
    <span
      title={t(status === 'submitted' ? 'submittedTitle' : 'newTitle')}
      className={cn(
        'me-1.5 inline-flex items-center rounded px-1 py-px font-mono text-[11px] leading-4 font-semibold',
        status === 'submitted'
          ? 'bg-success-soft text-success'
          : 'bg-info-soft text-info',
        className
      )}
    >
      {refNumber}
    </span>
  );
}
