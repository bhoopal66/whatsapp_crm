/**
 * Phone and ID numbers read out on a call (docs/call-transcripts.md).
 *
 * `redact` (lib/memory/redact.ts) masks written digits, and that is not
 * how they arrive: the speech service writes a number read out in Hindi,
 * Urdu, Malayalam, Tamil or Arabic as words ("ज़ीरो फाइव ज़ीरो वन टू"),
 * breaks it over lines where the speaker paused or the other side said
 * "yes", mishears a digit here and there and runs two of them together.
 * So this looks for a run of number words and digits, in every language
 * the service writes, with what the two sides say in between ("okay sir"),
 * and puts [NUMBER] in its place once it holds MIN_DIGITS digits.
 *
 * Kept, because a report on a sales call needs them and they identify
 * nobody: amounts ("125,000", "15000 and my rent is 5000", "fifty
 * thousand", "पचास हज़ार"), rates, percentages, clock times, dates, years,
 * and numbers that count days, months or minutes. In doubt it masks.
 *
 * Best effort by nature: a number misheard as ordinary words is not found.
 * Pure; linear in the text. The words are in spoken-number-words.ts.
 */
import { asciiDigit } from '@/lib/memory/redact';

import {
  ASIDES,
  CENTURIES,
  CLOCK,
  COUNTED,
  CUES,
  CURRENCIES,
  DOUBLE,
  FILLERS,
  HUNDRED,
  HUNDREDS,
  LINKS,
  MIDWAY,
  MONEY,
  ONE_DIGIT,
  OPENINGS,
  OR,
  POINT,
  SCALES,
  THOUSAND,
  TRIPLE,
  TWO_DIGITS,
  TWO_DIGITS_APART,
  TWO_DIGIT_STEMS,
  ZEROS,
} from './spoken-number-words';

export const SPOKEN_NUMBER_MASK = '[NUMBER]';

/**
 * A UAE mobile number has ten digits, a landline nine, an Emirates ID
 * fifteen. Seven leaves room for three that were lost; fewer left over
 * identify nobody. SURE_DIGITS of them must be plain number words or
 * digits: the rest may be words run together or a lone word in between
 * (a digit misheard). Six plain ones read out one at a time are enough:
 * people say amounts and times another way.
 */
const MIN_DIGITS = 7;
const MIN_ONE_BY_ONE = 6;
const SURE_DIGITS = 5;
/** With this many a number may be whole, and what follows is another. */
const WHOLE = 10;

// ---------- The words ----------

/**
 * The nine Indian scripts from Devanagari to Malayalam share one layout,
 * 128 code points each, so a word is read as Devanagari whichever it is
 * written in: the recogniser writes Malayalam in Telugu letters, say. The
 * table folds what spellings differ in: long i and u to the short ones, ai
 * and the short and open e to e, the short and open o to o, Tamil's second
 * n and the southern hard r to the plain ones. Signs a spelling may leave
 * out (nasal signs, visarga, nukta, the Gurmukhi addak) are dropped.
 */
const INDIC_FIRST = 0x900;
const INDIC_LAST = 0xd7f;
const INDIC_SAME = new Map([
  [0x08, 0x07],
  [0x0a, 0x09],
  [0x0d, 0x0f],
  [0x0e, 0x0f],
  [0x10, 0x0f],
  [0x11, 0x13],
  [0x12, 0x13],
  [0x29, 0x28],
  [0x31, 0x30],
  [0x40, 0x3f],
  [0x42, 0x41],
  [0x45, 0x47],
  [0x46, 0x47],
  [0x48, 0x47],
  [0x49, 0x4b],
  [0x4a, 0x4b],
]);
const INDIC_DROPPED = new Set([0x01, 0x02, 0x03, 0x3c, 0x70, 0x71]);
/** Malayalam's final consonants, one letter each: n, n, r, l, l. */
const MALAYALAM_FINALS = new Map([
  [0xd7a, '\u{923}\u{94d}'],
  [0xd7b, '\u{928}\u{94d}'],
  [0xd7c, '\u{930}\u{94d}'],
  [0xd7d, '\u{932}\u{94d}'],
  [0xd7e, '\u{933}\u{94d}'],
]);
/** A doubled consonant is written single as often. */
const DOUBLED = /([\u{915}-\u{939}])\u{94d}\1/gu;
/** So is a word's last virama, or the short u a southern speaker adds. */
const LAST_SIGN = /(?<=..)[\u{94d}\u{941}]$/u;

