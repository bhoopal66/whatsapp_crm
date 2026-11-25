/**
 * The shared matching view: what an identifier rule reads, so a number
 * typed with other characters is still the number. Built on
 * `detectionView` (lib/memory/redact.ts: NFKC per code point, every
 * Unicode digit as ASCII, format and zero-width characters dropped), then:
 *  - combining marks are dropped (a keycap digit is its digit);
 *  - every dash, minus and bullet-like hyphen reads '-', every space ' ',
 *    and the look-alikes of `|` `/` `·` `_` `:` `,` `.` read as those.
 * Separators keep their kind: a comma still groups thousands, a '/' still
 * writes a date. `from` / `to` give each unit's range in the original, so
 * a match is replaced in the ORIGINAL text. One linear pass.
 */
import { detectionView, type View } from '@/lib/memory/redact';

export type MatchView = View;

const MARK = /\p{M}/u;
const FOLDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/[\p{Pd}−⁃˗➖─━ー]/u, '-'],
  [/[^\S\n\r\t]|⠀/u, ' '],
  [/[•∙⋅‧・●○▪◦]/u, '·'],
  [/[¦│┃ǀ∣‖]/u, '|'],
  [/[⁄∕╱⧸]/u, '/'],
  [/\p{Pc}/u, '_'],
  [/[∶꞉]/u, ':'],
  [/[،٬‚、]/u, ','],
  [/[٫。]/u, '.'],
];
const folded = new Map<string, string>();
/** What one non-ASCII character reads as; '' when it is a mark. */
function fold(ch: string): string {
  let f = folded.get(ch);
  if (f === undefined) {
    f = MARK.test(ch) ? '' : (FOLDS.find(([re]) => re.test(ch))?.[1] ?? ch);
    folded.set(ch, f); // at most one entry per BMP character
  }
  return f;
}

export function matchView(input: string): MatchView {
  const base = detectionView(input);
  const parts: string[] = [];
  const from: number[] = [];
  const to: number[] = [];
  for (let i = 0; i < base.text.length; i++) {
    const ch = base.text[i]!;
    const f = ch < '\u0080' ? ch : fold(ch);
    if (f === '') {
      // The mark belongs to the character before it.
      if (to.length > 0) to[to.length - 1] = base.to[i]!;
      continue;
    }
    parts.push(f);
    from.push(base.from[i]!);
    to.push(base.to[i]!);
  }
  return { text: parts.join(''), from, to };
}

/** One character that may sit inside a number: anything but a letter, a
 *  digit, '%' or the mask `BLANK`. For a view, with the u flag. */
export const BLANK = '';
export const JOINER = String.raw`[^\p{L}\p{N}%٪]`;

const RIGHT_DIGIT = new RegExp(`^${JOINER}{0,3}\\p{Nd}`, 'u');
const LEFT_RUN = new RegExp(`(?:\\p{Nd}${JOINER}{0,3})+$`, 'u');
const LEFT_DIGIT = new RegExp(`\\p{Nd}${JOINER}{0,3}$`, 'u');
const RIGHT_RUN = new RegExp(`^(?:${JOINER}{0,3}\\p{Nd})+`, 'u');

/**
 * At most `max` characters, the start of the text (or its end), never
 * stopping inside a number, and not inside a word when a space is near:
 * half an identifier is one no rule knows. Looks at 64 characters at most.
 */
export function cutOnToken(text: string, max: number, tail = false): string {
  if (text.length <= max) return text;
  const reach = Math.min(64, max >> 2);
  if (!tail) {
    let k = max - 1;
    const left = text.slice(Math.max(0, k - 64), k);
    const right = text.slice(k, k + 8);
    if (RIGHT_DIGIT.test(right)) k -= LEFT_RUN.exec(left)?.[0].length ?? 0;
    if (/\S/.test(text[k] ?? ' ')) {
      const word = /\S+$/.exec(text.slice(Math.max(0, k - reach), k))?.[0];
      if (word && word.length < reach) k -= word.length;
    }
    if (/[\ud800-\udbff]/.test(text[k - 1] ?? '')) k--;
    return `${text.slice(0, Math.max(0, k)).trimEnd()}…`;
  }
  let k = text.length - (max - 1);
  if (LEFT_DIGIT.test(text.slice(Math.max(0, k - 8), k)))
    k += RIGHT_RUN.exec(text.slice(k, k + 64))?.[0].length ?? 0;
  if (/\S/.test(text[k - 1] ?? ' ')) {
    const word = /^\S+/.exec(text.slice(k, k + reach))?.[0];
    if (word && word.length < reach) k += word.length;
  }
  if (/[\udc00-\udfff]/.test(text[k] ?? '')) k++;
  return `…${text.slice(k).trimStart()}`;
}
