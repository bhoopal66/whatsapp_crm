import { useTranslations } from 'next-intl';

import { cn } from '@/lib/utils';

/** The last line of a list of people: how many are not named (namedPeople). */
export function OtherPeople({
  count,
  className,
}: {
  count: number;
  className?: string;
}) {
  const t = useTranslations('Chat');
  if (count === 0) return null;
  return (
    <li className={cn('text-muted-foreground text-sm', className)}>
      {t('otherPeople', { count })}
    </li>
  );
}