/** Arabic, Urdu and Persian letters that stand for each other, or for
 *  nothing: the alefs, ta marbuta, the yas, kaf, the has, waw; tatweel,
 *  the superscript alef and the joiners. */
const SAME = new Map([
  [0x623, '\u{627}'],
  [0x625, '\u{627}'],
  [0x622, '\u{627}'],
  [0x671, '\u{627}'],
  [0x629, '\u{647}'],
  [0x649, '\u{64a}'],
  [0x6cc, '\u{64a}'],
  [0x6d2, '\u{64a}'],
  [0x626, '\u{64a}'],
  [0x6a9, '\u{643}'],
  [0x6c1, '\u{647}'],
  [0x6be, '\u{647}'],
  [0x624, '\u{648}'],
  [0x640, ''],
  [0x670, ''],
  [0x200c, ''],
  [0x200d, ''],
]);

function foldLetter(c: string): string {
  const cp = c.codePointAt(0)!;
  const same = SAME.get(cp) ?? MALAYALAM_FINALS.get(cp);
  if (same !== undefined) return same;
  // Arabic vowel signs.
  if (cp >= 0x64b && cp <= 0x65f) return '';
  if (cp < INDIC_FIRST || cp > INDIC_LAST) return c;
  const at = cp & 0x7f;
  if (INDIC_DROPPED.has(at)) return '';
  return String.fromCodePoint(INDIC_FIRST + (INDIC_SAME.get(at) ?? at));
}

/** A word as it is looked up: one spelling for the ways it is written. */
function fold(word: string): string {
  let out = '';
  for (const c of word.normalize('NFKC').toLowerCase()) out += foldLetter(c);
  return out.replace(DOUBLED, '$1').replace(LAST_SIGN, '');
}

const each = <T>(list: readonly string[], value: T) =>
  list.map((w) => [fold(w), value] as const);

const SPOKEN = [
  ...each(TWO_DIGITS, 2),
  ...each(TRIPLE, 2),
  ...each(DOUBLE, 1),
  ...each(ZEROS, 1),
  ...each(ONE_DIGIT, 1),
];
const DIGITS_OF = new Map<string, number>([
  ...each(TWO_DIGITS_APART, 2),
  ...SPOKEN,
]);
const ZERO_WORDS = new Set(ZEROS.map(fold));
const CENTURY_WORDS = new Set(CENTURIES.map(fold));
const ASIDE_WORDS = new Set(ASIDES.map(fold));
const FILLER_WORDS = new Set(FILLERS.map(fold));
const MIDWAY_WORDS = new Set(MIDWAY.map(fold));
const OR_WORDS = new Set(OR.map(fold));
type Cue = 'number' | 'money';
const CUE_OF = new Map<string, Cue>([
  ...each(MONEY, 'money' as const),
  ...each(CUES, 'number' as const),
]);
/** Phrases by their first word. */
function byFirst(phrases: readonly string[][]): Map<string, string[][]> {
  const out = new Map<string, string[][]>();
  for (const p of phrases.map((words) => words.map(fold)))
    out.set(p[0]!, [...(out.get(p[0]!) ?? []), p]);
  return out;
}
const LINKS_FROM = byFirst(LINKS);
const OPENINGS_FROM = byFirst(OPENINGS);
const POINT_WORDS = new Set(POINT.map(fold));
const STEMS = TWO_DIGIT_STEMS.map(fold);
const ARABIC_AND = '\u{648}';

type Unit = 'times' | 'scale' | 'currency' | 'clock' | 'counted';
const UNIT_OF = new Map<string, Unit>([
  ...each(COUNTED, 'counted' as const),
  ...each(CLOCK, 'clock' as const),
  ...each(CURRENCIES, 'currency' as const),
  ...each(SCALES, 'scale' as const),
  ...each([...HUNDRED, ...HUNDREDS, ...THOUSAND], 'times' as const),
]);
const THOUSANDS = new Set(THOUSAND.map(fold));
const OWN_HUNDREDS = new Set(HUNDREDS.map(fold));
/** The digits these add to a phone number: "three hundred" is 3 0 0. */
const TIMES = new Map<string, number>([
  ...each(HUNDRED, 2),
  ...each([...HUNDREDS, ...THOUSAND], 3),
]);

