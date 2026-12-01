'use client';

import { useEffect, useState } from 'react';

import { parseManagedSections } from '@/lib/brain-sync/managed';
import type { ManagedSection } from '@/lib/brain-sync/types';

/**
 * The sections the company brain manages in this workspace, read once
 * from `GET /api/ai/brain` on mount. Empty until answered, when the
 * feature is off, for a non-admin (403) and on any error.
 */
export function useBrainManaged(): ManagedSection[] {
  const [managed, setManaged] = useState<ManagedSection[]>([]);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch('/api/ai/brain');
        if (!res.ok) return;
        const next = parseManagedSections(await res.json());
        if (!cancelled) setManaged(next);
      } catch {
        // A cosmetic hint only: no notice on failure.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  return managed;
}
