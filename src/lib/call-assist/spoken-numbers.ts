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
 * nobody: amounts ("125,000", "fifty thousand", "पचास हज़ार"), rates,
 * percentages, clock times, dates with slashes, years, and numbers that
 * count days, months or minutes. In doubt it masks.
 *
 * Best effort by nature: a number misheard as ordinary words is not found.
 * Pure; linear in the text.
 */
import { asciiDigit } from '@/lib/memory/redact';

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

// ---------- The words ----------

const words = (s: string) => s.trim().split(/\s+/);

/** One digit each, in the language's own words and in English written in
 *  its script. Spellings the recogniser really wrote are in here too. The
 *  Indian scripts are folded into one (`fold`), so a word that several
 *  languages share is listed once. */
const ONE_DIGIT = words(`
  zero o oh nought one two three four five six seven eight nine
  ek teen chaar char paanch panch chhe chah saat aath nau
  sero isa dalawa tatlo apat lima anim pito walo siyam
  zéro un deux trois quatre cinq sept huit neuf
  ноль нуль один два три четыре пять шесть семь восемь девять
  शून्य सिफर शफर पपर जीरो जेरो झीरो सेरो एक दो तीन चार पांच पाच छह छः छ छे सात आठ आट नौ
  पच दोन सहा नऊ दुई वन ओन टू थ्री त्री फोर फौर फाइव सिक्स सेवन सेवम एट आइट एइट एयिट नाइन
  नयन नान नीन नन ओह
  صفر سفر زيرو واحد واحدة اثنان اثنين اتنين ثنين ثلاثة ثلاث تلاتة تلات اربعة
  اربع خمسة خمس ستة ست سبعة سبع ثمانية ثمان تمانية تمنية تسعة تسع
  زیرو ایک دو تین چار پانچ چھ چھے سات آٹھ نو ون ٹو تھری فور فائیو سکس سیون ایٹ نائن
  یک سه چهار پنج شش هفت هشت نه یو دوه درې څلور پنځه شپږ اووه اته نهه
  പൂജ്യം സീറോ ഒന്ന് രണ്ട് മൂന്ന് നാല് അഞ്ച് ആറ് ഏഴ് എട്ട് ഒമ്പത് ഒൻപത്
  വൺ ഫൂർ ഫൈവ് ഫീവ് എയ്റ്റ് ഏറ്റ് നൈൻ
  பூஜ்ஜியம் பூஜ்யம் சைபர் சீரோ ஒன்று ஒண்ணு இரண்டு ரெண்டு மூன்று மூணு நான்கு ஐந்து அஞ்சு
  ஆறு ஏழு ஒன்பது ஒம்பது ஒம்போது திரீ போர் பைவ் சிக்ஸ் செவன் எய்ட் ஏஐட்
  సున్నా ఒకటి రెండు మూడు నాలుగు ఐదు ఏడు ఎనిమిది తొమ్మిది సెవెన్
  పూజి పూజియం రండు నాలి అంజ అంజి ఉన్డు ఇరందు ఇరండు ఆఇందు ఉన్పదు నాయేన్
  ಸೊನ್ನೆ ಒಂದು ಎರಡು ಮೂರು ನಾಲ್ಕು ಏಳು ಒಂಬತ್ತು
  দুই ছয় নয় ওয়ান ফাইভ সেভেন
  બે ત્રણ નવ
  ਇੱਕ ਪੰਜ ਸੱਤ ਅੱਠ ਨੌਂ ਸਿਕਸ
  බින්දුව බිංදුව එක දෙක තුන හතර පහ හය හත අට නවය
`);