/** The number words long enough to be recognised inside another word, by
 *  their first letter, longest first. Not English: it is written apart. */
const INSIDE = new Map<string, string[]>();
for (const w of [...new Set(SPOKEN.map(([w]) => w))].sort(
  (a, b) => b.length - a.length
))
  if (w.length >= 3 && !/[a-z]/.test(w))
    INSIDE.set(w[0]!, [...(INSIDE.get(w[0]!) ?? []), w]);
const LETTER = /\p{L}/u;
/** Urdu's zero, "sifar", which loses its start to the word before. */
const SIFAR_END = fold('फर');

/** Digits in a word that starts with a number word and is mostly number
 *  words run together ("सिक्सटट", "पाचफर"), letters left over being one
 *  more; 0 for any other word. */
function gluedDigits(w: string): number {
  let digits = 0;
  let covered = 0;
  let rest = false;
  for (let i = 0; i < w.length;) {
    const hit = INSIDE.get(w[i]!)?.find((n) => w.startsWith(n, i));
    if (!hit && i === 0) return w.endsWith(SIFAR_END) ? 1 : 0;
    if (hit) {
      digits += DIGITS_OF.get(hit)!;
      rest = false;
    } else if (!rest && LETTER.test(w[i]!)) {
      digits += 1;
      rest = true;
    }
    covered += hit?.length ?? 0;
    i += hit?.length ?? 1;
  }
  return covered * 2 >= w.length ? digits : 0;
}

// ---------- The text as tokens ----------

/** number: part of a number being read out; amount: a figure that is kept;
 *  sum: written like an amount (125,000); unit: makes the number right
 *  before it an amount; aside: "okay sir"; link: "and then"; word: anything
 *  else. Settler leaves no sum and no point. */
type Kind =
  'number' | 'amount' | 'sum' | 'unit' | 'point' | 'aside' | 'link' | 'word';

interface Token {
  start: number;
  end: number;
  kind: Kind;
  digits: number;
  /** A plain number word or written digits, not words run together. */
  sure: boolean;
  /** Written digits, as ASCII; '' for a word. */
  figure: string;
  /** A phone or ID number can start with it: zero, 971, 784, or anything
   *  after "my number is". */
  opens: boolean;
  /** How much it looks like an amount or a year on its own: 2 for 15000 or
   *  2026, 1 for 525, 0 for 4567. */
  round: 0 | 1 | 2;
  unit: Unit | null;
  /** The word as it is looked up; '' for a figure. */
  word: string;
  /** "my number is" was said shortly before. */
  cued: boolean;
}

const HAN_DIGITS = '\u{3007}零一二三四五六七八九幺';
const TOKEN = new RegExp(
  [
    // 050, 125,000, 3.75 (but 050.234567 and 05.02.34 are read in parts).
    '\\p{Nd}+(?:,\\p{Nd}+)*(?:\\.\\p{Nd}{1,2}(?!\\.?\\p{Nd}))?',
    // Chinese has no spaces: its digits stand apart from its other letters.
    `[${HAN_DIGITS}]+`,
    `(?:(?![${HAN_DIGITS}])[\\p{L}\\p{M}\\u{200c}\\u{200d}])+`,
  ].join('|'),
  'gu'
);
const DIGIT = /\p{Nd}/u;
const HAN = new RegExp(`^[${HAN_DIGITS}]`, 'u');
const YEAR = /^(?:19|20)\d\d$/;
/** 05…, 00971…, 971 5…, 784 19…: a phone number or an Emirates ID. */
const OPENS = /^(?:0|971(?:$|[02-9])|784(?:$|[12]))/;
/** 3.75, 0.5, 12.5: a rate. A leading zero otherwise is a phone number's. */
const DECIMAL = /^(?:0|[1-9]\d{0,2}(?:,\d{3})*|[1-9]\d{3,5})\.\d{1,2}$/;
/** 125,000 and 1,250,000; but 501,234,567 is a number given commas. */
const GROUPED = /^[1-9]\d{0,2}(?:,\d{3}|(?:,\d{3}){0,2},000)$/;
/** 1500000: at most three figures and noughts, seven or eight in all. */
const MILLIONS = /^(?=\d{7,8}$)[1-9]\d{0,2}0{3,7}$/;
/** 15000, 7500, 350000; then 350, 525 and 1575, the fees with their VAT. */
const ROUND = /^[1-9]\d{1,3}00$/;
const ROUNDISH = /^[1-9]\d{1,4}[05]$/;
/** Around the colon of 10:30 and the slashes of 12/10/2026. */
const CLOCK_AFTER = /^:\p{Nd}{1,2}(?!\p{Nd})/u;
const CLOCK_BEFORE = /(?<!\p{Nd})\p{Nd}{1,2}:$/u;
const SLASH_AFTER = /^\/\p{Nd}{1,4}(?!\p{Nd})/u;
const SLASH_BEFORE = /(?<!\p{Nd})\p{Nd}{1,4}\/$/u;

