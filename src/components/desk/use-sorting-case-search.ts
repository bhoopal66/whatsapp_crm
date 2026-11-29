'use client';

import { useEffect, useState } from 'react';

import {
  MAX_COMPANIES,
  classifySearch,
  lookupToCandidate,
  overviewToCandidates,
} from '@/lib/desk/case-search';
import { normaliseCaseRef } from '@/lib/desk/case-ref';
import type { TrayCandidate } from '@/lib/desk/tray';

import { deskApi } from './desk-api';

export const SEARCH_DEBOUNCE_MS = 350;

export type CaseSearchState =
  | { status: 'idle' }
  | { status: 'short' }
  | { status: 'loading' }
  | { status: 'done'; results: TrayCandidate[] }
  | { status: 'error' };

/**
 * Search cases as the sorter types, after a pause: a case number or code
 * is one lookup; anything else is a customer-name search expanded to the
 * company's open cases they may write (the same calls the tray's "Find
 * case" makes, so access is the server's). Results carry company and
 * bank. Nothing is selected here.
 */
export function useSortingCaseSearch(raw: string): CaseSearchState {
  const q = raw.trim();
  const kind = classifySearch(q);
  const [done, setDone] = useState<{
    q: string;
    state: CaseSearchState;
  } | null>(null);

  useEffect(() => {
    if (q === '' || kind === 'short') return;
    let live = true;
    const timer = setTimeout(async () => {
      let found: TrayCandidate[] = [];
      let state: CaseSearchState;
      if (kind === 'ref') {
        const r = await deskApi.lookup(normaliseCaseRef(q));
        if (r.ok) {
          found = r.data ? [lookupToCandidate(r.data)] : [];
          state = { status: 'done', results: found };
        } else state = { status: 'error' };
      } else {
        const c = await deskApi.companies(q);
        if (!c.ok) state = { status: 'error' };
        else {
          const overviews = await Promise.all(
            c.data.slice(0, MAX_COMPANIES).map(async (co) => {
              const o = await deskApi.companyOverview(co.customerId);
              return o.ok ? overviewToCandidates(co, o.data) : [];
            })
          );
          state = { status: 'done', results: overviews.flat() };
        }
      }
      if (live) setDone({ q, state });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [q, kind]);

  if (q === '') return { status: 'idle' };
  if (kind === 'short') return { status: 'short' };
  return done && done.q === q ? done.state : { status: 'loading' };
}
