'use client';

import { useEffect, useState } from 'react';

import { parseJudgeResponse, type JudgeResult } from '@/lib/desk/judge-ui';

const NONE: JudgeResult = { status: 'none' };

/**
 * Jev's suggestions for one waiting item, asked once per item when it comes
 * into focus. Any failure, a 501 (not configured), a 404, or an off, shadow
 * or unavailable answer is "show nothing": suggestions never block sorting.
 */
export function useJudgeSuggestions(itemId: string | null): JudgeResult {
  const [state, setState] = useState<{ id: string | null; r: JudgeResult }>({
    id: null,
    r: NONE,
  });
  useEffect(() => {
    if (!itemId) return;
    let live = true;
    void (async () => {
      let r: JudgeResult = NONE;
      try {
        const res = await fetch(`/api/desk/judge/items/${itemId}`, {
          method: 'POST',
          cache: 'no-store',
        });
        if (res.ok) r = parseJudgeResponse(await res.json());
      } catch {
        /* suggestions are best-effort */
      }
      if (live) setState({ id: itemId, r });
    })();
    return () => {
      live = false;
    };
  }, [itemId]);
  // An answer for another item is never shown.
  return state.id === itemId ? state.r : NONE;
}