function numeralToken(text: string, start: number, end: number): Token {
  const raw = text
    .slice(start, end)
    .replace(/\p{Nd}/gu, (c) => asciiDigit(c.codePointAt(0)!));
  const figure = raw.replace(/\D/g, '');
  const before = text.slice(Math.max(0, start - 6), start);
  const after = text.slice(end, end + 6);
  const short = figure.length <= 2;
  const amount =
    (DECIMAL.test(raw) && !before.endsWith('.')) ||
    (short && (CLOCK_AFTER.test(after) || CLOCK_BEFORE.test(before))) ||
    ((short || YEAR.test(figure)) &&
      (SLASH_AFTER.test(after) || SLASH_BEFORE.test(before))) ||
    /[$€£₹]$/.test(before) ||
    /^\s?%/.test(after);
  return {
    start,
    end,
    kind: amount
      ? 'amount'
      : GROUPED.test(raw) || MILLIONS.test(raw)
        ? 'sum'
        : 'number',
    digits: figure.length,
    sure: true,
    figure,
    opens: OPENS.test(figure) || before.endsWith('+'),
    round:
      YEAR.test(figure) || ROUND.test(figure)
        ? 2
        : ROUNDISH.test(figure)
          ? 1
          : 0,
    unit: null,
    word: '',
    cued: false,
  };
}

function wordToken(text: string, start: number, end: number): Token {
  const raw = text.slice(start, end);
  const w = fold(raw);
  // Arabic joins "and" to the next word: five-and-twenty.
  const bare = w.startsWith(ARABIC_AND) && !DIGITS_OF.has(w) ? w.slice(1) : w;
  const known = HAN.test(raw)
    ? raw.length
    : (DIGITS_OF.get(bare) ?? (STEMS.some((s) => w.startsWith(s)) ? 2 : 0));
  const unit = known ? null : (UNIT_OF.get(w) ?? UNIT_OF.get(bare) ?? null);
  const other: Kind | null = known
    ? null
    : unit
      ? 'unit'
      : ASIDE_WORDS.has(w)
        ? 'aside'
        : POINT_WORDS.has(w)
          ? 'point'
          : null;
  const digits = known || (other ? 0 : gluedDigits(w));
  return {
    start,
    end,
    kind: other ?? (digits ? 'number' : 'word'),
    digits,
    sure: known > 0,
    figure: '',
    opens: ZERO_WORDS.has(bare),
    round: 0,
    unit,
    word: bare,
    cued: false,
  };
}

// ---------- What only the tokens around can tell ----------

/** How far a number has been read out. */
interface Reading {
  opens: boolean;
  digits: number;
  /** How many of them were said or written on their own. */
  ones: number;
  /** Its digits at the least: "forty five" may be two or three. */
  least: number;
}

const reading = (t: Token): Reading => ({
  opens: t.opens,
  digits: t.digits,
  ones: t.sure && t.digits === 1 ? 1 : 0,
  least: t.figure ? t.digits : 1,
});

/** A phone or ID number has begun and is not whole yet, so what comes next
 *  belongs to it: it starts like one, or is read out digit by digit. */
const underWay = (r: Reading): boolean =>
  (r.opens ? r.digits >= 2 : r.ones >= SURE_DIGITS) && r.least < WHOLE;

/** An amount has at most this many words before its unit ("one twenty
 *  five thousand"); more is a number, and the next sentence after it. */
