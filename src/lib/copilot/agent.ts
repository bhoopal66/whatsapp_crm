/**
 * The app's side of the Copilot conversation: every call to the agent is
 * made here, on the server, with a token minted for the caller. The
 * browser only ever holds a sealed session handle (token.ts), never a
 * token or the agent's address.
 */
import type { CopilotConfig } from './config';
import { signCopilotToken } from './token';

export interface CopilotCaller {
  workspaceId: string;
  userId: string;
  role: 'owner' | 'admin';
}

const SESSION_PATH = '/eve/v1/session';

/** How long a send may wait for the agent to accept a message. */
export const COPILOT_SEND_TIMEOUT_MS = 30_000;

function headers(cfg: CopilotConfig, who: CopilotCaller, json: boolean) {
  const h = new Headers({
    authorization: `Bearer ${signCopilotToken({ ...cfg, ...who })}`,
  });
  if (json) h.set('content-type', 'application/json');
  return h;
}

/**
 * Sends a person's message: a new session when `sessionId` is null, else
 * the next turn of that one. Returns the session id, or null when the
 * agent refused or could not be reached.
 */
export async function sendCopilotMessage(
  cfg: CopilotConfig,
  who: CopilotCaller,
  sessionId: string | null,
  message: string,
  fetcher: typeof fetch = fetch
): Promise<{ sessionId: string } | { status: number }> {
  const path = sessionId
    ? `${SESSION_PATH}/${encodeURIComponent(sessionId)}`
    : SESSION_PATH;
  let res: Response;
  try {
    res = await fetcher(`${cfg.agentUrl}${path}`, {
      method: 'POST',
      headers: headers(cfg, who, true),
      body: JSON.stringify({ message }),
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(COPILOT_SEND_TIMEOUT_MS),
    });
  } catch (err) {
    return {
      status: err instanceof Error && err.name === 'TimeoutError' ? 504 : 502,
    };
  }
  if (!res.ok) return { status: res.status };
  const body = (await res.json().catch(() => null)) as {
    ok?: unknown;
    sessionId?: unknown;
  } | null;
  if (body?.ok !== true || typeof body.sessionId !== 'string')
    return { status: 502 };
  return { sessionId: body.sessionId };
}

/** Opens the session's NDJSON stream from `startIndex`. */
export async function openCopilotStream(
  cfg: CopilotConfig,
  who: CopilotCaller,
  sessionId: string,
  startIndex: number,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch
): Promise<Response | { status: number }> {
  const url = new URL(
    `${SESSION_PATH}/${encodeURIComponent(sessionId)}/stream`,
    cfg.agentUrl
  );
  if (startIndex > 0) url.searchParams.set('startIndex', String(startIndex));
  try {
    const res = await fetcher(url, {
      headers: headers(cfg, who, false),
      redirect: 'error',
      cache: 'no-store',
      signal,
    });
    return res.ok && res.body ? res : { status: res.status || 502 };
  } catch {
    return { status: 502 };
  }
}
