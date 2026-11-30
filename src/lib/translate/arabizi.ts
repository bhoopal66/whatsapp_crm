/**
 * Arabizi: Arabic written in Latin letters, with digits for the sounds
 * Latin lacks (2=ء, 3=ع, 5=خ, 6=ط, 7=ح, 8=ق/غ, 9=ص). Common in Gulf
 * WhatsApp chats ("abi afta7 7sab", "shlonak", "wayed zain"), and until
 * now invisible to everything Arabic-aware here: Translate looked for
 * Arabic script, and the knowledge base searched for "7sab" literally.
 *
 * Pure, so every rule is tested:
 *   - looksArabizi: is a message Arabizi (not English with a "2nd")?
 *   - expandArabiziQuery: the English and Arabic search words for the
 *     banking terms it uses, appended to a knowledge-base query;
 *   - ARABIZI_PROMPT_NOTE: what a reply prompt is told when it is.
 */

/** A digit standing for a letter, inside a Latin word: "7sab", "ma3a", "9ba7". */
const DIGIT_LETTER = /[a-z][2356789]|[2356789][a-z]/i;
/** Ordinals, sizes and codes are English: 2nd, 3rd, 5th, 7pm, 5g, 9am, 2fa. */
const ENGLISH_DIGIT_WORD =
  /^\d*(st|nd|rd|th|am|pm|k|m|g|gb|mb|kg|km|x|fa|d|s)$|^[a-z]{1,3}\d{3,}$|^\d+[a-z]?\d+$/i;

/**
 * Gulf and general Arabic words in their usual Latin spellings. Kept to
 * words that are not also common English words.
 */
const ARABIZI_WORDS = new Set([
  'shlonak',
  'shlonik',
  'shlon',
  'shlonkum',
  'abi',
  'abgha',
  'aby',
  'abga',
  'wayed',
  'wajid',
  'zain',
  'zein',
  'mashallah',
  'inshallah',
  'inshalla',
  'insha',
  'allah',
  'wallah',
  'wallahi',
  'yalla',
  'yallah',
  'habibi',
  'habibti',
  'shukran',
  'shukrn',
  'marhaba',
  'mar7aba',
  'ahlan',
  'salam',
  'assalam',
  'alaikum',
  'alaykum',
  'ana',
  'inta',
  'enta',
  'inti',
  'enti',
  'ehna',
  'e7na',
  'ma3a',
  'ma3',
  'wain',
  'wein',
  'feen',
  'fain',
  'shu',
  'shoo',
  'esh',
  'aish',
  'kaif',
  'kef',
  'keef',
  'kam',
  'gedaish',
  'gaddesh',
  'leish',
  'laish',
  'lesh',
  'ba3d',
  'baad',
  'bukra',
  'bachir',
  'baachir',
  'alheen',
  'al7een',
  'hal7een',
  'halhin',
  'hala',
  'tayeb',
  'tayyib',
  'zeen',
  'akeed',
  'mafi',
  'mafee',
  'fi',
  'fee',
  'la2',
  'na3am',
  'aiwa',
  'eh',
  'ee',
  'hatha',
  'hadha',
  'hadi',
  'haadi',
  'hathi',
  'wa',
  'w',
  'min',
  'mn',
  'ila',
  'ela',
  '3ala',
  'ala',
  'ya',
  'sh',
  'chef',
  'chif',
  'abghi',
  'abgi',
  'ebgha',
  'ebi',
  'raja2an',
  'rajaan',
  'law',
  'samaht',
  'smaht',
  'mumkin',
  'momken',
  'mmkn',
  'bas',
  'khalas',
  '5alas',
  'khalaas',
]);
/** Words that are Arabizi only next to other Arabizi ("ana", "w", "fi"…). */
const WEAK_WORDS = new Set([
  'ana',
  'w',
  'wa',
  'fi',
  'fee',
  'min',
  'mn',
  'ya',
  'eh',
  'ee',
  'sh',
  'law',
  'bas',
  'ala',
  'kam',
  'hala',
  'chef',
]);

