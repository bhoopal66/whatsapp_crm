// ============================================================
// The browser's side of the case Assistant's text tasks (brief, ask),
// shared by the Assistant sheet and the Overview tab's brief card.
// ============================================================

/** Which message a failed request shows (ChatAssist.errors.* or CaseAssist.errors.notFound). */
export type CaseAssistErrorKey =
  'off' | 'noAi' | 'notFound' | 'busy' | 'failed';

export function caseAssistErrorKey(
  status: number,
  code: unknown
): CaseAssistErrorKey {
  if (code === 'chat_assist_off') return 'off';
  if (code === 'ai_not_configured') return 'noAi';
  if (status === 404) return 'notFound';
  if (status === 429) return 'busy';
  return 'failed';
}

export type CaseTextResult =
  { ok: true; text: string } | { ok: false; error: CaseAssistErrorKey };

/** Asks the case Assistant for its brief (or an answer) as text. */
export async function requestCaseText(
  caseId: string,
  body: { task: 'brief' } | { task: 'ask'; question: string },
  locale: string,
  fetcher: typeof fetch = fetch
): Promise<CaseTextResult> {
  try {
    const res = await fetcher(
      `/api/assist/case/${encodeURIComponent(caseId)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, locale }),
      }
    );
    const data = (await res.json().catch(() => ({}))) as {
      text?: unknown;
      code?: unknown;
    };
    if (!res.ok)
      return { ok: false, error: caseAssistErrorKey(res.status, data.code) };
    const text = typeof data.text === 'string' ? data.text.trim() : '';
    return text ? { ok: true, text } : { ok: false, error: 'failed' };
  } catch {
    return { ok: false, error: 'failed' };
  }
}