const AMOUNT_WORDS = 3;
/** "1275500 dirhams" and "125000000 dirhams", but not "501234567". */
const isPayable = (figures: string, digits: number): boolean =>
  digits <= (figures.endsWith('000') ? 9 : 7);
/** A salary, an instalment or a loan, written without commas. */
const PLAIN_SUM = /^[1-9]\d{2,5}$/;

const TOGETHER = /^[\s-]*$/;
const DATE_GAP = /^(?:\s+|\s?[-./]\s?)$/;

const isDayAndMonth = (a: string, b: string): boolean =>
  a.length <= 2 &&
  b.length <= 2 &&
  Math.min(+a, +b) >= 1 &&
  Math.min(+a, +b) <= 12 &&
  Math.max(+a, +b) <= 31;

const isClock = (hour: string, minute: string): boolean =>
  +hour <= 24 && minute.length === 2 && +minute < 60;

/** "10", "10 30" or "1030" (the figures before "am"), or any words. */
function isTimeOfDay(figures: readonly string[]): boolean {
  const [h, m] = figures;
  if (!h) return true;
  if (m !== undefined) return figures.length === 2 && isClock(h, m);
  return h.length <= 2 ? +h <= 24 : isClock(h.slice(0, -2), h.slice(-2));
}

/** The number being read out, with a word or two between its parts. */
interface Open extends Reading {
  /** Where its last part starts: nothing but asides between its tokens. */
  part: number;
  /** And that part's last group: no more than spaces between its tokens,
   *  all of them figures or all of them words. */
  group: number;
  /** Whether that group, and all before it, is figures like 15000. */
  round: boolean;
  roundBefore: boolean;
  /** Ordinary words since its last token. */
  words: number;
}
const OPEN_WORDS = 2;
/** How far "my number is" reaches: its digits may be among words that the
 *  recogniser made of the others. */
const CUED_TOKENS = 12;

/**
 * Goes over the tokens once, from left to right, and settles what only
 * their neighbours can tell: which figures are amounts, and whether
 * "hundred" belongs to a phone number.
 */
class Settler {
  private open: Open | null = null;
  /** Where a figure would stand right after "AED". */
  private priced = -1;
  /** The last "number" or "salary", and the ordinary words since. */
  private cue: Cue = 'number';
  private sinceCue = Infinity;
  private cuedTo = -1;

  constructor(
    private readonly text: string,
    private readonly tokens: Token[]
  ) {}

  run(): void {
    this.tokens.forEach((t, i) => {
      if (t.kind === 'number' || t.kind === 'sum') this.number(t, i);
      else if (t.kind === 'unit') this.unit(t, i);
      else if (t.kind === 'point') this.point(t, i);
      else if (t.kind === 'word') this.word(t, i);
      else if (t.kind === 'amount') this.open = null;
    });
  }

  private word(t: Token, i: number): void {
    t.kind = 'word';
    const cue =
      t.word === 'on' && this.tokens[i - 1]?.word === 'me'
        ? 'number'
        : CUE_OF.get(t.word);
    if (cue) {
      this.cue = cue;
      this.sinceCue = 0;
      this.cuedTo = cue === 'number' ? i + CUED_TOKENS : -1;
    } else if (!FILLER_WORDS.has(t.word)) this.sinceCue += 1;
    if (this.open && ++this.open.words > OPEN_WORDS) this.open = null;
  }

  private number(t: Token, i: number): void {
    if (!this.open || !underWay(this.open)) {
      const kept = this.isDate(i)
        ? 3
        : t.kind === 'sum' || this.isPrice(t, i) || this.isMoney(t, i)
          ? 1
          : 0;
      if (kept > 0) {
        this.keep(i, i + kept);
        this.open = null;
        return;
      }
    }
    t.kind = 'number';
    if (this.cue === 'number' && this.sinceCue <= 1) t.opens = true;
    this.sinceCue = Infinity;
    t.cued = i <= this.cuedTo;
    if (this.isYear(t, i) || this.isHalfPast(t, i))
      for (let j = i + this.groupLength(i + 1); j >= i; j--)
        this.tokens[j]!.round = 2;
    this.read(t, i);
  }

