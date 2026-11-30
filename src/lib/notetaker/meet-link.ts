/**
 * A Google Meet link or code, as Vexa wants it: the meeting code
 * `abc-defg-hij` (the `native_meeting_id`). Accepts the full link
 * (`https://meet.google.com/abc-defg-hij`, with or without a query), the
 * code with dashes, or the 10 letters without. Anything else is null.
 */
const CODE = /^([a-z]{3})-?([a-z]{4})-?([a-z]{3})$/;

export function parseMeetCode(input: string): string | null {
  let s = input.trim().toLowerCase();
  if (!s) return null;
  const url =
    /^(?:https?:\/\/)?meet\.google\.com\/([^?#\s/]+)\/?(?:[?#].*)?$/.exec(s);
  if (url) s = url[1];
  else if (s.includes('/') || s.includes('.')) return null;
  const m = CODE.exec(s);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

/** The meeting's link for a code from parseMeetCode. */
export function meetLink(code: string): string {
  return `https://meet.google.com/${code}`;
}
