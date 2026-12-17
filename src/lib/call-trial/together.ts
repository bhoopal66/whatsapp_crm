/**
 * Together AI's API, as the call analysis trial uses it: is the key good,
 * write a recording down, ask a chat model. Server-only. Each call answers
 * a result, never throws, and says in one short code what went wrong.
 *
 * Never logged and never passed on: the key, the audio, the text, or what
 * an error body says (it may echo the words); only Together's own error
 * code is, when it looks like one.
 */
import type { ChatMessage } from '@/lib/ai/types';

import { readSpeech, type SpeechText } from './lines';
import { ANALYSIS_MODEL, SPEECH_MODEL } from './prices';

const TOGETHER = 'https://api.together.ai';

/**
 * Where the key and the recordings go: Together, and nowhere else.
 * TOGETHER_API_URL is for tests with a stand-in on this machine: any
 * address but loopback is ignored.
 */
export function togetherOrigin(
  env: Record<string, string | undefined> = process.env
): string {
  const raw = env.TOGETHER_API_URL?.trim();
  return raw && /^http:\/\/(127\.0\.0\.1|localhost):\d{2,5}$/.test(raw)
    ? raw
    : TOGETHER;
}

/** The account is the problem, so every other call would fail as well. */
export const ACCOUNT_FAILURES = [
  'key_refused',
  'no_credit',
  'not_allowed',
  'model_missing',
] as const;

export type TogetherFailure =
  | (typeof ACCOUNT_FAILURES)[number]
  /** Too many bytes for a direct upload. */
  | 'too_large'
  /** Together will not take this recording or text. */
  | 'rejected'
  | 'rate_limited'
  | 'unavailable'
  | 'timeout'
  | 'unreachable'
  /** This server is restarting. */
  | 'stopped'
  | 'bad_answer';

export type TogetherResult<T> =
  { ok: true; value: T } | { ok: false; code: TogetherFailure };

export interface TogetherOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
}

/** Codes Together names a withdrawn or unknown model with, under 400 too. */
const NO_SUCH_MODEL = /^model_not_(?:available|found|supported)$/;

function failureOf(status: number, named: string | null): TogetherFailure {
  if (named && NO_SUCH_MODEL.test(named)) return 'model_missing';
  switch (status) {
    case 401:
      return 'key_refused';
    case 402:
      return 'no_credit';
    case 403:
      return 'not_allowed';
    case 404:
      return 'model_missing';
    case 413:
      return 'too_large';
    case 429:
      return 'rate_limited';
    default:
      return status >= 500 ? 'unavailable' : 'rejected';
  }
}

async function request(
  key: string,
  path: string,
  init: RequestInit,
  opts: TogetherOptions
): Promise<TogetherResult<unknown>> {
  const failed = (err: unknown): TogetherFailure =>
    opts.signal?.aborted
      ? 'stopped'
      : err instanceof Error &&
          (err.name === 'TimeoutError' || err.name === 'AbortError')
        ? 'timeout'
        : 'unreachable';
  const limit = AbortSignal.timeout(Math.max(1, opts.timeoutMs));
  let res: Response;
  try {
    res = await (opts.fetcher ?? fetch)(`${togetherOrigin()}${path}`, {
      ...init,
      headers: { ...init.headers, authorization: `Bearer ${key}` },
      redirect: 'error',
      signal: opts.signal ? AbortSignal.any([limit, opts.signal]) : limit,
    });
  } catch (err) {
    return { ok: false, code: failed(err) };
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as {
      error?: { code?: unknown; type?: unknown };
    } | null;
    const said = body?.error?.code ?? body?.error?.type;
    const named =
      typeof said === 'string' && /^[a-z_]{1,40}$/.test(said) ? said : null;
    console.error(
      `[call-trial] together answered ${res.status} on ${path}`,
      named ?? '-'
    );
    return { ok: false, code: failureOf(res.status, named) };
  }
  try {
    return { ok: true, value: await res.json() };
  } catch (err) {
    const code = failed(err);
    return { ok: false, code: code === 'unreachable' ? 'bad_answer' : code };
  }
}

/** Whether Together takes the key. Costs nothing: it lists the models. */
export async function checkTogetherKey(
  key: string,
  opts: TogetherOptions
): Promise<TogetherResult<true>> {
  const res = await request(key, '/v1/models', { method: 'GET' }, opts);
  return res.ok ? { ok: true, value: true } : res;
}

/**
 * One recording written down, with the two people told apart. The file
 * goes under a neutral name: nothing about the call goes with it.
 */
export async function transcribeWithTogether(
  key: string,
  audio: Blob,
  opts: TogetherOptions
): Promise<TogetherResult<SpeechText>> {
  const form = new FormData();
  // The model before the file: Together then passes the upload straight on.
  form.append('model', SPEECH_MODEL);
  // Without it Together takes every call for English.
  form.append('language', 'auto');
  form.append('response_format', 'verbose_json');
  form.append('timestamp_granularities', 'segment');
  form.append('diarize', 'true');
  form.append('min_speakers', '2');
  form.append('max_speakers', '2');
  form.append('file', audio, 'call.wav');
  const res = await request(
    key,
    '/v1/audio/transcriptions',
    { method: 'POST', body: form },
    opts
  );
  if (!res.ok) return res;
  const answer = res.value as { text?: unknown } | null;
  if (!answer || typeof answer.text !== 'string')
    return { ok: false, code: 'bad_answer' };
  return { ok: true, value: readSpeech(answer) };
}

export interface TogetherAnswer {
  text: string;
  promptTokens: number;
  completionTokens: number;
}

const count = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;

export const ANALYSIS_MAX_TOKENS = 4000;

/**
 * One answer of the chat model, asked for JSON and no thinking aloud. A
 * model that takes neither option answers 400, which costs nothing: it is
 * asked once more without them (the prompt asks for JSON as well).
 */
export async function askTogether(
  key: string,
  systemPrompt: string,
  messages: readonly ChatMessage[],
  opts: TogetherOptions
): Promise<TogetherResult<TogetherAnswer>> {
  const started = Date.now();
  const ask = (extra: Record<string, unknown>) =>
    request(
      key,
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: ANALYSIS_MODEL,
          messages: [{ role: 'system', content: systemPrompt }, ...messages],
          max_tokens: ANALYSIS_MAX_TOKENS,
          temperature: 0.2,
          ...extra,
        }),
      },
      { ...opts, timeoutMs: opts.timeoutMs - (Date.now() - started) }
    );
  let res = await ask({
    response_format: { type: 'json_object' },
    reasoning: { enabled: false },
  });
  if (!res.ok && res.code === 'rejected') res = await ask({});
  if (!res.ok) return res;
  const body = res.value as {
    choices?: { message?: { content?: unknown } }[];
    usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
  } | null;
  const text = body?.choices?.[0]?.message?.content;
  return {
    ok: true,
    value: {
      // An empty answer was still billed: the caller counts it.
      text: typeof text === 'string' ? text : '',
      promptTokens: count(body?.usage?.prompt_tokens),
      completionTokens: count(body?.usage?.completion_tokens),
    },
  };
}