  private unit(t: Token, i: number): void {
    const { open } = this;
    const from = open && this.follows(i) ? open.group : i;
    if (open && underWay(open) && MIDWAY_WORDS.has(t.word)) {
      t.kind = 'link';
      return;
    }
    if (open && this.goesOn(open, t, i)) {
      t.kind = 'number';
      t.digits = TIMES.get(t.word)!;
      t.sure = true;
      this.read(t, i);
      return;
    }
    const terms = t.unit === 'counted' ? this.terms(i) : [];
    if (terms.length >= 3) for (const j of terms) this.keep(j, j + 1);
    else if (this.isAmount(t, from, i)) this.keep(from, i);
    else if (t.unit === 'clock') return this.word(t, i);
    if (t.unit === 'currency' && !(this.isKept(i - 1) && this.together(i)))
      this.priced = i + 1;
    this.open = null;
  }

  /** "zero five five, three hundred". Arabic says 355 the other way round,
   *  so its "five and fifty, three-hundred" is always two groups. */
  private goesOn(open: Open, t: Token, i: number): boolean {
    if (!TIMES.has(t.word) || this.isScaled(i)) return false;
    return OWN_HUNDREDS.has(t.word)
      ? open.words === 0
      : open.digits >= 3 && underWay(open);
  }

  /** "12, 24, 36 or 48 months": the figures that rise up to the unit at
   *  `i`, unless they are the end of a longer number. */
  private terms(i: number): number[] {
    const terms: number[] = [];
    for (let j = i - 1, next = 100; j >= 0; j--) {
      const t = this.tokens[j]!;
      if (t.kind === 'link' || OR_WORDS.has(t.word)) continue;
      if (t.kind !== 'number') break;
      if (t.opens || !/^[1-9]\d?$/.test(t.figure) || +t.figure >= next)
        return [];
      next = +t.figure;
      terms.push(j);
    }
    return terms;
  }

  /** "hundred" in "three hundred thousand" or "three hundred dirhams". */
  private isScaled(i: number): boolean {
    const next = this.tokens[i + 1];
    return (
      next?.kind === 'unit' &&
      this.together(i + 1) &&
      (next.unit !== 'times' || THOUSANDS.has(next.word))
    );
  }

  /** "three point seven five", "twenty three point five". */
  private point(t: Token, i: number): void {
    const { open } = this;
    const before =
      open && open.part === open.group && this.follows(i) ? i - open.group : 0;
    const after = this.groupLength(i + 1);
    if (before < 1 || before > 2 || after < 1 || after > 3)
      return this.word(t, i);
    this.keep(i - before, i);
    this.keep(i + 1, i + 1 + after);
    t.kind = 'word';
    this.open = null;
  }

  private read(t: Token, i: number): void {
    const next = reading(t);
    const { open } = this;
    if (!open) {
      this.open = {
        ...next,
        part: i,
        group: i,
        round: t.round === 2,
        roundBefore: true,
        words: 0,
      };
      return;
    }
    if (open.words > 0) open.part = i;
    open.words = 0;
    if (!this.follows(i) || !this.tokens[i - 1]!.figure !== !t.figure) {
      open.group = i;
      open.roundBefore &&= open.round;
      open.round = true;
    }
    open.round &&= t.round === 2;
    open.digits += next.digits;
    open.ones += next.ones;
    open.least += next.least;
  }

  /** Whether the tokens from `from` to the unit at `i` are so much of it. */
  private isAmount(t: Token, from: number, i: number): boolean {
    if (!this.open || from === i || i - from > AMOUNT_WORDS) return false;
    const own = this.tokens.slice(from, i);
    const digits = own.reduce((n, t) => n + t.digits, 0);
    if (own[0]!.opens && digits >= 3) return false;
    if (t.unit === 'currency')
      return isPayable(own.map((o) => o.figure).join(''), digits);
    if (digits >= MIN_DIGITS) return false;
    // "my number is …4567, hundred percent": nobody says "4567 hundred".
    if (t.unit === 'times' && own[0]!.figure && digits > TIMES.get(t.word)!)
      return false;
    // "55 123, 4567 days": the end of a number, not so many days.
    const least = own.reduce((n, o) => n + reading(o).least, 0);
    const { open } = this;
    if (least >= 3 && open.digits >= MIN_DIGITS)
      if (open.opens || !open.roundBefore) return false;
    return (
      t.unit !== 'clock' ||
      // "am I right?"
      (this.tokens[i + 1]?.word !== 'i' &&
        isTimeOfDay(own.map((o) => o.figure)))
    );
  }

