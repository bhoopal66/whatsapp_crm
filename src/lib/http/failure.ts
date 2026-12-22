/**
 * What a person reads when a request failed: the route's own `{ error }`,
 * else a plain sentence from `Common.failure`. Never the bare status, nor
 * the browser's own "Failed to fetch": neither tells them what to do.
 * On a screen: `useFailureWords`.
 */
export type FailureKey =
  'signedOut' | 'tooBig' | 'tooMany' | 'noAnswer' | 'notOnWhatsApp' | 'unknown';

export type FailureT = (
  key: FailureKey,
  values?: Record<string, string>
) => string;

/** For an answer that carried no words of ours: a proxy's, or none at all. */
export function failureKey(status: number): FailureKey {
  switch (status) {
    case 401:
      return 'signedOut';
    case 413:
      return 'tooBig';
    case 429:
      return 'tooMany';
    default:
      return 'noAnswer';
  }
}

/** The route's own words in its answer; null when it was not the route. */
export function answerWords(body: unknown): string | null {
  const error = (body as { error?: unknown } | null)?.error;
  return typeof error === 'string' && error.trim() ? error.trim() : null;
}

/** A request that was answered with a refusal, and what the answer said. */
export class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown = null
  ) {
    super(answerWords(body) ?? `HTTP ${status}`);
    this.name = 'RequestError';
  }
}

/**
 * The browser's own errors: no answer came, or a page instead of JSON. By
 * name, or by what Chrome, Safari and Firefox say: an upload hands on only
 * the message.
 */
const BROWSER_ERRORS =
  /^(TypeError|SyntaxError|AbortError|TimeoutError|Failed to fetch|Load failed|NetworkError|The network connection|The Internet connection)\b/;

/**
 * `failure`: a RequestError, or whatever the request threw. An Error a
 * screen threw itself keeps its message, which it worded for the person;
 * `otherwise` is said of anything that is no Error.
 */
export function failureWords(
  t: FailureT,
  failure: unknown,
  showPhone: (phone: string) => string,
  otherwise?: string
): string {
  if (failure instanceof RequestError) {
    const { not_on_whatsapp: phone } = (failure.body ?? {}) as {
      not_on_whatsapp?: unknown;
    };
    if (typeof phone === 'string' && phone) {
      return t('notOnWhatsApp', { phone: showPhone(phone) });
    }
    return answerWords(failure.body) ?? t(failureKey(failure.status));
  }
  const { name, message } = (failure ?? {}) as Partial<Error>;
  // supabase-js hands a failed fetch on as a message: "TypeError: …".
  if (BROWSER_ERRORS.test(`${name}`) || BROWSER_ERRORS.test(`${message}`)) {
    return t('noAnswer');
  }
  if (failure instanceof Error && message) return message;
  // A read the database refused is a plain object, worded for a log.
  return otherwise ?? t('unknown');
}