const LATIN_WORD = /[a-z0-9']+/gi;
const ARABIC = /\p{Script=Arabic}/u;

/**
 * Whether `text` reads as Arabizi: at least two signals (a digit used
 * as a letter, or an Arabizi word that is not a weak one), or one
 * strong signal in a short message whose every word is Arabizi-like.
 * Text in Arabic script is not Arabizi (it already has its own path).
 */
export function looksArabizi(text: string | null | undefined): boolean {
  if (!text || ARABIC.test(text)) return false;
  const words = (text.toLowerCase().match(LATIN_WORD) ?? []).map((w) =>
    w.replace(/'/g, '')
  );
  if (words.length === 0) return false;
  let strong = 0;
  let weak = 0;
  for (const w of words) {
    const digitLetter =
      /[a-z]/.test(w) && DIGIT_LETTER.test(w) && !ENGLISH_DIGIT_WORD.test(w);
    if (digitLetter || (ARABIZI_WORDS.has(w) && !WEAK_WORDS.has(w)))
      strong += 1;
    else if (WEAK_WORDS.has(w)) weak += 1;
  }
  if (strong >= 2) return true;
  return strong === 1 && weak >= 1;
}

/**
 * Banking terms as Gulf customers type them in Latin letters, with the
 * English and Arabic words a knowledge base is written in. Keys are
 * normalised spellings (see `normalise`).
 */
const TERMS: ReadonlyArray<[RegExp, string]> = [
  [/^(7|h)e?sa+b(at)?$|^(7|h)isabat$/, 'account حساب'],
  [/^(g|q|k)ar(6|d|th|z)$|^(g|q)roo?d$/, 'loan قرض'],
  [/^(ra|r)a?t(e|i)b$|^rawat(e|i)b$|^salary$/, 'salary راتب'],
  [/^b(i|e)?(6|t)a+(g|q)a$|^ba(6|t)a(g|q)a$/, 'card بطاقة'],
  [/^tam(w|oo?)(ee|i)l$/, 'finance تمويل'],
  [/^ru?s(oo|u)m$/, 'fees رسوم'],
  [/^(k|c)ash(f|ef)$/, 'statement كشف'],
  [/^ru5(s|9)a$|^rukh(s|9)a$|^ro5sa$/, 'trade licence رخصة'],
  [/^jawaa?z$/, 'passport جواز'],
  [/^ha?w(e|i)yy?a$|^hawiyah$/, 'Emirates ID هوية'],
  [/^shar(i|e)ka$|^sharikat$/, 'company شركة'],
  [/^t(i|e)jaa?ri$/, 'business تجاري'],
  [/^(f|v)aa?(y|i)da$|^fa2ida$/, 'interest rate فائدة'],
  [/^(d|t)af3a$|^qes6$|^(g|q)is(6|t)$|^a(g|q)sa(6|t)$/, 'instalment قسط'],
  [/^(e|i)(9|s)tim(a|e)ra$|^estemara$/, 'application form استمارة'],
  [/^(m|)(g|q)(a|)dd?am$|^ta(g|q)dee?m$/, 'apply تقديم'],
  [/^(e|i)l(g|q)a2$|^elgha$/, 'cancel إلغاء'],
  [/^t(a|e)(7|h)weel$|^t(a|e)(7|h)wil$/, 'transfer تحويل'],
];

const normalise = (w: string) => w.toLowerCase().replace(/[^a-z0-9]/g, '');

/** The English and Arabic search words for the banking terms in `text`. */
export function arabiziSearchTerms(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.match(LATIN_WORD) ?? []) {
    const w = normalise(raw);
    if (w.length < 3) continue;
    for (const [re, terms] of TERMS)
      if (re.test(w) && !out.includes(terms)) out.push(terms);
  }
  return out;
}

/**
 * A knowledge-base query with the search words for its Arabizi banking
 * terms appended; unchanged when the text is not Arabizi.
 */
export function expandArabiziQuery(query: string): string {
  if (!looksArabizi(query)) return query;
  const terms = arabiziSearchTerms(query);
  return terms.length ? `${query}\n${terms.join(' ')}` : query;
}

/** What a reply prompt is told when the customer writes Arabizi. */
export const ARABIZI_PROMPT_NOTE =
  'The customer writes Arabic in Latin letters and digits (Arabizi, common in the Gulf: 2=ء, 3=ع, 5=خ, 6=ط, 7=ح, 8=ق, 9=ص; for example "abi afta7 7sab" means "I want to open an account"). ' +
  'Read it as Arabic, Gulf dialect. Reply in clear, simple English unless the business context says to reply in Arabic; never imitate Arabizi spelling.';
