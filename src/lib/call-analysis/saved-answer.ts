// What the call analysis panel shows after asking for a call's saved
// report. A 'none' answer (or any failure) is no report: it must clear
// whatever the panel held for the previous call, not leave it standing.

import type { CallAnalysisView } from './view';

export function savedAnalysisFrom(
  ok: boolean,
  data: { status?: string; analysis?: CallAnalysisView }
): CallAnalysisView | null {
  return ok && data.status === 'done' && data.analysis ? data.analysis : null;
}
