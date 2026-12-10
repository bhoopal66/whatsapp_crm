/**
 * The assistant panel's pure side: the message list, the history sent
 * with each question, the POST to /api/assist/chat and the plain-English
 * reason for a failure. No React and no I/O of its own (fetch is passed
 * in), so it is tested in node.
 */

export const ASK_MAX_CHARS = 2_000;
export const HISTORY_MAX_TURNS = 10;

export interface PanelMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  /** Tool names the answer looked at (assistant messages only). */
  looked?: string[];
  /** The answer stopped at a safety limit. */
  limited?: boolean;
  /** A failed question: `text` holds the question so Retry can resend it. */
  failed?: FailureKey;
}

export type FailureKey =
  'notSetUp' | 'privacy' | 'noAccess' | 'signedOut' | 'busy' | 'unavailable';

/** Which message key explains a failed request. */
export function failureKey(status: number, code?: string | null): FailureKey {
  if (code === 'ai_not_configured') return 'notSetUp';
  if (status === 451) return 'privacy';
  if (status === 401) return 'signedOut';
  if (status === 403) return 'noAccess';
  if (status === 429 || code === 'rate_limited') return 'busy';
  return 'unavailable';
}

export class AssistantRequestError extends Error {
  override readonly name = 'AssistantRequestError';
  constructor(readonly key: FailureKey) {
    super(key);
  }
}

/** The earlier turns the route accepts: text only, newest last, capped. */
export function buildHistory(
  messages: readonly PanelMessage[]
): { role: 'user' | 'assistant'; text: string }[] {
  return messages
    .filter((m) => !m.failed && m.text.trim() !== '')
    .slice(-HISTORY_MAX_TURNS)
    .map((m) => ({ role: m.role, text: m.text.slice(0, ASK_MAX_CHARS) }));
}

/** The question as it will be sent, or null when there is nothing to send. */
export function cleanQuestion(raw: string): string | null {
  const q = raw.trim();
  return q === '' ? null : q.slice(0, ASK_MAX_CHARS);
}

export interface AssistantAnswer {
  answer: string;
  limited: boolean;
  looked: string[];
}

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

/** Ask one question. Throws AssistantRequestError with a message key. */
export async function askAssistant(
  fetchImpl: Fetch,
  question: string,
  history: ReturnType<typeof buildHistory>
): Promise<AssistantAnswer> {
  let res: Response;
  try {
    res = await fetchImpl('/api/assist/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: question, history }),
    });
  } catch {
    throw new AssistantRequestError('unavailable');
  }
  const body = (await res.json().catch(() => null)) as {
    answer?: unknown;
    stoppedBy?: unknown;
    calls?: unknown;
    code?: unknown;
  } | null;
  if (!res.ok || typeof body?.answer !== 'string' || body.answer === '')
    throw new AssistantRequestError(
      failureKey(res.status, typeof body?.code === 'string' ? body.code : null)
    );
  const looked = Array.isArray(body.calls)
    ? [
        ...new Set(
          body.calls.flatMap((c: unknown) =>
            c &&
            typeof c === 'object' &&
            (c as { status?: unknown }).status === 'ok' &&
            typeof (c as { tool?: unknown }).tool === 'string'
              ? [(c as { tool: string }).tool]
              : []
          )
        ),
      ]
    : [];
  return { answer: body.answer, limited: body.stoppedBy !== 'answer', looked };
}

/** The tool names the panel can label; anything else is not shown. */
export const TOOL_LABEL_KEYS: Readonly<Record<string, string>> = {
  search_contacts: 'tools.search_contacts',
  get_contact: 'tools.get_contact',
  get_case_status: 'tools.get_case_status',
  list_missing_documents: 'tools.list_missing_documents',
  list_my_tasks: 'tools.list_my_tasks',
  get_chat_summary: 'tools.get_chat_summary',
  search_knowledge: 'tools.search_knowledge',
  search_notes: 'tools.search_notes',
};
