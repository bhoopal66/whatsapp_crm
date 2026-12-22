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
  /** A write the assistant wants to make, waiting for this person. */
  pending?: PendingAction;
}

export interface PendingAction {
  id: string;
  /** The server's plain description of the action (tool, risk, arguments). */
  prompt: string;
  nonce: string;
  state: 'waiting' | 'working' | 'done' | 'cancelled' | 'failed';
  failure?: FailureKey;
}

export type FailureKey =
  | 'notSetUp'
  | 'privacy'
  | 'noAccess'
  | 'signedOut'
  | 'busy'
  | 'expired'
  | 'refused'
  | 'unavailable';

/** Which message key explains a failed request. */
export function failureKey(status: number, code?: string | null): FailureKey {
  if (code === 'ai_not_configured') return 'notSetUp';
  if (code === 'expired' || code === 'EXPIRED') return 'expired';
  if (status === 409) return 'refused';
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
  /** Set when the answer is a write waiting for confirmation. */
  pending?: { id: string; prompt: string; nonce: string };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The one-time code in the server's prompt: "Reply CONFIRM <20 hex> …". */
const NONCE = /CONFIRM ([0-9a-f]{20}) /;

/** The pending action in an answer body, or undefined when absent or malformed. */
export function parsePending(
  raw: unknown
): { id: string; prompt: string; nonce: string } | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const { id, prompt } = raw as { id?: unknown; prompt?: unknown };
  if (typeof id !== 'string' || !UUID.test(id) || typeof prompt !== 'string')
    return undefined;
  const nonce = NONCE.exec(prompt)?.[1];
  return nonce ? { id, prompt, nonce } : undefined;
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
    pending?: unknown;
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
  const pending = parsePending(body.pending);
  return {
    answer: body.answer,
    // Waiting for a confirmation is not a safety limit.
    limited: body.stoppedBy !== 'answer' && !pending,
    looked,
    ...(pending ? { pending } : {}),
  };
}

/** The tool names the panel can label; anything else is not shown. */
export const TOOL_LABEL_KEYS: Readonly<Record<string, string>> = {
  search_contacts: 'tools.search_contacts',
  get_contact: 'tools.get_contact',
  get_case_status: 'tools.get_case_status',
  add_contact_note: 'tools.add_contact_note',
  list_missing_documents: 'tools.list_missing_documents',
  list_my_tasks: 'tools.list_my_tasks',
  get_chat_summary: 'tools.get_chat_summary',
  search_knowledge: 'tools.search_knowledge',
  search_notes: 'tools.search_notes',
};

/**
 * The person's decision on a pending action, through their own session
 * (the human origin is minted server-side from it). True when it took.
 */
export async function decidePending(
  fetchImpl: Fetch,
  pending: { id: string; nonce: string },
  decision: 'confirm' | 'deny'
): Promise<void> {
  let res: Response;
  try {
    res = await fetchImpl(`/api/assist/pending/${pending.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision, nonce: pending.nonce }),
    });
  } catch {
    throw new AssistantRequestError('unavailable');
  }
  if (res.ok) return;
  const body = (await res.json().catch(() => null)) as {
    error?: unknown;
  } | null;
  throw new AssistantRequestError(
    body?.error === 'EXPIRED'
      ? 'expired'
      : res.status === 409
        ? 'refused'
        : failureKey(res.status)
  );
}

/** Run the call the person just confirmed (the server reads it from the pending row). */
export async function resumeAssistant(
  fetchImpl: Fetch,
  pendingId: string
): Promise<void> {
  let res: Response;
  try {
    res = await fetchImpl('/api/assist/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resume: { pendingId } }),
    });
  } catch {
    throw new AssistantRequestError('unavailable');
  }
  if (res.ok) return;
  const body = (await res.json().catch(() => null)) as {
    code?: unknown;
  } | null;
  throw new AssistantRequestError(
    failureKey(res.status, typeof body?.code === 'string' ? body.code : null)
  );
}