  /** "AED 15000", "Dhs. 1,275,500". */
  private isPrice(t: Token, i: number): boolean {
    return (
      i === this.priced &&
      t.figure !== '' &&
      !t.figure.startsWith('0') &&
      isPayable(t.figure, t.digits) &&
      /^[\s.:]*$/.test(this.gap(i)) &&
      this.groupLength(i + 1) === 0
    );
  }

  /** "salary is 13467", and no other figure after it. */
  private isMoney(t: Token, i: number): boolean {
    if (this.cue !== 'money' || this.sinceCue > 0 || t.opens) return false;
    let next = i + 1;
    while (/^(?:aside|link)$/.test(this.tokens[next]?.kind ?? '')) next++;
    return PLAIN_SUM.test(t.figure) && !this.isNumber(next);
  }

  /** 12-10-2026, 2026-12-10, 10 12 2026, and no more figures beside it. */
  private isDate(i: number): boolean {
    const [a, b, c] = this.tokens.slice(i, i + 3).map((t) => t.figure);
    if (!a || !b || !c) return false;
    if (YEAR.test(a) ? !isDayAndMonth(b, c) : !YEAR.test(c)) return false;
    if (!YEAR.test(a) && !isDayAndMonth(a, b)) return false;
    const gaps = [this.gap(i + 1), this.gap(i + 2)];
    const beside = (j: number) =>
      !!this.tokens[j - 1]?.figure &&
      !!this.tokens[j]?.figure &&
      DATE_GAP.test(this.gap(j));
    return (
      gaps.every((g) => DATE_GAP.test(g)) &&
      gaps[0]!.trim() === gaps[1]!.trim() &&
      !beside(i) &&
      !beside(i + 3)
    );
  }

  /** "twenty twenty four", "nineteen ninety", and no more number words. */
  private isYear(t: Token, i: number): boolean {
    if (!CENTURY_WORDS.has(t.word) || this.follows(i)) return false;
    const more = this.groupLength(i + 1);
    return (
      this.tokens[i + 1]?.digits === 2 &&
      (more === 1 || (more === 2 && this.tokens[i + 2]!.digits === 1))
    );
  }

  /** "4 30" and "10 15", and no more figures. */
  private isHalfPast(t: Token, i: number): boolean {
    return (
      +t.figure >= 1 &&
      +t.figure <= 12 &&
      !this.follows(i) &&
      this.groupLength(i + 1) === 1 &&
      /^(?:00|15|30|45)$/.test(this.tokens[i + 1]!.figure)
    );
  }

  private keep(from: number, to: number): void {
    for (let j = from; j < to; j++) this.tokens[j]!.kind = 'amount';
  }

  private isNumber(i: number): boolean {
    return this.tokens[i]?.kind === 'number';
  }

  private isKept(i: number): boolean {
    return this.tokens[i]?.kind === 'amount';
  }

  private gap(i: number): string {
    return this.text.slice(this.tokens[i - 1]!.end, this.tokens[i]!.start);
  }

  /** No more than spaces or a hyphen before it. */
  private together(i: number): boolean {
    return TOGETHER.test(this.gap(i));
  }

  private follows(i: number): boolean {
    return this.isNumber(i - 1) && this.together(i);
  }

  /** How many number tokens stand together from `i` on, four at the most. */
  private groupLength(i: number): number {
    let n = 0;
    while (n < 4 && this.isNumber(i + n) && this.together(i + n)) n++;
    return n;
  }
}

function tokenize(text: string): Token[] {
  const out: Token[] = [];
  for (const m of text.matchAll(TOKEN)) {
    const end = m.index + m[0].length;
    out.push(
      DIGIT.test(m[0])
        ? numeralToken(text, m.index, end)
        : wordToken(text, m.index, end)
    );
  }
  out.forEach((t, i) => {
    const said = (phrase: string[]) =>
      phrase.every((w, k) => out[i + k]?.word === w);
    for (const link of LINKS_FROM.get(t.word)?.filter(said) ?? [])
      link.forEach((_, k) => (out[i + k]!.kind = 'link'));
    if (OPENINGS_FROM.get(t.word)?.some(said)) t.opens = true;
  });
  new Settler(text, out).run();
  return out;
}