/** 10 to 99: two digits each. */
const TWO_DIGITS = words(`
  ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen
  twenty thirty forty fourty fifty sixty seventy eighty ninety
  दस ग्यारह बारह तेरह चौदह पंद्रह पन्द्रह सोलह सत्रह अठारह उन्नीस बीस इक्कीस बाईस तेईस
  चौबीस पच्चीस छब्बीस सत्ताईस अट्ठाईस अठाईस उनतीस तीस इकतीस बत्तीस तैंतीस चौंतीस पैंतीस
  छत्तीस सैंतीस अड़तीस उनतालीस चालीस इकतालीस बयालीस ब्यालीस तैंतालीस चौवालीस चवालीस
  पैंतालीस छियालीस सैंतालीस अड़तालीस उनचास पचास इक्यावन बावन तिरपन तिरेपन चौवन पचपन
  छप्पन सत्तावन अट्ठावन अठावन उनसठ साठ इकसठ बासठ तिरसठ चौंसठ पैंसठ छियासठ सड़सठ अड़सठ
  उनहत्तर सत्तर इकहत्तर बहत्तर तिहत्तर चौहत्तर पचहत्तर छिहत्तर सतहत्तर अठहत्तर अठत्तर
  उन्यासी उनासी अस्सी इक्यासी बयासी तिरासी चौरासी पचासी छियासी सत्तासी अट्ठासी अठासी नवासी
  नब्बे इक्यानवे बानवे तिरानवे चौरानवे पचानवे पंचानवे छियानवे सत्तानवे अट्ठानवे अठानवे
  निन्यानवे
  टेन इलेवन ट्वेल्व थर्टीन फोर्टीन फिफ्टीन सिक्सटीन सेवनटीन एटीन नाइनटीन
  ट्वेंटी ट्वेन्टी थर्टी फोर्टी फिफ्टी सिक्सटी सेवंटी सेवेंटी एटी नाइंटी नाइन्टी
  عشرة عشر عشرين عشرون ثلاثين ثلاثون تلاتين اربعين اربعون خمسين خمسون ستين ستون
  سبعين سبعون ثمانين ثمانون تمانين تسعين تسعون
  دس بیس تیس چالیس پچاس ساٹھ ستر اسی نوے
  പത്ത് പതിനൊന്ന് പന്ത്രണ്ട് പതിമൂന്ന് പതിനാല് പതിനഞ്ച് പതിനാറ് പതിനേഴ് പതിനെട്ട്
  പത്തൊമ്പത് ഇരുപത് മുപ്പത് നാൽപത് നാല്പത് അമ്പത് അൻപത് അറുപത് എഴുപത് എൺപത് തൊണ്ണൂറ്
  பத்து பதினொன்று பன்னிரண்டு பதிமூன்று பதினான்கு பதினைந்து பதினாறு பதினேழு பதினெட்டு
  பத்தொன்பது இருபது முப்பது நாற்பது ஐம்பது அறுபது எழுபது எண்பது தொண்ணூறு
`);

/** Malayalam and Tamil glue the tens to what follows ("ഇരുപത്തിയഞ്ച്"). */
const TWO_DIGIT_STEMS = words(`
  ഇരുപത്തി മുപ്പത്തി നാൽപത്തി നാല്പത്തി അമ്പത്തി അൻപത്തി അറുപത്തി എഴുപത്തി എൺപത്തി തൊണ്ണൂറ്റി
  இருபத்தி முப்பத்தி நாற்பத்தி ஐம்பத்தி அறுபத்தி எழுபத்தி எண்பத்தி தொண்ணூற்றி
`);

/** "double seven" is two digits: one here, one for the seven. */
const DOUBLE = words('double डबल ڈبل دبل ഡബിൾ டபுள் டபிள் డబుల్ ಡಬಲ್ ডাবল ડબલ ਡਬਲ');
const TRIPLE = words('triple treble ट्रिपल ट्रिबल तिबल ٹرپل ട്രിപ്പിൾ ட்ரிபிள்');

/** What either side says between two groups of digits. It does not end a
 *  number, however often it comes, and is no digit that was misheard. */
const ASIDES = words(`
  yes yeah yep ok okay right correct sir madam maam hmm
  हां जी ठीक है ओके ओकाय सर सिर अच्छा मैडम राइट
  نعم ايوه ايوا تمام طيب اوكي اوكيه صح
  ہاں ٹھیک ہے اوکے سر اچھا
  ശരി അതെ ഓക്കെ സാർ സർ
  சரி ஆமா ஆமாம் சார் சர்
  సరి సార్ సా
  да
`);

