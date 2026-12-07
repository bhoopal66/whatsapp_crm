/**
 * The panel's side of a suggested action: what one click does. Pure apart
 * from the injected `fetch`, so the order is tested.
 *
 *   confirm  1. POST /api/assist/pending/[id] { decision: 'confirm', nonce }
 *               (the person's session confirms; the nonce came on the card)
 *            2. only if that succeeded: POST /api/assist/chat/[chat]/run
 *               { pendingId, tool, args } exactly as the card carried them
 *   dismiss  POST /api/assist/pending/[id] { decision: 'deny', nonce }:
 *            frees one of the person's five open pending slots.
 *
 * Nothing in the panel runs an action any other way.
 */
import type { ActionCard } from './router';

export type PendingCard = Extract<ActionCard, { status: 'pending' }>;

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export type CardOutcome =
  /** `result` is the run answer's `result` (the tool's own answer), if any. */
  | { ok: true; result?: unknown }
  /** `code` is the server's refusal (EXPIRED, NOT_FOUND, refused, …). */
  | { ok: false; step: 'confirm' | 'run'; code: string };

async function post(fetcher: Fetch, url: string, body: unknown) {
  try {
    const res = await fetcher(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const parsed: unknown = await res.json().catch(() => null);
    const data = (
      typeof parsed === 'object' && parsed !== null ? parsed : {}
    ) as {
      code?: unknown;
      error?: unknown;
    };
    const code =
      typeof data.code === 'string'
        ? data.code
        : typeof data.error === 'string'
          ? data.error
          : `http_${res.status}`;
    return { ok: res.ok, code, body: parsed };
  } catch {
    return { ok: false, code: 'network', body: null as unknown };
  }
}

/** What confirming needs from a card, whichever panel made it. */
export type ConfirmableCard = Pick<
  PendingCard,
  'pendingId' | 'nonce' | 'args'
> & { tool: string };

export function confirmCard(
  conversationId: string,
  card: PendingCard,
  fetcher: Fetch = fetch
): Promise<CardOutcome> {
  return confirmPendingAction(
    `/api/assist/chat/${encodeURIComponent(conversationId)}/run`,
    card,
    fetcher
  );
}

/**
 * Confirm, then run through `runUrl` (the panel's own run route: the
 * chat's, or the case page's `/api/assist/case/[id]/run`).
 */
export async function confirmPendingAction(
  runUrl: string,
  card: ConfirmableCard,
  fetcher: Fetch = fetch
): Promise<CardOutcome> {
  const confirmed = await post(
    fetcher,
    `/api/assist/pending/${encodeURIComponent(card.pendingId)}`,
    { decision: 'confirm', nonce: card.nonce }
  );
  if (!confirmed.ok)
    return { ok: false, step: 'confirm', code: confirmed.code };
  const ran = await post(fetcher, runUrl, {
    pendingId: card.pendingId,
    tool: card.tool,
    args: card.args,
  });
  if (!ran.ok) return { ok: false, step: 'run', code: ran.code };
  const body = ran.body;
  return typeof body === 'object' && body !== null && 'result' in body
    ? { ok: true, result: (body as { result: unknown }).result }
    : { ok: true };
}

export type ReviseResult =
  { ok: true; pendingId: string; nonce: string } | { ok: false; code: string };

/**
 * Edit before Confirm: ask the panel's revise route to replace the held
 * proposal with `args` (only an editable field changed). On success the
 * card must be confirmed again under the new pending id and nonce.
 */
export async function reviseCard(
  reviseUrl: string,
  card: Pick<PendingCard, 'pendingId' | 'nonce'> & { tool: string },
  args: unknown,
  fetcher: Fetch = fetch
): Promise<ReviseResult> {
  try {
    const res = await fetcher(reviseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pendingId: card.pendingId,
        nonce: card.nonce,
        tool: card.tool,
        args,
      }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      pendingId?: unknown;
      nonce?: unknown;
      code?: unknown;
    };
    if (
      res.ok &&
      typeof data.pendingId === 'string' &&
      typeof data.nonce === 'string'
    )
      return { ok: true, pendingId: data.pendingId, nonce: data.nonce };
    return {
      ok: false,
      code: typeof data.code === 'string' ? data.code : `http_${res.status}`,
    };
  } catch {
    return { ok: false, code: 'network' };
  }
}

/** Best effort: a dismissed card that cannot be denied simply expires. */
export async function dismissCard(
  card: Pick<PendingCard, 'pendingId' | 'nonce'>,
  fetcher: Fetch = fetch
): Promise<void> {
  await post(
    fetcher,
    `/api/assist/pending/${encodeURIComponent(card.pendingId)}`,
    {
      decision: 'deny',
      nonce: card.nonce,
    }
  );
}

/** Which catalogue key words a failed card (`ChatAssist.cardErrors`). */
export function cardErrorKey(
  code: string
):
  | 'expired'
  | 'notFound'
  | 'refused'
  | 'changed'
  | 'invalid'
  | 'busy'
  | 'failed' {
  switch (code) {
    case 'EXPIRED':
      return 'expired';
    case 'NOT_FOUND':
    case 'not_found':
      return 'notFound';
    case 'refused':
    case 'WRONG_USER':
    case 'personal_chat':
      return 'refused';
    case 'changed':
    case 'NOT_PENDING':
    case 'HASH_MISMATCH':
      return 'changed';
    case 'invalid':
    case 'bad_args':
    case 'not_editable':
      return 'invalid';
    case 'RATE_LIMITED':
    case 'PENDING_CAP':
    case 'LOOP_REPEAT':
    case 'CALL_CAP':
      return 'busy';
    default:
      return 'failed';
  }
}
