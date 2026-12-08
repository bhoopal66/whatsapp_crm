import { cn } from '@/lib/utils';

/**
 * A comparison bar: its length is a value against the largest of a list,
 * not a share of a whole, so it has no track to fill (a full track reads
 * as "full"). Decorative: the amount is always written beside it.
 */
export function MagnitudeBar({
  pct,
  className,
}: {
  /** 0 to 100, relative to the largest value in the list. */
  pct: number;
  className?: string;
}) {
  const value = Math.min(100, Math.max(0, pct));
  return (
    <div aria-hidden className={cn('h-2 w-full', className)}>
      <div
        data-slot="magnitude-bar"
        className="bg-chart-1 h-full rounded-full"
        style={{ width: `${value}%` }}
      />
    </div>
  );
}