// ---------- The runs ----------

interface Run extends Reading {
  first: number;
  last: number;
  sure: number;
  /** Digits of its last part: what the next part is compared with. */
  tail: number;
  /** Nothing but years and round figures: "from 5000 to 10000". */
  plain: boolean;
}

/** However much is said in between, a number is not read out over more
 *  words than this from one digit to the next. */
const LONGEST_GAP = 10;

/** The "one" of "5523 to one bank". */
const isLoneWord = (r: Run, t: Token): boolean =>
  r.first === r.last && t.digits === 1 && !t.figure;

/** How many ordinary words stand between two runs, asides not counted.
 *  Infinity when they cannot be one number: an amount or a unit ends it,
 *  and so do "my mobile is" and words beside a round figure ("15000 and my
 *  rent is 5000"), unless a phone number is being read out. */
function wordsBetween(a: Run, b: Run, tokens: readonly Token[]): number {
  if (b.first - a.last - 1 > LONGEST_GAP) return Infinity;
  let n = 0;
  for (let i = a.last + 1; i < b.first; i++) {
    const { kind, word } = tokens[i]!;
    if (kind === 'word') n++;
    else if (kind !== 'aside' && kind !== 'link') return Infinity;
    if (CUE_OF.has(word) && !underWay(a)) return Infinity;
  }
  if (n === 0 || underWay(a)) return n;
  const [x, y] = [tokens[a.last]!, tokens[b.first]!];
  const apart =
    Math.max(x.round, y.round) === 2 ||
    (n >= 2 && x.round + y.round === 2) ||
    (isLoneWord(a, x) && y.figure.length >= 3) ||
    (isLoneWord(b, y) && x.figure.length >= 3);
  return apart ? Infinity : n;
}

/** `b` as the next part of `a`, with `between` ordinary words in between. */
function append(
  a: Run,
  b: Run,
  between: number,
  tokens: readonly Token[]
): void {
  a.plain &&=
    b.plain &&
    (between > 0 ||
      tokens[a.last]!.round + tokens[b.first]!.round === 4 ||
      tokens.slice(a.last + 1, b.first).some((t) => t.kind === 'link'));
  a.last = b.last;
  a.digits += b.digits;
  a.sure += b.sure;
  a.ones += b.ones;
  a.least += b.least;
}

/** The text with every number read out in it masked. */
export function maskSpokenNumbers(text: string): string {
  const tokens = tokenize(text);

  // Digit by digit. One word between two single digits is a digit that was
  // misheard, and counts as one.
  const parts: Run[] = [];
  tokens.forEach((t, i) => {
    if (t.kind !== 'number') return;
    const next: Run = {
      ...reading(t),
      first: i,
      last: i,
      sure: t.sure ? t.digits : 0,
      tail: t.digits,
      plain: t.round > 0 && !t.opens,
    };
    const last = parts[parts.length - 1];
    const between = last ? wordsBetween(last, next, tokens) : Infinity;
    if (!last || between > 1) {
      parts.push(next);
      return;
    }
    if (tokens[last.last]!.digits === 1 && t.digits === 1)
      last.digits += between;
    append(last, next, between, tokens);
    last.tail = last.digits;
  });

  // Part by part: a number is read in twos, threes and fours, with more
  // said in between than one word.
  const runs: Run[] = [];
  for (const next of parts) {
    const last = runs[runs.length - 1];
    const least = last ? Math.min(last.tail, next.digits) : 0;
    const allowed =
      least >= 3 && (underWay(last!) || tokens[next.first]!.cued)
        ? 4
        : Math.min(2, Math.max(1, least));
    const between = last ? wordsBetween(last, next, tokens) : Infinity;
    if (!last || between > allowed) {
      runs.push({ ...next });
      continue;
    }
    append(last, next, between, tokens);
    last.tail = next.digits;
  }

  let out = '';
  let at = 0;
  for (const r of runs) {
    const enough = r.digits >= MIN_DIGITS || r.ones >= MIN_ONE_BY_ONE;
    if (!enough || r.sure < SURE_DIGITS || r.plain) continue;
    out += text.slice(at, tokens[r.first]!.start) + SPOKEN_NUMBER_MASK;
    at = tokens[r.last]!.end;
  }
  return out + text.slice(at);
}
