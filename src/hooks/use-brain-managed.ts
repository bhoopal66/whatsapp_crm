'use client';

import { useCallback, useEffect, useState } from 'react';

import { parseManagedSections } from '@/lib/brain-sync/managed';
import type { ManagedSection } from '@/lib/brain-sync/types';

const NONE: ManagedSection[] = [];

/**
 * The sections the company brain manages in this workspace, read from
 * `GET /api/ai/brain` on mount and again on `refresh()` (the Brain tab
 * calls it after an apply, rollback or re-apply). `enabled` is the
 * caller's owner/admin check: the route refuses everyone else and is
 * heavy, so a non-admin sends no request and sees no notices. Empty
 * until answered, when the feature is off and on any error.
 */
export function useBrainManaged(enabled: boolean): {
  managed: ManagedSection[];
  refresh: () => void;
} {
  const [managed, setManaged] = useState<ManagedSection[]>(NONE);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch('/api/ai/brain', { cache: 'no-store' });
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
  }, [enabled, version]);
  const refresh = useCallback(() => setVersion((v) => v + 1), []);
  return { managed: enabled ? managed : NONE, refresh };
}
