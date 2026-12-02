/**
 * A value as one line of log text. Error messages and ids that reach a
 * log can carry text from outside (a gateway's error body, a webhook's
 * reply, a file name), and a line break in them would start a forged log
 * line that a reader or a log parser takes for the app's own. Control
 * characters (newlines included) become a visible `\uXXXX`-style escape,
 * and the text is capped. Pure; for console.* in server code.
 */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
export const LOG_TEXT_MAX = 500;

export function logText(value: unknown, max: number = LOG_TEXT_MAX): string {
  const raw =
    value instanceof Error
      ? value.message
      : typeof value === 'string'
        ? value
        : String(value);
  // Line breaks first and by name (code scanning recognises this form),
  // then every other control character.
  const flat = raw
    .replace(/\r/g, '\\u000d')
    .replace(/\n/g, '\\u000a')
    .replace(
      CONTROL,
      (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`
    );
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}
