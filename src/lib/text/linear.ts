/**
 * Text helpers that stay linear, and the caps in front of text analysis.
 *
 * One Node process serves every workspace, and a regex cannot be
 * interrupted: a pattern that is quadratic on 65,536 characters (the most
 * the WhatsApp apps let one message hold) freezes the whole app. So:
 *  - a pattern that meets outside text has no two neighbours that can
 *    take the same characters, and a run that may fail after it is
 *    anchored to the run's start (`(?<!x)x+$`) or bounded;
 *  - text that is only analysed goes through `analysisText` first.
 * `linear.test.ts` runs the pump strings; `scripts/redos-check.mjs` checks
 * every literal.
 */

/** The most text a classifier, keyword match or AI check looks at. */
export const ANALYSIS_MAX = 8_000;

/** The most WhatsApp allows in one text; nothing longer is stored. */
export const STORED_TEXT_MAX = 65_536;

/** The first `max` UTF-16 units, never ending in half a surrogate pair. */
function cut(text: string, max: number): string {
  const c = text.charCodeAt(max - 1);
  return text.slice(0, c >= 0xd800 && c <= 0xdbff ? max - 1 : max);
}

/**
 * The part of a message that is analysed: its first 8,000 characters. Never
 * for text that is stored or shown whole. A whole-message check (STOP, a
 * menu answer, a rating) tests its own length first, so a cut never turns a
 * long text into a short answer.
 */
export function analysisText(text: string | null | undefined): string {
  if (!text) return '';
  return text.length <= ANALYSIS_MAX ? text : cut(text, ANALYSIS_MAX);
}

/**
 * Text as it may be stored: anything past WhatsApp's own limit, which only
 * a forged callback can carry, is cut with an ellipsis. Null stays null.
 */
export function boundStoredText<T extends string | null | undefined>(
  text: T
): T {
  if (!text || text.length <= STORED_TEXT_MAX) return text;
  return (cut(text, STORED_TEXT_MAX - 1) + '…') as T;
}

/**
 * Every e-mail address in `text`, left to right, as [start, end). The same
 * as a global `[local]+@domain` regex, found from the '@' outwards: the
 * regex tries each letter of a long run as a start, which is quadratic.
 * `domain` is sticky and must not match an '@'.
 */
export function emailSpans(
  text: string,
  local: RegExp,
  domain: RegExp
): Array<readonly [number, number]> {
  const out: Array<readonly [number, number]> = [];
  let floor = 0;
  for (let at = text.indexOf('@'); at !== -1; at = text.indexOf('@', at + 1)) {
    let start = at;
    while (start > floor) {
      const low = text.charCodeAt(start - 1);
      const pair =
        low >= 0xdc00 &&
        low <= 0xdfff &&
        start - 2 >= floor &&
        (text.charCodeAt(start - 2) & 0xfc00) === 0xd800;
      const from = start - (pair ? 2 : 1);
      if (!local.test(text.slice(from, start))) break;
      start = from;
    }
    if (start === at) continue;
    domain.lastIndex = at + 1;
    if (!domain.test(text)) continue;
    floor = domain.lastIndex;
    out.push([start, floor]);
  }
  return out;
}

/**
 * Disjoint spans kept in order, so "does this overlap one?" is a binary
 * search: a message can hold thousands of redacted values, and asking each
 * of them for every new one is quadratic.
 */
export class SpanSet<S extends { start: number; end: number }> {
  readonly list: S[] = [];

  /** The first span that ends after `at`. */
  private from(at: number): number {
    let lo = 0;
    let hi = this.list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.list[mid]!.end > at) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  /** The spans that share a character with [start, end). */
  inside(start: number, end: number): S[] {
    const out: S[] = [];
    for (let i = this.from(start); i < this.list.length; i++) {
      if (this.list[i]!.start >= end) break;
      out.push(this.list[i]!);
    }
    return out;
  }

  overlaps(start: number, end: number): boolean {
    const i = this.from(start);
    return i < this.list.length && this.list[i]!.start < end;
  }

  /** Adds a span that overlaps none. */
  add(span: S): void {
    this.list.splice(this.from(span.start), 0, span);
  }

  /** Puts `span` in the place of every span it covers. */
  replace(span: S): void {
    const i = this.from(span.start);
    let n = 0;
    while (i + n < this.list.length && this.list[i + n]!.start < span.end) n++;
    this.list.splice(i, n, span);
  }
}