/** Right after a number, one of these makes it an amount or a duration. */
const UNITS = words(`
  hundred thousand lakh lakhs lac crore million billion percent dirham dirhams aed dhs
  rupees rupee dollar dollars usd minute minutes hour hours day days week weeks month
  months year years oclock am pm times people employees th st nd rd
  सौ हजार लाख करोड़ अरब मिलियन हंड्रेड थाउजेंड थाउसंड परसेंट प्रतिशत दिरहम दिरहाम दिरम रुपये
  रुपए रुपया मिनट घंटे घंटा दिन दिनों हफ्ते महीने महीना महीनों मंथ साल इयर बजे बार लोग
  مية مئة مائة ميتين الف الفين الاف مليون مليار بالمية بالمئة درهم دراهم دقيقة دقايق دقائق
  ساعة ساعات يوم ايام اسبوع شهر شهور اشهر سنة سنين سنوات
  سو ہزار لاکھ کروڑ فیصد روپے منٹ گھنٹے دن مہینے سال بجے
  നൂറ് ആയിരം ലക്ഷം കോടി ശതമാനം ദിർഹം രൂപ മിനിറ്റ് മണിക്കൂർ ദിവസം മാസം വർഷം മണി
  நூறு ஆயிரம் லட்சம் இலட்சம் கோடி சதவீதம் திர்ஹாம் ரூபாய் நிமிடம் மணி நாள் நாட்கள் மாதம்
  வருடம்
`);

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

const DIGITS_OF = new Map<string, number>([
  ...TWO_DIGITS.map((w) => [fold(w), 2] as const),
  ...TRIPLE.map((w) => [fold(w), 2] as const),
  ...DOUBLE.map((w) => [fold(w), 1] as const),
  ...ONE_DIGIT.map((w) => [fold(w), 1] as const),
]);
const UNIT_WORDS = new Set(UNITS.map(fold));
const ASIDE_WORDS = new Set(ASIDES.map(fold));
const STEMS = TWO_DIGIT_STEMS.map(fold);
const ARABIC_AND = '\u{648}';

/** The number words long enough to be recognised inside another word, by
 *  their first letter, longest first. Not English: it is written apart. */
const INSIDE = new Map<string, string[]>();
for (const w of [...DIGITS_OF.keys()].sort((a, b) => b.length - a.length))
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
 *  unit: makes the number right before it an amount; aside: "okay sir";
 *  word: anything else. */
type Kind = 'number' | 'amount' | 'unit' | 'aside' | 'word';

interface Token {
  start: number;
  end: number;
  kind: Kind;
  digits: number;
  /** A plain number word or written digits, not words run together. */
  sure: boolean;
  /** Written like a year: 1990, 2026. */
  year: boolean;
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
/** 3.75, 0.5, 12.5: a rate. A leading zero otherwise is a phone number's. */
const DECIMAL = /^(?:0|[1-9]\d{0,2}(?:,\d{3})*|[1-9]\d{3,5})\.\d{1,2}$/;
/** 125,000 and 1,250,000; but 501,234,567 is a number given commas. */
const GROUPED = /^[1-9]\d{0,2}(?:,\d{3}|(?:,\d{3}){0,2},000)$/;
/** 1500000: at most three figures and noughts. */
const ROUND = /^[1-9]\d{0,2}0{3,7}$/;
const ROUND_LONGEST = 8;

function numeralToken(text: string, start: number, end: number): Token {
  const raw = text
    .slice(start, end)
    .replace(/\p{Nd}/gu, (c) => asciiDigit(c.codePointAt(0)!));
  const digits = raw.replace(/\D/g, '');
  const before = text[start - 1] ?? '';
  const joined = (sep: string) =>
    (text[end] === sep && DIGIT.test(text[end + 1] ?? '')) ||
    (before === sep && DIGIT.test(text[start - 2] ?? ''));
  const amount =
    GROUPED.test(raw) ||
    (DECIMAL.test(raw) && before !== '.') ||
    (ROUND.test(raw) &&
      raw.length <= ROUND_LONGEST &&
      raw.length >= MIN_DIGITS) ||
    joined(':') ||
    joined('/') ||
    (before !== '' && '$€£₹'.includes(before)) ||
    /^\s?%/.test(text.slice(end, end + 2));
  return {
    start,
    end,
    kind: amount ? 'amount' : 'number',
    digits: digits.length,
    sure: true,
    year: YEAR.test(raw),
  };
}

function wordToken(text: string, start: number, end: number): Token {
  const raw = text.slice(start, end);
  const w = fold(raw);
  const known = HAN.test(raw)
    ? raw.length
    : (DIGITS_OF.get(w) ??
      // Arabic joins "and" to the next word: five-and-twenty.
      (w.startsWith(ARABIC_AND) ? DIGITS_OF.get(w.slice(1)) : undefined) ??
      (STEMS.some((s) => w.startsWith(s)) ? 2 : 0));
  const other = known
    ? null
    : UNIT_WORDS.has(w)
      ? ('unit' as const)
      : ASIDE_WORDS.has(w)
        ? ('aside' as const)
        : null;
  const digits = known || (other ? 0 : gluedDigits(w));
  return {
    start,
    end,
    kind: other ?? (digits ? 'number' : 'word'),
    digits,
    sure: known > 0,
    year: false,
  };
}

/** An amount has at most this many words before its unit ("one twenty
 *  five thousand"); more is a number, and the next sentence after it. */
const AMOUNT_WORDS = 3;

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
    if (t.kind !== 'unit') return;
    let first = i;
    while (
      out[first - 1]?.kind === 'number' &&
      /^[\s-]*$/.test(text.slice(out[first - 1]!.end, out[first]!.start))
    )
      first--;
    if (i - first > AMOUNT_WORDS) return;
    for (let j = first; j < i; j++) out[j]!.kind = 'amount';
  });
  return out;
}

