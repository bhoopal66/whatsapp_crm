/**
 * The reply proof checklist (migration 439): fixed rules a reply the
 * model wrote must pass before the auto-reply sends it. The idea is the
 * "proof" step of a playbook: the agent checks its own work against a
 * written definition of done before anything goes out. TypeSafe's
 * guardrail judges safety; this checks the workspace's house rules, with
 * no model and no I/O, so it costs nothing and never fails open.
 *
 *   language   a customer writing Arabic gets a reply with at least 30%
 *              Arabic letters, one writing English does not get an
 *              almost all-Arabic reply. Links, e-mail addresses and
 *              digits say nothing about a language. A short turn, or
 *              Latin text without a common English word (a company name),
 *              is judged by the customer's earlier messages. Arabizi,
 *              Urdu and Persian are not judged: the bot's own rule for
 *              Arabizi is English unless the instructions say otherwise
 *              (docs/ai-agent.md).
 *   length     at most `maxWords` words (null = no rule).
 *   questions  at most `maxQuestions` questions, counted as runs of `?`
 *              or `؟` outside links (null = no rule).
 *   money      every amount of money and every percentage must be in the
 *              knowledge excerpts, the AI instructions or the customer's
 *              own messages: a price or rate the bot made up never
 *              reaches a customer.
 *
 * Amounts are compared by value ("AED 50k" is "50,000 dirhams") and kind
 * (3% is not 3 documents). Limits, on purpose: the currency is not
 * compared (500 USD passes when a source says 500 AED), amounts in words
 * ("five hundred dirhams") are not read, and in a list only the number
 * beside the currency is ("500, 1000, 2000 AED" checks 2000).
 *
 * Pure. `auto-reply.ts` runs it after the guardrail, rewrites a failed
 * reply once with `proofFeedback`, and holds it for a person when the
 * rewrite fails too.
 */
import { looksArabizi } from '@/lib/translate/arabizi';

export interface ReplyProofRules {
  /** Most words a reply may have; null = no length rule. */
  maxWords: number | null;
  /** Most questions a reply may ask; null = no question rule. */
  maxQuestions: number | null;
}

export type ReplyProofFailure =
  | { rule: 'language'; expected: 'arabic' | 'not_arabic' }
  | { rule: 'length'; words: number; max: number }
  | { rule: 'questions'; questions: number; max: number }
  | { rule: 'money'; amounts: string[] };

/** Where an amount in a reply may come from. */
export interface AmountSources {
  /** The business's own text: knowledge excerpts and AI instructions. */
  sources: readonly string[];
  /** The customer's open turn the reply answers. */
  customerText: string;
  /** The customer's messages in the thread, oldest first. Never ours. */
  earlierCustomerTexts: readonly string[];
}

export interface ReplyProofInput extends AmountSources {
  /** The reply the model wrote. */
  reply: string;
  rules: ReplyProofRules;
}

const LINK = /\b(?:https?:\/\/|www\.)\S+/giu;
const EMAIL = /\S+@\S+/gu;

function count(text: string, re: RegExp): number {
  return text.match(re)?.length ?? 0;
}

// ------------------------------------------------------------------
// Amounts
// ------------------------------------------------------------------

export type AmountKind = 'money' | 'percent';

export interface Amount {
  kind: AmountKind;
  /** With the multiplier applied: "50k" is 50000. */
  value: number;
  /** The number as written, for the hand-off note. */
  text: string;
}

/** Arabic-Indic and Persian digits as ASCII. */
function asciiDigits(text: string): string {
  return text
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
}

/** Numbers that are no amount; none may touch another number either. */
const NOT_AMOUNTS: readonly RegExp[] = [
  LINK,
  EMAIL,
  // +971 50 123 4567, 00971501234567
  /(?<![\d.,])(?:\+|00)\d(?:[ ()\u{A0}-]{0,2}\d){7,14}(?!\d)/gu,
  // 050 123 4567, 04-1234567
  /(?<![\d.,])0\d{1,2}[ -]?\d{3}[ -]?\d{4}(?!\d)/gu,
  // 17/12/2026, 17-12-2026, 17.12.2026, 17/12/26
  /(?<![\d.,])\d{1,2}([/.-])\d{1,2}\1\d{4}(?!\d)/gu,
  /(?<![\d.,])\d{1,2}\/\d{1,2}\/\d{2}(?!\d)/gu,
  // 2026-12-17
  /(?<![\d.,])\d{4}([/-])\d{1,2}\1\d{1,2}(?!\d)/gu,
  // 10:30
  /(?<![\d.,])\d{1,2}:\d{2}(?!\d)/gu,
  /(?<!\d)24\/7(?!\d)/gu,
  // "1. ", "2) " or "3- " that numbers a line
  /^[^\S\n]*\d{1,2}[.)-]\s/gmu,
];

