/**
 * A call's text as the trial keeps it: one entry per turn, with who spoke
 * (1, 2, … in the order they were first heard; null when the speech model
 * did not tell) and when. Pure.
 *
 * Together's `verbose_json` answer names the language in words
 * ("english"), gives `segments` (the text in pieces) and, asked to tell
 * the speakers apart, `speaker_segments` with a speaker id on each.
 */

export interface TrialLine {
  /** Speaker, from 1; null when unknown. */
  s: number | null;
  /** Seconds from the start of the call. */
  a: number;
  b: number;
  t: string;
}

export interface SpeechText {
  lines: TrialLine[];
  /** ISO 639-1, or null when the model named none we know. */
  language: string | null;
  /** The audio's length as the model measured it, which is what is billed. */
  seconds: number | null;
  speakers: number;
  words: number;
}

/** Pieces of one speaker this close together read as one turn. */
const JOIN_GAP_SECONDS = 1.5;
const JOIN_MAX_CHARS = 300;
const MAX_LINES = 4000;
const MAX_CHARS = 200_000;

/** Control characters, line separators and direction marks. The joiners
 *  U+200C and U+200D stay: Hindi and Malayalam words are spelled with them. */
const CONTROL =
  /[\p{Cc}\u{200b}\u{200e}\u{200f}\u{2028}-\u{202e}\u{2066}-\u{2069}]/gu;

const clean = (v: unknown): string =>
  typeof v === 'string'
    ? v.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim()
    : '';

/** Seconds as a number, or written as one ("8.47"); null for anything else. */
const seconds = (v: unknown): number | null => {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0
    ? Math.round(n * 100) / 100
    : null;
};

const rows = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v)
    ? v.filter(
        (x): x is Record<string, unknown> => !!x && typeof x === 'object'
      )
    : [];

/** Whisper answers with the language's English name. */
const LANGUAGES: Record<string, string> = {
  afrikaans: 'af',
  arabic: 'ar',
  bengali: 'bn',
  chinese: 'zh',
  dutch: 'nl',
  english: 'en',
  french: 'fr',
  german: 'de',
  greek: 'el',
  gujarati: 'gu',
  hebrew: 'he',
  hindi: 'hi',
  indonesian: 'id',
  italian: 'it',
  japanese: 'ja',
  kannada: 'kn',
  korean: 'ko',
  malay: 'ms',
  malayalam: 'ml',
  marathi: 'mr',
  nepali: 'ne',
  pashto: 'ps',
  persian: 'fa',
  polish: 'pl',
  portuguese: 'pt',
  punjabi: 'pa',
  russian: 'ru',
  sindhi: 'sd',
  sinhala: 'si',
  somali: 'so',
  spanish: 'es',
  swahili: 'sw',
  tagalog: 'tl',
  tamil: 'ta',
  telugu: 'te',
  thai: 'th',
  turkish: 'tr',
  ukrainian: 'uk',
  urdu: 'ur',
  uzbek: 'uz',
  vietnamese: 'vi',
};

export function languageCode(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  return LANGUAGES[s] ?? (/^[a-z]{2,3}$/.test(s) ? s : null);
}

export function countWords(text: string): number {
  return text.split(/\s+/u).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

/** The words of a speaker segment, when it carries no text of its own. */
const joinedWords = (v: unknown): string =>
  clean(
    rows(v)
      .map((w) => clean(w.word))
      .join(' ')
  );

/**
 * The answer as turns. With speakers, `speaker_segments` is the text; a
 * call where the model heard nobody apart falls back to `segments`, then
 * to the whole text as one turn.
 */
export function readSpeech(answer: unknown): SpeechText {
  const o = (answer && typeof answer === 'object' ? answer : {}) as Record<
    string,
    unknown
  >;
  const speakers = new Map<string, number>();
  const numberOf = (id: unknown): number | null => {
    if (typeof id !== 'string' || !id) return null;
    if (!speakers.has(id)) speakers.set(id, speakers.size + 1);
    return speakers.get(id)!;
  };

  let pieces: TrialLine[] = rows(o.speaker_segments)
    .map((x) => ({
      text: clean(x.text) || joinedWords(x.words),
      id: x.speaker_id,
      a: seconds(x.start) ?? 0,
      b: seconds(x.end) ?? seconds(x.start) ?? 0,
    }))
    .filter((x) => x.text)
    .map((x) => ({ s: numberOf(x.id), a: x.a, b: x.b, t: x.text }));
  if (pieces.length === 0)
    pieces = rows(o.segments)
      .map((x) => ({
        s: null,
        a: seconds(x.start) ?? 0,
        b: seconds(x.end) ?? seconds(x.start) ?? 0,
        t: clean(x.text),
      }))
      .filter((x) => x.t);
  const duration = seconds(o.duration);
  const whole = clean(o.text);
  if (pieces.length === 0 && whole)
    pieces = [{ s: null, a: 0, b: duration ?? 0, t: whole }];

  const lines: TrialLine[] = [];
  let chars = 0;
  for (const p of pieces) {
    chars += p.t.length;
    if (chars > MAX_CHARS) break;
    const last = lines.at(-1);
    if (
      last &&
      last.s === p.s &&
      p.a - last.b <= JOIN_GAP_SECONDS &&
      last.t.length + p.t.length < JOIN_MAX_CHARS
    ) {
      last.t = `${last.t} ${p.t}`;
      last.b = Math.max(last.b, p.b);
      continue;
    }
    if (lines.length === MAX_LINES) break;
    lines.push({ ...p });
  }
  return {
    lines,
    language: languageCode(o.language),
    // Without a length of its own: the end of the last piece heard.
    seconds: duration ?? pieces.at(-1)?.b ?? null,
    speakers: speakers.size,
    words: lines.reduce((n, l) => n + countWords(l.t), 0),
  };
}

/** Stored lines read back: anything that does not fit is left out. */
export function readLines(v: unknown): TrialLine[] {
  return rows(v).flatMap((x) => {
    const t = clean(x.t);
    if (!t) return [];
    const s = typeof x.s === 'number' && Number.isInteger(x.s) ? x.s : null;
    return [{ s, a: seconds(x.a) ?? 0, b: seconds(x.b) ?? 0, t }];
  });
}

/** The text for the chat model: "Speaker 1: …", one turn per line. */
export function linesToText(lines: readonly TrialLine[]): string {
  return lines
    .map((l) => (l.s === null ? l.t : `Speaker ${l.s}: ${l.t}`))
    .join('\n');
}
