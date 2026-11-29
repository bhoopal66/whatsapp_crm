/**
 * J8 candidates: the code, never the model, finds the values that could
 * be a trade licence number, its expiry date or the company's legal
 * name, by pattern. Each distinct value gets a marker (`L1`, `E1`, `N1`)
 * and is replaced by `[[L1]]` in the text sent, so the model picks a
 * marker by its context and the code copies the value it found. A value
 * is never generated, completed or corrected by the model.
 *
 * Dates of birth are masked before dates are looked for, so one can
 * never be offered as an expiry date.
 */
import { maskDob } from './mask';
import { MAX_SPANS, type SpanField } from './questions';

export interface Span {
  key: string;
  field: SpanField;
  value: string;
}

export interface MarkedText {
  /** The text with every candidate replaced by its marker (not yet masked). */
  text: string;
  spans: Span[];
}

const PREFIX: Record<SpanField, string> = {
  licence_no: 'L',
  expiry: 'E',
  legal_name: 'N',
};

// A licence number after its label (English or Arabic), or a token of the
// shapes UAE licences take (CN-1234567, 123456, 12345/2019, DED-...).
const LICENCE_LABELLED =
  /(?:\blicen[cs]e\s*(?:no\.?|number|#)|\bL\.?\s?No\.?|رقم\s+الرخصة)\s*[:\-]?\s*([A-Z0-9][A-Z0-9/.\-]{3,24})/giu;
const LICENCE_SHAPE = /\b(?:[A-Z]{2,4}-)?\d{5,10}(?:\/\d{2,4})?\b/g;
const DATE_SPAN =
  /\b(?:\d{1,2}[./-]\d{1,2}[./-](?:19|20)\d{2}|(?:19|20)\d{2}[./-]\d{1,2}[./-]\d{1,2}|\d{1,2}[\s-](?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[\s-](?:19|20)\d{2})\b/gi;
// A line naming a company: a legal-form word somewhere in it.
const LEGAL_FORM =
  /\b(?:l\.?\s?l\.?\s?c|fz-?llc|fzco|fze|fz|est(?:ablishment)?|trading|company|co\.|limited|ltd|plc|psc|pjsc|holding)\b|ذ\.م\.م|ش\.ذ\.م\.م|مؤسسة|شركة/iu;

function uniq(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    const t = v.trim();
    if (t.length < 2 || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

export function findSpans(text: string): Span[] {
  const { text: t } = maskDob(text);
  const licence = uniq([
    ...[...t.matchAll(LICENCE_LABELLED)].map((m) => m[1]!),
    ...[...t.matchAll(LICENCE_SHAPE)].map((m) => m[0]),
  ]).slice(0, MAX_SPANS);
  const expiry = uniq([...t.matchAll(DATE_SPAN)].map((m) => m[0])).slice(
    0,
    MAX_SPANS
  );
  const names = uniq(
    t
      .split(/\n+/)
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .filter((l) => l.length <= 120 && LEGAL_FORM.test(l))
      // the name itself, not its label
      .map((l) => l.replace(/^[^:]{1,40}:\s*/, ''))
  ).slice(0, MAX_SPANS);
  const out: Span[] = [];
  const add = (field: SpanField, values: string[]) =>
    values.forEach((value, i) =>
      out.push({ key: `${PREFIX[field]}${i + 1}`, field, value })
    );
  add('licence_no', licence);
  add('expiry', expiry);
  add('legal_name', names);
  return out;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Replaces every candidate by its marker, longest value first. */
export function markSpans(text: string): MarkedText {
  const { text: t } = maskDob(text);
  const spans = findSpans(t);
  let out = t;
  for (const s of [...spans].sort((a, b) => b.value.length - a.value.length))
    out = out.replace(new RegExp(escape(s.value), 'g'), `[[${s.key}]]`);
  // A span swallowed by a longer one is no longer in the text: drop it.
  const kept = spans.filter((s) => out.includes(`[[${s.key}]]`));
  return { text: out, spans: kept };
}

export const spansFor = (spans: Span[], field: SpanField): Span[] =>
  spans.filter((s) => s.field === field);