// ---------- The runs ----------

interface Run {
  first: number;
  last: number;
  digits: number;
  sure: number;
  /** How many of the sure ones were said or written on their own. */
  ones: number;
  /** Digits of its last part: what the next part is compared with. */
  tail: number;
  /** Nothing but years: "2025 and 2026". */
  years: boolean;
}

/** However much is said in between, a number is not read out over more
 *  words than this from one digit to the next. */
const LONGEST_GAP = 10;

/** How many ordinary words stand between two runs, asides not counted.
 *  Infinity when they cannot be one number: an amount or a unit ends it. */
function wordsBetween(a: Run, b: Run, tokens: readonly Token[]): number {
  if (b.first - a.last - 1 > LONGEST_GAP) return Infinity;
  let n = 0;
  for (let i = a.last + 1; i < b.first; i++) {
    const { kind } = tokens[i]!;
    if (kind === 'word') n++;
    else if (kind !== 'aside') return Infinity;
  }
  return n;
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
      first: i,
      last: i,
      digits: t.digits,
      sure: t.sure ? t.digits : 0,
      ones: t.sure && t.digits === 1 ? 1 : 0,
      tail: t.digits,
      years: t.year,
    };
    const last = parts[parts.length - 1];
    const between = last ? wordsBetween(last, next, tokens) : Infinity;
    if (!last || between > 1) {
      parts.push(next);
      return;
    }
    const misheard =
      tokens[last.last]!.digits === 1 && next.digits === 1 ? between : 0;
    last.digits += next.digits + misheard;
    last.sure += next.sure;
    last.ones += next.ones;
    last.tail = last.digits;
    last.last = next.last;
    last.years &&= next.years;
  });

  // Part by part: a number is read in twos, threes and fours, with more
  // said in between than one word.
  const runs: Run[] = [];
  for (const next of parts) {
    const last = runs[runs.length - 1];
    const least = last ? Math.min(last.tail, next.digits) : 0;
    const allowed = least >= 3 ? 4 : least === 2 ? 2 : 1;
    if (!last || wordsBetween(last, next, tokens) > allowed) {
      runs.push({ ...next });
      continue;
    }
    last.last = next.last;
    last.digits += next.digits;
    last.sure += next.sure;
    last.ones += next.ones;
    last.tail = next.digits;
    last.years &&= next.years;
  }

  let out = '';
  let at = 0;
  for (const r of runs) {
    const enough = r.digits >= MIN_DIGITS || r.ones >= MIN_ONE_BY_ONE;
    if (!enough || r.sure < SURE_DIGITS || r.years) continue;
    out += text.slice(at, tokens[r.first]!.start) + SPOKEN_NUMBER_MASK;
    at = tokens[r.last]!.end;
  }
  return out + text.slice(at);
}
