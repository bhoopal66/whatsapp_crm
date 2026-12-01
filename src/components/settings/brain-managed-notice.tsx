'use client';

import { BrainCircuit } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { anyManaged } from '@/lib/brain-sync/managed';
import type { ManagedSection } from '@/lib/brain-sync/types';

/** One info line when the brain manages any of the settings below it. */
export function BrainManagedNotice({
  sections,
  managed,
}: {
  sections: readonly ManagedSection[];
  managed: readonly ManagedSection[];
}) {
  const t = useTranslations('AiBrain');
  if (!anyManaged(sections, managed)) return null;
  return (
    <p className="bg-info-soft text-info flex items-center gap-2 rounded-md px-3 py-2 text-xs">
      <BrainCircuit className="size-3.5 shrink-0" aria-hidden />
      {t('managedNotice')}
    </p>
  );
}