/** Invisible direction marks, Arabic vowel signs and the tatweel. */
const INVISIBLE =
  /[\u{200B}-\u{200F}\u{202A}-\u{202E}\u{2066}-\u{2069}\u{61C}\u{FEFF}\u{64B}-\u{652}\u{640}]/gu;

/** One spelling for what the tokens below are read from. */
function amountText(text: string): string {
  let t = asciiDigits(text).replace(INVISIBLE, '');
  // A line break: nothing is read across it.
  for (const re of NOT_AMOUNTS) t = t.replace(re, '\n');
  return (
    t
      .replace(/(?<=\d)\s?~\s?(?=\d)/gu, '-')
      // WhatsApp bold, italic, strike-through and code.
      .replace(/[*_~`]/gu, '')
      .replace(/د\.\s?إ\.?/gu, ' AED ')
      .replace(/(?<!\p{L})(dhs?|rs)\./giu, '$1 ')
      .replace(
        /(?<!\p{L})(?:US|UAE|Emirati|Saudi|Qatari|Omani|Indian|Pakistani)\s(?=dirham|dollar|riyal|rial|rupee)/giu,
        ''
      )
      .replace(/(?<!\p{L})US\$/giu, '$$')
      .replace(/(?<!\p{L})per\scent(?!\p{L})/giu, 'percent')
      .replace(/في\s(?=ال(?:مائ|مئ|مي)[ةه])/gu, 'ب')
  );
}

const CURRENCY_WORDS = new Set([
  ...['aed', 'dh', 'dhs', 'dirham', 'dirhams', 'درهم', 'دراهم', 'درهما'],
  ...['usd', 'dollar', 'dollars', 'دولار', 'دولارا'],
  ...['eur', 'euro', 'euros', 'يورو', 'gbp', 'pound', 'pounds'],
  ...['sar', 'riyal', 'riyals', 'rial', 'rials', 'ريال', 'ريالا'],
  ...['qar', 'omr', 'kwd', 'bhd', 'pkr'],
  ...['inr', 'rs', 'rupee', 'rupees', 'روبية'],
]);

const PERCENT_WORDS = new Set([
  ...['percent', 'pct', 'بالمائة', 'بالمئة', 'بالمية'],
  ...['بالمائه', 'بالمئه', 'بالميه'],
]);

const MULTIPLIERS: Readonly<Record<string, readonly string[]>> = {
  1e3: ['k', 'thousand', 'ألف', 'الف', 'ألفا', 'الفا', 'آلاف', 'الاف'],
  1e5: ['lakh', 'lakhs', 'lac', 'lacs'],
  1e6: ['m', 'mn', 'million', 'millions', 'مليون', 'مليونا', 'ملايين'],
  1e7: ['crore', 'crores'],
  1e9: ['b', 'bn', 'billion', 'billions', 'مليار', 'مليارا', 'مليارات'],
};
const MULTIPLIER_OF = new Map(
  Object.entries(MULTIPLIERS).flatMap(([value, words]) =>
    words.map((w) => [w, Number(value)] as const)
  )
);

/** "5 m from the metro", "Office 12 B": with a space these two letters
 *  are a multiplier only beside a currency. */
const UNSURE_MULTIPLIERS = new Set(['m', 'b']);

const RANGE_WORDS = new Set(['to', 'till', 'until', 'إلى', 'الى', 'حتى']);
const BETWEEN_WORDS = new Set(['between', 'بين']);
const AND_WORDS = new Set(['and', 'و']);

const SPACE = String.raw` \u{A0}\u{202F}\u{2009}`;
/** One character between groups of digits: "5,000", "5٬000", "5 000". */
const GROUP_MARK = `[,٬${SPACE}]`;
/** 5,000 and 1,250,000: groups of exactly three, one mark throughout. */
const WESTERN_GROUPS = String.raw`\d{1,3}(?<mark>${GROUP_MARK})\d{3}(?!\d)(?:\k<mark>\d{3}(?!\d))*`;
/** 1,00,000 and 12,50,000: groups of two, then one of three. */
const INDIAN_GROUPS = String.raw`\d{1,2}(?:,\d{2})+,\d{3}(?!\d)`;
/** A number: grouped or plain, with decimals; or ".5". */
const NUMBER = String.raw`(?:${WESTERN_GROUPS}|${INDIAN_GROUPS}|\d+)(?:[.٫]\d+)?|(?<![\p{L}\d])[.٫]\d+`;

const TOKEN = new RegExp(
  [
    `(?<quantity>${NUMBER})`,
    String.raw`(?<word>\p{L}[\p{L}\p{M}]*)`,
    // "900/-"
    String.raw`(?<suffix>\/-)`,
    `(?<currency>[$€£₹])`,
    `(?<percent>[%٪])`,
    `(?<dash>[-–—−])`,
    `(?<sign>[:=+])`,
    String.raw`(?<space>[\t${SPACE}]+)`,
    `(?<other>[^])`,
  ].join('|'),
  'gu'
);

/** A number with its multiplier, and the unit found for it so far. */
interface Quantity {
  type: 'quantity';
  text: string;
  raw: number;
  multiplier: number | null;
  unit: AmountKind | null;
  /** The unit is written before the number ("AED 500"). */
  unitBefore: boolean;
  /** No space between it and what stands before it. */
  attached: boolean;
  /** Seven digits or more without separators: a phone number or an id. */
  longId: boolean;
}

interface Mark {
  type:
    | 'currency'
    | 'suffix'
    | 'percent'
    | 'multiplier'
    | 'dash'
    | 'sign'
    | 'to'
    | 'and'
    | 'between'
    | 'other';
  text: string;
  attached: boolean;
}

type Item = Quantity | Mark;

function wordType(word: string): Mark['type'] {
  if (CURRENCY_WORDS.has(word)) return 'currency';
  if (PERCENT_WORDS.has(word)) return 'percent';
  if (MULTIPLIER_OF.has(word)) return 'multiplier';
  if (RANGE_WORDS.has(word)) return 'to';
  if (BETWEEN_WORDS.has(word)) return 'between';
  if (AND_WORDS.has(word)) return 'and';
  return 'other';
}

function newQuantity(text: string, attached: boolean): Quantity {
  const plain = text
    .replace(new RegExp(GROUP_MARK, 'gu'), '')
    .replace(/٫/gu, '.');
  return {
    type: 'quantity',
    text,
    raw: Number(plain),
    multiplier: null,
    unit: null,
    unitBefore: false,
    attached,
    longId: /^\d{7,}/u.test(text),
  };
}

/** The text as quantities and the marks around them, without spaces. */
function readItems(text: string): Item[] {
  const items: Item[] = [];
  let attached = true;
  for (const m of amountText(text).matchAll(TOKEN)) {
    const written = m[0];
    const group = Object.entries(m.groups!).find(
      ([name, value]) => name !== 'mark' && value !== undefined
    )![0];
    if (group === 'space') {
      attached = false;
      continue;
    }
    if (group === 'quantity') {
      items.push(newQuantity(written, attached));
    } else {
      const type =
        group === 'word'
          ? wordType(written.toLowerCase())
          : (group as Mark['type']);
      items.push({ type, text: written, attached });
    }
    attached = true;
  }
  return joinMultipliers(items);
}

/** "50" and "k" are one quantity; so is "2-million". */
function joinMultipliers(items: readonly Item[]): Item[] {
  const out: Item[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    out.push(item);
    if (item.type !== 'quantity') continue;
    const at = items[i + 1]?.type === 'dash' ? i + 2 : i + 1;
    const next = items[at];
    if (next?.type !== 'multiplier') continue;
    const word = next.text.toLowerCase();
    const sure =
      next.attached ||
      !UNSURE_MULTIPLIERS.has(word) ||
      items[i - 1]?.type === 'currency' ||
      items[at + 1]?.type === 'currency';
    if (!sure) continue;
    item.multiplier = MULTIPLIER_OF.get(word)!;
    item.text += next.attached ? next.text : ` ${next.text}`;
    i = at;
  }
  return out;
}

/** Four decimals: 1.1 million is 1100000, not 1100000.0000000001. */
function valueOf(q: Quantity): number {
  return Number((q.raw * (q.multiplier ?? 1)).toFixed(4));
}

function setUnit(q: Quantity, unit: AmountKind, before: boolean): void {
  q.unit = unit;
  q.unitBefore = before;
}

/** The quantity beside a currency; ":", "=", "+" and "-" may stand
 *  between them, and then it is not `plain`. */
function beside(
  items: readonly Item[],
  at: number,
  step: 1 | -1
): { q: Quantity; at: number; plain: boolean } | null {
  let i = at + step;
  while (items[i]?.type === 'sign' || items[i]?.type === 'dash') i += step;
  const q = items[i];
  return q?.type === 'quantity' ? { q, at: i, plain: i === at + step } : null;
}

/** A currency belongs to the number before it or the one after it. */
function assignCurrency(items: readonly Item[], at: number): void {
  const left = beside(items, at, -1);
  const right = beside(items, at, 1);
  if (!left || left.q.unit) {
    if (right) setUnit(right.q, 'money', true);
    return;
  }
  // "500 AED", "500 AED 3%", "100 AED 500 USD"
  const afterRight = right && items[right.at + 1]?.type;
  if (!right || afterRight === 'percent' || afterRight === 'currency') {
    setUnit(left.q, 'money', false);
    return;
  }
  let isLeft: boolean;
  let isRight: boolean;
  if (left.plain !== right.plain) {
    // "500 AED - 2 days" against "Plan 2: AED 500"
    isLeft = left.plain;
    isRight = right.plain;
  } else {
    // "500 AED 2 days", "Plan 2 AED 500": the larger one, and both when
    // either could be the amount.
    const l = valueOf(left.q);
    const r = valueOf(right.q);
    isLeft = l >= r || l >= MIN_BARE_AMOUNT;
    isRight = r > l || r >= MIN_BARE_AMOUNT;
  }
  if (isLeft) setUnit(left.q, 'money', false);
  if (isRight) setUnit(right.q, 'money', true);
}

function assignPercent(items: readonly Item[], at: number): void {
  const before = items[at - 1];
  const after = items[at + 1];
  if (before?.type === 'quantity') setUnit(before, 'percent', false);
  // "%3", as Arabic text often has it.
  else if (after?.type === 'quantity' && after.attached) {
    setUnit(after, 'percent', true);
  }
}

function assignUnits(items: readonly Item[]): void {
  items.forEach((item, i) => {
    const before = items[i - 1];
    if (item.type === 'currency') assignCurrency(items, i);
    if (item.type === 'percent') assignPercent(items, i);
    if (item.type === 'suffix' && before?.type === 'quantity') {
      setUnit(before, 'money', false);
    }
  });
  for (const item of items) {
    // "a balance of 50k"
    if (item.type === 'quantity' && item.multiplier && !item.unit) {
      setUnit(item, 'money', false);
    }
  }
}

const isUnit = (item: Item | undefined) =>
  item?.type === 'currency' || item?.type === 'percent';

/** The other end of the range that starts at `at`, if one does. */
function rangeEnd(
  items: readonly Item[],
  at: number
): { q: Quantity; dash: boolean } | null {
  const opener = isUnit(items[at - 1]) ? items[at - 2] : items[at - 1];
  let i = at + 1;
  if (isUnit(items[i])) i++;
  const link = items[i]?.type;
  const links =
    link === 'dash' ||
    link === 'to' ||
    (link === 'and' && opener?.type === 'between');
  if (!links) return null;
  i++;
  if (isUnit(items[i])) i++;
  const q = items[i];
  return q?.type === 'quantity' ? { q, dash: link === 'dash' } : null;
}

/** "AED 500-900", "1-2 million", "3 to 9%": both ends carry the unit
 *  and the multiplier. A range goes up: "AED 500 - 2 days" is none. */
function shareInRange(from: Quantity, to: Quantity, dash: boolean): void {
  if (
    to.multiplier &&
    !from.multiplier &&
    from.unit !== 'percent' &&
    from.raw <= to.raw
  ) {
    from.multiplier = to.multiplier;
  }
  if (!from.unit && to.unit) {
    // "Plan 1 - AED 500"
    const label = dash && to.unitBefore && from.raw < MIN_BARE_AMOUNT;
    if (!label) setUnit(from, to.unit, false);
  } else if (
    from.unit &&
    !to.unit &&
    (from.unit === 'money' || from.unitBefore) &&
    valueOf(to) >= valueOf(from)
  ) {
    setUnit(to, from.unit, from.unitBefore);
  }
}

function quantitiesIn(text: string): Quantity[] {
  const items = readItems(text);
  assignUnits(items);
  items.forEach((item, i) => {
    if (item.type !== 'quantity') return;
    const end = rangeEnd(items, i);
    if (end) shareInRange(item, end.q, end.dash);
  });
  return items.filter((i): i is Quantity => i.type === 'quantity');
}

/** The amounts of money and percentages a text states. */
export function amountsIn(text: string): Amount[] {
  return quantitiesIn(text).flatMap((q) =>
    q.unit ? [{ kind: q.unit, value: valueOf(q), text: q.text }] : []
  );
}

/** A bare number below this ("5 working days") never vouches for money. */
const MIN_BARE_AMOUNT = 100;

/** The business says something costs nothing. "Free zone", "feel free"
 *  and "toll-free" do not say so. */
const FREE =
  /(?<!\p{L})(?:(?<!feel |toll[ -])free(?![ -]?(?:zone|trade|to\s))|no fees?|without fees?|zero)(?!\p{L})|مجاني|مجانا|(?:بدون|بلا) رسوم/iu;

const amountKey = (kind: AmountKind, value: number) => `${kind}:${value}`;

/** The amounts in `reply` that none of the sources holds, as written. */
export function unknownAmounts(reply: string, from: AmountSources): string[] {
  // An idiom: "100% online".
  const known = new Set([amountKey('percent', 100)]);
  const customer = [...from.earlierCustomerTexts, from.customerText];
  for (const text of [...from.sources, ...customer]) {
    for (const a of amountsIn(text)) known.add(amountKey(a.kind, a.value));
  }
  for (const text of from.sources) {
    // A price table often names no currency: in the business's own text a
    // bare number may stand for money, never for a percentage.
    const bare = quantitiesIn(text).filter((q) => !q.unit && !q.longId);
    for (const q of bare) {
      if (q.raw >= MIN_BARE_AMOUNT) known.add(amountKey('money', q.raw));
    }
    if (
      bare.some((q) => q.raw === 0) ||
      FREE.test(text.replace(INVISIBLE, ''))
    ) {
      known.add(amountKey('money', 0)).add(amountKey('percent', 0));
    }
  }
  const unknown = amountsIn(reply)
    .filter((a) => !known.has(amountKey(a.kind, a.value)))
    .map((a) => a.text);
  return [...new Set(unknown)];
}

// ------------------------------------------------------------------
// Length and questions
// ------------------------------------------------------------------

/** Words: tokens with a letter or digit, links counted as one. */
export function wordCount(text: string): number {
  return text.split(/\s+/u).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

/** Questions: runs of `?`/`؟`, links left out ("?id=" is not a question). */
export function questionCount(text: string): number {
  return count(text.replace(LINK, ' '), /[?؟]+/gu);
}

// ------------------------------------------------------------------
// Language
// ------------------------------------------------------------------

const ARABIC_LETTER = /[ء-يٱ-ۓۺ-ۿ]/gu;
const LATIN_LETTER = /[A-Za-z]/g;
/** Letters of Urdu and Persian that Arabic does not have. */
const URDU_OR_PERSIAN = /[ٹڈڑںےہھگچپژکی]/u;
/** Fewer letters than this in a turn: judged by the earlier ones. */
const MIN_LETTERS_TO_JUDGE = 12;
/** Least share of Arabic letters in a reply to an Arabic customer: bank
 *  and product names stay Latin. */
const MIN_ARABIC_SHARE = 0.3;
/**
 * Latin text with none of these may be a name. "bank" and "company" are
 * left out: "Al Noor Trading Company" is a name too.
 */
const ENGLISH_WORD =
  /\b(?:the|is|are|you|what|how|please|need|want|can|account|open|yes|no|thanks|ok|hello|hi|when|where|much|documents|my|me|we|i|do|for)\b/iu;

function letters(text: string): { arabic: number; latin: number } {
  return {
    arabic: count(text, ARABIC_LETTER),
    latin: count(text, LATIN_LETTER),
  };
}

const withoutLinks = (text: string) =>
  text.replace(LINK, ' ').replace(EMAIL, ' ');

type CustomerLanguage = 'arabic' | 'english' | 'not_judged';

/** The language one message is in; null when it does not tell. */
function languageOf(message: string): CustomerLanguage | null {
  const text = withoutLinks(message);
  if (URDU_OR_PERSIAN.test(text) || looksArabizi(text)) return 'not_judged';
  const { arabic, latin } = letters(text);
  if (arabic + latin < MIN_LETTERS_TO_JUDGE) return null;
  // An Arabic sentence may quote a longer Latin name.
  if (latin > arabic && ENGLISH_WORD.test(text)) return 'english';
  return arabic > 0 ? 'arabic' : null;
}

/** From the open turn, else the newest earlier message that tells. */
function customerLanguage(from: AmountSources): CustomerLanguage {
  const newestFirst = [
    from.customerText,
    ...[...from.earlierCustomerTexts].reverse(),
  ];
  for (const text of newestFirst) {
    const language = languageOf(text);
    if (language) return language;
  }
  return 'not_judged';
}

function languageFailure(input: ReplyProofInput): ReplyProofFailure | null {
  const language = customerLanguage(input);
  const { arabic, latin } = letters(withoutLinks(input.reply));
  if (language === 'arabic') {
    return arabic < MIN_ARABIC_SHARE * (arabic + latin)
      ? { rule: 'language', expected: 'arabic' }
      : null;
  }
  // An English customer: a reply that is almost all Arabic fails.
  return language === 'english' && arabic > 0 && latin < arabic / 4
    ? { rule: 'language', expected: 'not_arabic' }
    : null;
}

/** Every rule the reply breaks; empty when it passes. */
export function checkReplyProof(input: ReplyProofInput): ReplyProofFailure[] {
  const { reply, rules } = input;
  const failures: ReplyProofFailure[] = [];

  const lang = languageFailure(input);
  if (lang) failures.push(lang);

  if (rules.maxWords !== null) {
    const words = wordCount(reply);
    if (words > rules.maxWords) {
      failures.push({ rule: 'length', words, max: rules.maxWords });
    }
  }

  if (rules.maxQuestions !== null) {
    const questions = questionCount(reply);
    if (questions > rules.maxQuestions) {
      failures.push({ rule: 'questions', questions, max: rules.maxQuestions });
    }
  }

  const unknown = unknownAmounts(reply, input);
  if (unknown.length) failures.push({ rule: 'money', amounts: unknown });

  return failures;
}

/** The instruction a rewrite gets: what to fix, one line per rule. */
export function proofFeedback(failures: readonly ReplyProofFailure[]): string {
  const lines = failures.map((f) => {
    switch (f.rule) {
      case 'language':
        return f.expected === 'arabic'
          ? '- The customer wrote in Arabic: reply in Arabic.'
          : '- The customer wrote in English: reply in English.';
      case 'length':
        return `- Keep the reply to at most ${f.max} words (it had ${f.words}).`;
      case 'questions':
        return f.max === 0
          ? '- Do not ask the customer a question.'
          : `- Ask at most ${f.max} question${f.max === 1 ? '' : 's'} (it asked ${f.questions}).`;
      case 'money':
        return "- Do not state any price, fee, amount or rate that is not written in the knowledge excerpts, your instructions or the customer's own messages.";
    }
  });
  return `Your previous reply broke these rules:\n${lines.join('\n')}`;
}

/** The hand-off note's sentence: which rules a held reply broke. */
export function proofDetail(failures: readonly ReplyProofFailure[]): string {
  const parts = failures.map((f) => {
    switch (f.rule) {
      case 'language':
        return f.expected === 'arabic'
          ? 'it was not in Arabic though the customer wrote Arabic'
          : 'it was in Arabic though the customer wrote English';
      case 'length':
        return `it had ${f.words} words (limit ${f.max})`;
      case 'questions':
        return `it asked ${f.questions} questions (limit ${f.max})`;
      case 'money':
        return `it stated ${f.amounts.length === 1 ? 'an amount' : 'amounts'} not in the knowledge base, the AI instructions or the customer's messages (${f.amounts.join(', ')})`;
    }
  });
  return `the reply proof checklist held the drafted reply: ${parts.join('; ')}.`;
}
