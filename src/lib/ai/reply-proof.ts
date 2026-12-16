/**
 * The reply proof checklist (migration 439): fixed rules a reply the
 * model wrote must pass before the auto-reply sends it. The idea is the
 * "proof" step of a playbook: the agent checks its own work against a
 * written definition of done before anything goes out. TypeSafe's
 * guardrail judges safety; this checks the workspace's house rules, with
 * no model and no I/O, so it costs nothing and never fails open.
 *
 *   language   a customer writing Arabic script gets Arabic, one writing
 *              English (Latin letters that are not Arabizi) does not get
 *              an all-Arabic reply. Short turns ("ok", "hi") and Arabizi
 *              are not judged: the bot's own rule for Arabizi is English
 *              unless the instructions say otherwise (docs/ai-agent.md).
 *   length     at most `maxWords` words (null = no rule).
 *   questions  at most `maxQuestions` questions, counted as runs of `?`
 *              or `؟` outside links (null = no rule).
 *   money      every amount next to a currency, and every percentage, must
 *              appear in the sources the prompt gave the model (knowledge
 *              excerpts, the AI instructions): a price or rate the bot
 *              made up never reaches a customer.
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

export interface ReplyProofInput {
  /** The customer's open turn the reply answers. */
  customerText: string;
  /** The reply the model wrote. */
  reply: string;
  /** Text the model was allowed to take facts from. */
  sources: readonly string[];
  rules: ReplyProofRules;
}

const ARABIC_LETTER = /[ء-يٱ-ۓۺ-ۿ]/gu;
const LATIN_LETTER = /[A-Za-z]/g;
/** Fewer letters than this in the customer's turn: language not judged. */
const MIN_LETTERS_TO_JUDGE = 4;
const LINK = /\b(?:https?:\/\/|www\.)\S+/giu;

function count(text: string, re: RegExp): number {
  return text.match(re)?.length ?? 0;
}

/** Arabic-Indic and Persian digits as ASCII. */
function asciiDigits(text: string): string {
  return text
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
}

/** "5,000.50" / "5٬000" / "5 000" → "5000.5"; "05" → "5". */
function normaliseNumber(raw: string): string {
  const plain = asciiDigits(raw)
    .replace(/[,٬  ]/g, '')
    .replace(/٫/g, '.');
  const n = Number(plain);
  return Number.isFinite(n) ? String(n) : plain;
}

const NUMBER = String.raw`\d[\d,٬  ]*(?:[.٫]\d+)?`;
const CURRENCY = String.raw`(?:AED|USD|SAR|EUR|GBP|Dhs?\.?|dirhams?|درهم|دراهم|ريال|دولار|[$€£])`;
const MONEY_AFTER = new RegExp(
  String.raw`${CURRENCY}\s?(${NUMBER})(?:\s?(?:k|K|m|M|ألف|مليون))?`,
  'giu'
);
const MONEY_BEFORE = new RegExp(
  String.raw`(${NUMBER})\s?(?:k|K|m|M|ألف|مليون)?\s?${CURRENCY}`,
  'giu'
);
const PERCENT = new RegExp(
  String.raw`(${NUMBER})\s?(?:%|٪|percent|بالمئة|في المئة)`,
  'giu'
);
const ANY_NUMBER = new RegExp(NUMBER, 'gu');

/** The amounts and rates a text states, as written. */
export function moneyAmounts(text: string): string[] {
  const t = asciiDigits(text);
  const found = new Set<string>();
  for (const re of [MONEY_AFTER, MONEY_BEFORE, PERCENT]) {
    for (const m of t.matchAll(re)) found.add(m[1].trim());
  }
  return [...found];
}

function sourceNumbers(sources: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const s of sources) {
    for (const m of asciiDigits(s).matchAll(ANY_NUMBER)) {
      out.add(normaliseNumber(m[0].trim()));
    }
  }
  return out;
}

/** Words: tokens with a letter or digit, links counted as one. */
export function wordCount(text: string): number {
  return text.split(/\s+/u).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

/** Questions: runs of `?`/`؟`, links left out ("?id=" is not a question). */
export function questionCount(text: string): number {
  return count(text.replace(LINK, ' '), /[?؟]+/gu);
}

function languageFailure(
  customerText: string,
  reply: string
): ReplyProofFailure | null {
  const custArabic = count(customerText, ARABIC_LETTER);
  const custLatin = count(customerText, LATIN_LETTER);
  if (custArabic + custLatin < MIN_LETTERS_TO_JUDGE) return null;
  const replyArabic = count(reply, ARABIC_LETTER);
  const replyLatin = count(reply, LATIN_LETTER);
  if (custArabic > custLatin) {
    // An Arabic-script customer: a reply with no Arabic at all fails.
    return replyArabic === 0 && replyLatin > 0
      ? { rule: 'language', expected: 'arabic' }
      : null;
  }
  if (looksArabizi(customerText)) return null;
  // An English customer: a reply that is almost all Arabic fails.
  return replyArabic > 0 && replyLatin < replyArabic / 4
    ? { rule: 'language', expected: 'not_arabic' }
    : null;
}

/** Every rule the reply breaks; empty when it passes. */
export function checkReplyProof(input: ReplyProofInput): ReplyProofFailure[] {
  const { customerText, reply, sources, rules } = input;
  const failures: ReplyProofFailure[] = [];

  const lang = languageFailure(customerText, reply);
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

  const known = sourceNumbers(sources);
  const unknown = moneyAmounts(reply).filter(
    (a) => !known.has(normaliseNumber(a))
  );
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
        return '- Do not state any price, fee, amount or rate that is not written in the knowledge excerpts or your instructions.';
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
        return `it stated ${f.amounts.length === 1 ? 'an amount' : 'amounts'} not in the knowledge base (${f.amounts.join(', ')})`;
    }
  });
  return `the reply proof checklist held the drafted reply: ${parts.join('; ')}.`;
}
