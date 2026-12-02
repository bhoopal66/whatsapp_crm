'use client';

import { useEffect, useState } from 'react';

import { parseJudgeResponse, type JudgeResult } from '@/lib/desk/judge-ui';

const NONE: JudgeResult = { status: 'none' };

/** Which route answers: a queue upload (247) or a tray document (250). */
export type JudgeSubjectKind = 'items' | 'tray';

/**
 * Jev's suggestions for one waiting item or tray document, asked once per
 * subject when it comes into focus (or into view). Any failure, a 501
 * (not configured), a 404, or an off, shadow or unavailable answer is
 * "show nothing": suggestions never block sorting.
 */
export function useJudgeSuggestions(
  id: string | null,
  kind: JudgeSubjectKind = 'items'
): JudgeResult {
  const key = id ? `${kind}:${id}` : null;
  const [state, setState] = useState<{ key: string | null; r: JudgeResult }>({
    key: null,
    r: NONE,
  });
  useEffect(() => {
    if (!id || !key) return;
    let live = true;
    void (async () => {
      let r: JudgeResult = NONE;
      try {
        const res = await fetch(`/api/desk/judge/${kind}/${id}`, {
          method: 'POST',
          cache: 'no-store',
        });
        if (res.ok) r = parseJudgeResponse(await res.json());
      } catch {
        /* suggestions are best-effort */
      }
      if (live) setState({ key, r });
    })();
    return () => {
      live = false;
    };
  }, [id, kind, key]);
  // An answer for another item is never shown.
  return state.key === key ? state.r : NONE;
}
