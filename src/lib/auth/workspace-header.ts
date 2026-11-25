import {
  WORKSPACE_CHANGED_CODE,
  WORKSPACE_CHANGED_STATUS,
} from './workspace-changed';

/**
 * The workspace a screen shows, sent with every change it asks for.
 *
 * Which workspace is active is a flag in the database, not per tab: a
 * person who switched on another device still has this screen open, and
 * what it saves (an AI key, a WhatsApp token, retention days) would land
 * in the other workspace. The server compares (`getCurrentAccount`) and
 * answers 412 instead. Reads need no check: they show the active
 * workspace, whatever the screen thinks.
 */
export const WORKSPACE_HEADER = 'x-workspace';

/** About the person, or the way out of the mismatch itself. */
const EXEMPT = /^\/api\/(workspaces\/switch|auth|push|csp-report)(\/|$)/;

/** True for a same-origin change under /api that belongs to a workspace. */
export function carriesWorkspace(
  url: string,
  method: string,
  origin: string
): boolean {
  if (/^(GET|HEAD|OPTIONS)$/i.test(method)) return false;
  let target: URL;
  try {
    target = new URL(url, origin);
  } catch {
    return false;
  }
  return (
    target.origin === origin &&
    target.pathname.startsWith('/api/') &&
    !EXEMPT.test(target.pathname)
  );
}

type Fetch = typeof globalThis.fetch;

/**
 * `fetch` that names the shown workspace on such requests. The answer
 * that it is another one now is told to `onChanged` and still given to
 * the caller, as any refused request.
 */
export function fetchWithWorkspace(
  original: Fetch,
  shown: () => string | null,
  origin: string,
  onChanged: () => void = () => {}
): Fetch {
  return async (input, init) => {
    const accountId = shown();
    if (!accountId) return original(input, init);
    const request =
      typeof Request !== 'undefined' && input instanceof Request ? input : null;
    const url = request ? request.url : String(input);
    const method = init?.method ?? request?.method ?? 'GET';
    if (!carriesWorkspace(url, method, origin)) return original(input, init);
    const headers = new Headers(init?.headers ?? request?.headers);
    if (!headers.has(WORKSPACE_HEADER))
      headers.set(WORKSPACE_HEADER, accountId);
    const answer = await original(input, { ...init, headers });
    if (answer.status === WORKSPACE_CHANGED_STATUS) {
      // A copy: the caller reads the body itself.
      void answer
        .clone()
        .json()
        .then((body: { code?: unknown } | null) => {
          if (body?.code === WORKSPACE_CHANGED_CODE) onChanged();
        })
        .catch(() => {});
    }
    return answer;
  };
}

/** Installs it on the window; the answer takes it off again. */
export function installWorkspaceHeader(
  shown: () => string | null,
  onChanged?: () => void
): () => void {
  const original = window.fetch;
  if (typeof original !== 'function') return () => {};
  const wrapped = fetchWithWorkspace(
    original.bind(window),
    shown,
    window.location.origin,
    onChanged
  );
  window.fetch = wrapped;
  return () => {
    // Somebody wrapped it since: theirs stays, ours answers null.
    if (window.fetch === wrapped) window.fetch = original;
  };
}
