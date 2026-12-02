/**
 * A value as one line of log text. Error messages and ids that reach a
 * log can carry text from outside (a gateway's error body, a webhook's
 * reply, a file name), and a line break in them would start a forged log
 * line that a reader or a log parser takes for the app's own.
 *
 * JSON's string escaping does exactly this: a line break becomes a
 * visible `\n`, any other control character a `\u00XX`. It is also the
 * form code scanning (CodeQL's js/log-injection) recognises as making a
 * value safe to log. The JSON quotes are dropped and the text is capped.
 * Pure; for console.* in server code.
 */
export const LOG_TEXT_MAX = 500;

export function logText(value: unknown, max: number = LOG_TEXT_MAX): string {
  const raw =
    value instanceof Error
      ? value.message
      : typeof value === 'string'
        ? value
        : String(value);
  const escaped = JSON.stringify(raw)
    .slice(1, -1)
    // Valid inside JSON, so left as they are; a log viewer may still
    // break the line on them.
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  return escaped.length > max ? `${escaped.slice(0, max)}…` : escaped;
}
