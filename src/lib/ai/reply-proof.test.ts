import { describe, expect, it } from 'vitest';
import {
  amountsIn,
  checkReplyProof,
  proofDetail,
  proofFeedback,
  questionCount,
  wordCount,
  type ReplyProofRules,
} from './reply-proof';

const rules: ReplyProofRules = { maxWords: 60, maxQuestions: 1 };
const check = (
  customerText: string,
  reply: string,
  sources: string[] = [],
  r: ReplyProofRules = rules,
  earlierCustomerTexts: string[] = []
) =>
  checkReplyProof({
    customerText,
    earlierCustomerTexts,
    reply,
    sources,
    rules: r,
  });

describe('checkReplyProof', () => {
  it('passes a short English reply to an English question', () => {
    expect(
      check(
        'Hi, can you tell me more about the business account?',
        'Hi Ahmed, happy to help with the business account. Would a 15-minute call this week work for you?'
      )
    ).toEqual([]);
  });

  it('fails an English reply to an Arabic message', () => {
    expect(
      check(
        'مرحبا، كم سعر النظام؟',
        'Hi, pricing depends on your scope. How many users?'
      )
    ).toEqual([{ rule: 'language', expected: 'arabic' }]);
  });

  it('passes an Arabic reply to an Arabic message', () => {
    expect(
      check(
        'مرحبا، كم سعر النظام؟',
        'مرحباً، شكراً لسؤالك. السعر يعتمد على حجم الاستخدام. كم عدد المستخدمين؟'
      )
    ).toEqual([]);
  });

  it('fails an all-Arabic reply to an English message', () => {
    expect(
      check('What documents do I need?', 'تحتاج إلى الهوية والرخصة التجارية.')
    ).toEqual([{ rule: 'language', expected: 'not_arabic' }]);
  });

  it('allows a product name in the other script', () => {
    expect(
      check('ما هي متطلبات حساب ADCB؟', 'تحتاج إلى الهوية لفتح حساب ADCB.')
    ).toEqual([]);
  });

  it('does not judge the language of a short turn or Arabizi', () => {
    expect(check('ok', 'تمام، شكراً لك.')).toEqual([]);
    expect(
      check('abi afta7 7sab tejari', 'Sure, here is what you need.')
    ).toEqual([]);
  });

  it('fails two questions when one is allowed, ignoring links', () => {
    expect(
      check(
        'info pls',
        'What do you need, and how many users do you have? Or which branch?'
      )
    ).toEqual([{ rule: 'questions', questions: 2, max: 1 }]);
    expect(
      check(
        'info pls',
        'See https://example.com/a?b=1 — which product do you want?'
      )
    ).toEqual([]);
  });

  it('fails a reply over the word limit', () => {
    const long = Array.from({ length: 70 }, () => 'word').join(' ');
    expect(check('Tell me everything', long)).toEqual([
      { rule: 'length', words: 70, max: 60 },
    ]);
  });

  it('skips length and question rules when they are null', () => {
    const long = `${Array.from({ length: 70 }, () => 'word').join(' ')}? why? how?`;
    expect(
      check('Tell me everything', long, [], {
        maxWords: null,
        maxQuestions: null,
      })
    ).toEqual([]);
  });

  it('fails a price the sources do not hold, passes one they do', () => {
    expect(check('How much is the fee?', 'The fee is AED 500 a year.')).toEqual(
      [{ rule: 'money', amounts: ['500'] }]
    );
    expect(
      check('How much is the fee?', 'The fee is AED 5,000 a year.', [
        'Annual fee: 5000 dirhams.',
      ])
    ).toEqual([]);
  });

  it('checks rates and Arabic amounts too', () => {
    expect(check('What is the rate?', 'The rate is 3.5% a year.')).toEqual([
      { rule: 'money', amounts: ['3.5'] },
    ]);
    expect(
      check('كم الرسوم؟', 'الرسوم ٥٠٠ درهم سنوياً.', ['الرسوم 500 درهم'])
    ).toEqual([]);
  });

  it('ignores numbers that are not money', () => {
    expect(
      check(
        'When are you open?',
        'We are open from 9 to 5, Sunday to Thursday.'
      )
    ).toEqual([]);
  });
});

describe('helpers', () => {
  it('counts words and questions', () => {
    expect(wordCount('Hi Ahmed, - thanks!')).toBe(3);
    expect(questionCount('Really?? And this؟')).toBe(2);
  });

  it('finds amounts before and after the currency', () => {
    expect(amountsIn('$20 or 30 AED or 2%')).toEqual([
      { kind: 'money', value: 20, text: '20' },
      { kind: 'money', value: 30, text: '30' },
      { kind: 'percent', value: 2, text: '2' },
    ]);
  });

  it('writes one feedback line and one detail per failure', () => {
    const failures = check(
      'مرحبا، كم سعر النظام؟',
      'It costs AED 99. Which plan? How many users?'
    );
    expect(failures.map((f) => f.rule)).toEqual([
      'language',
      'questions',
      'money',
    ]);
    expect(proofFeedback(failures).split('\n')).toHaveLength(4);
    expect(proofDetail(failures)).toMatch(
      /^the reply proof checklist held the drafted reply: it was not in Arabic.*\(99\)\.$/
    );
  });
});

// What a text states, as [money values, percentages].
describe('amountsIn', () => {
  it.each<[string, number[], number[]]>([
    // Neighbours stay apart; one mark before exactly three digits joins.
    ['AED 500, 3% processing', [500], [3]],
    ['In 2026 500 AED applies', [500], []],
    ['500, 1000, 2000 AED', [2000], []],
    ['AED 5,000 or 5٬000 AED', [5000, 5000], []],
    ['5 000 AED', [5000], []],
    ['5\u{A0}000 AED and 7\u{202F}500 AED', [5000, 7500], []],
    ['AED 1,250,000.50', [1250000.5], []],
    ['Rs 1,00,000', [100000], []],
    ['₹12,50,000', [1250000], []],
    ['AED 10000 and 1,5000 AED', [10000, 5000], []],
    ['٥٠٠ درهم و ۳٫۵٪', [500], [3.5]],
    ['a fee of .5%', [], [0.5]],
    // WhatsApp formatting and what may stand between.
    ['*AED* _500_', [500], []],
    ['AED: 500', [500], []],
    ['Fee = 500 - AED', [500], []],
    ['AED - 500', [500], []],
    ['Plan 2: AED 500', [500], []],
    ['Plan 2 AED 500', [500], []],
    ['500 AED - 2 days', [500], []],
    ['AED\n500 branches', [], []],
    // Currencies.
    ['Dh 10, Dhs. 20, dirham 30, 40 dirhams', [10, 20, 30, 40], []],
    ['10 دراهم، 20 درهماً، 30 د.إ', [10, 20, 30], []],
    ['USD 10, US$20, $30, 40 dollars, 50 US dollars', [10, 20, 30, 40, 50], []],
    ['10 دولار، 20 يورو، 30 ريال، 40 روبية', [10, 20, 30, 40], []],
    [
      'EUR 10, €20, 30 euros, GBP 40, £50, 60 pounds',
      [10, 20, 30, 40, 50, 60],
      [],
    ],
    ['SAR 10, 20 riyals, 30 rials, QAR 40, OMR 50', [10, 20, 30, 40, 50], []],
    [
      'KWD 10, BHD 20, INR 30, Rs.40, 50 rupees, PKR 60',
      [10, 20, 30, 40, 50, 60],
      [],
    ],
    ['Only 900/-', [900], []],
    ['27 European banks and 3 dhows', [], []],
    // Multipliers.
    ['AED 50k', [50000], []],
    ['AED 1.5 million', [1500000], []],
    ['AED 1.1 mn', [1100000], []],
    ['2 lakh', [200000], []],
    ['3 lac and 1 crore', [300000, 10000000], []],
    ['5 thousand AED, USD 2bn, $3 b', [5000, 2000000000, 3000000000], []],
    [
      '5 آلاف درهم و 2 مليون و 3 ملايين و 1 مليار',
      [5000, 2000000, 3000000, 1000000000],
      [],
    ],
    ['a balance of 50k', [50000], []],
    ['50kg, 5 m away, Office 12 B', [], []],
    // Percentages.
    ['3 %, 4٪, 5 percent, 6 per cent, 7 pct, ٪8', [], [3, 4, 5, 6, 7, 8]],
    [
      '3 بالمائة، 4 بالمئة، 5 بالمية، 6 في المائة، 7 في المئة',
      [],
      [3, 4, 5, 6, 7],
    ],
    // Ranges.
    ['AED 500-900', [500, 900], []],
    ['AED 500~900', [500, 900], []],
    ['3-9%', [], [3, 9]],
    ['1-2 million', [1000000, 2000000], []],
    ['AED 1 to 2 million', [1000000, 2000000], []],
    ['500 to 1 million AED', [500, 1000000], []],
    ['between 500 and 900 AED', [500, 900], []],
    ['between AED 500 and 900', [500, 900], []],
    ['500 to 900 AED', [500, 900], []],
    ['من 500 إلى 900 درهم', [500, 900], []],
    ['بين 500 و900 درهم', [500, 900], []],
    ['2 cards and 900 AED', [900], []],
    ['AED 500 - 2 days', [500], []],
    // Not amounts.
    ['1. Opening fee 500 AED\n2. Trade licence copy', [500], []],
    ['1. 500 AED\n2. 3%', [500], [3]],
    ['Open 10:30 to 9 pm, or 9 am, 24/7', [], []],
    ['On 17/12/2026 or 2026-12-17 500 AED', [500], []],
    ['Call +971 50 123 4567 or 050 123 4567', [], []],
    ['See https://example.com/?fee=AED500 now', [], []],
    ['5 working days and 3 documents', [], []],
    // Hindi and Urdu, and the digits of both.
    ['900 दिरहम, ९०० दिरहम, 900 यूएई दिरहम', [900, 900, 900], []],
    ['500 रुपये, रु. 600, 700 रुपए', [500, 600, 700], []],
    ['3 प्रतिशत, ३.५ फीसदी, 4 फ़ीसदी', [], [3, 3.5, 4]],
    ['50 हजार दिरहम, 60 हज़ार, 70 ह\u{95B}ार', [50000, 60000, 70000], []],
    ['2 लाख, 3 करोड़, 4 मिलियन', [200000, 30000000, 4000000], []],
    ['500 से 900 दिरहम', [500, 900], []],
    ['900 درہم، ۹۰۰ درھم، 900 اماراتی درہم', [900, 900, 900], []],
    ['500 روپے، 600 روپیہ', [500, 600], []],
    ['3 فیصد، ۳.۵ فیصد، 4 فی صد', [], [3, 3.5, 4]],
    ['50 ہزار درہم، 2 لاکھ، 3 کروڑ', [50000, 200000, 30000000], []],
    ['4 ملین درہم، 500 سے 900 درہم', [4000000, 500, 900], []],
    ['50 hazar AED, 60 hazaar', [50000, 60000], []],
    // Brackets, a colon after them and a table's "|" beside a currency.
    ['Monthly fee (AED): 900', [900], []],
    ['Monthly fee: 900 (AED)', [900], []],
    ['AED (900), [AED] 800, (700) AED', [900, 800, 700], []],
    ['Fee (AED): 25 per transfer', [25], []],
    ['Fee (AED): 500-900, or 3 to 5 (AED)', [500, 900, 3, 5], []],
    ['| Fee (AED) | 50 |', [50], []],
    ['| Basic | 50 | AED |', [50], []],
    ['| AED 500 | 2 days |', [500], []],
    ['500 AED (2 days), AED 100 (USD 27)', [500, 100, 27], []],
    ['Fee (AED)\n50 branches', [], []],
    ['Fee (AED) from 50 branches', [], []],
    ['Choose 1) AED account or 2) USD account', [], []],
    ['Choose (1) AED (2) USD', [], []],
    ['In USD, EUR and AED (3 currencies)', [], []],
    ['| Current | AED | 3 days |', [], []],
    // More spellings of the dirham.
    ['A.E.D 900, A.E.D. 800, a.e.d.700', [900, 800, 700], []],
    ['900 dhms, Dhms. 800, 1 dhm', [900, 800, 1], []],
    ['900 الدرهم، 800 بالدرهم، 5 الف', [900, 800, 5000], []],
    ['900 د إ، 800 د.إ، 700 د.ا.', [900, 800, 700], []],
    // The Arabic comma groups thousands, and parts a list.
    ['٥٠،٠٠٠ درهم', [50000], []],
    ['١،٢٥٠،٠٠٠ درهم', [1250000], []],
    ['500، 600 درهم', [600], []],
    ['1،500،20 درهم', [20], []],
    // A full stop after the currency, as price lists write it.
    ['The fee is AED. 900 per month', [900], []],
    ['AED.50 per transfer', [50], []],
    ['AED. 1,500 and USD. 25/-', [1500, 25], []],
    ['We charge in AED. 5 documents are needed.', [], []],
    ['900 डॉलर', [900], []],
  ])('%j', (text, money, percent) => {
    const found = amountsIn(text);
    const of = (kind: string) =>
      found.filter((a) => a.kind === kind).map((a) => a.value);
    expect([of('money'), of('percent')]).toEqual([money, percent]);
  });
});

describe('the money rule', () => {
  const NO_LIMITS = { maxWords: null, maxQuestions: null };
  const unknown = (reply: string, sources: string[], customer = 'hi') => {
    const money = check(customer, reply, sources, NO_LIMITS).find(
      (f) => f.rule === 'money'
    );
    return money?.rule === 'money' ? money.amounts : [];
  };

  it.each<[string, string]>([
    ['The fee is AED 50k.', 'Fee: 50,000 dirhams'],
    ['Up to AED 1.5 million.', 'Limit AED 1,500,000'],
    ['Up to 2 lakh rupees.', 'INR 200,000'],
    ['The fee is AED 500.', 'Basic plan | 500 | monthly'],
    ['A limit of AED 5 million.', 'Limit 5,000,000'],
    ['It is *100%* online.', 'We work online'],
    ['The account costs AED 0.', 'Opening is free of charge'],
    ['There is a 0% fee.', 'No fees on transfers'],
    ['الرسوم 0 درهم', 'فتح الحساب بدون رسوم'],
    ['الرسوم 0 درهم', 'فتح الحساب مجاني'],
    ['The minimum is AED 0.', 'Minimum balance: 0'],
    ['AED 50', '| Fee (AED) | 50 |'],
    ['AED 25', 'Transfer fee (AED) 25'],
    ['The fee is AED 900.', 'फीस 900 दिरहम है'],
    ['The fee is AED 50.', 'اکاؤنٹ کی فیس 50 درہم ہے'],
    ['The rate is 3%.', 'ब्याज दर 3 प्रतिशत है'],
    ['ब्याज दर 3 प्रतिशत है', 'The rate is 3%'],
    ['فیس 50 ہزار درہم ہے', 'Fee AED 50,000'],
    ['الحد الأدنى ٥٠،٠٠٠ درهم', 'Minimum balance AED 50,000'],
    ['Turnover of AED 5,000,000.', 'turnover 5000000'],
    ['Turnover of AED 5,000,000.', 'Min turnover (AED) 5000000'],
    ['Turnover of AED 25 million.', 'turnover 25000000'],
    // With a currency beside it any number counts.
    ['Up to AED 2,000,000,000.', 'Up to AED 2000000000'],
    // The currency is not compared: a known limit.
    ['The fee is 500 USD.', 'The fee is 500 AED'],
  ])('passes %j from %j', (reply, source) => {
    expect(unknown(reply, [source])).toEqual([]);
  });

  it.each<[string, string, string[]]>([
    ['The rate is 3% a year.', 'You need 3 documents', ['3']],
    ['The limit is AED 5 million.', 'It takes 5 working days', ['5 million']],
    ['The fee is AED 30.', 'Basic plan | 30 | monthly', ['30']],
    ['The rate is 150%.', 'The fee is 150', ['150']],
    ['The fee is AED 150.', 'Up to 150% of salary', ['150']],
    ['The limit is AED 500k.', 'The fee is 500', ['500k']],
    ['The limit is AED 1234567.', 'Call 1234567', ['1234567']],
    ['The fee is AED 4,567.', 'Call 050 123 4567', ['4,567']],
    ['The fee is AED 500-900.', 'The fee is AED 500', ['900']],
    ['The account costs AED 0.', 'For free zone companies', ['0']],
    ['The account costs AED 0.', 'Feel free to ask', ['0']],
    // No source at all.
    ['खाता खोलने की फीस 900 दिरहम है', '', ['900']],
    ['ब्याज दर 3 प्रतिशत है', '', ['3']],
    ['اکاؤنٹ کی فیس 900 درہم ہے', '', ['900']],
    ['شرح 3 فیصد ہے', '', ['3']],
    ['50 hazar AED', '', ['50 hazar']],
    ['Monthly fee (AED): 900', '', ['900']],
    ['Monthly fee: 900 (AED)', '', ['900']],
    ['AED (900)', '', ['900']],
    ['A.E.D 900', '', ['900']],
    ['900 dhms', '', ['900']],
    ['900 الدرهم', '', ['900']],
    ['900 د إ', '', ['900']],
    ['٥٠،٠٠٠ درهم', 'الرسوم 0 درهم', ['50،000']],
    // Phone numbers and ids.
    ['AED 501234567', 'Call 501234567', ['501234567']],
    ['AED 1234567', 'Emirates ID 784-1990-1234567-1', ['1234567']],
    ['AED 4567', 'Mobile 971 50 123 4567', ['4567']],
    ['AED 4567', 'Mobile 50 123 4567', ['4567']],
    ['AED 5000000', 'Reach us on +5000000', ['5000000']],
    ['AED 41234567', 'Reach us on 041234567', ['41234567']],
    ['AED 97141234', 'Reach us on 97141234', ['97141234']],
    ['AED 1234567890', 'File 1234567890', ['1234567890']],
  ])('fails %j against %j', (reply, source, amounts) => {
    expect(unknown(reply, [source])).toEqual(amounts);
  });

  it('takes the amounts and bare numbers the customer typed', () => {
    const reply = 'With a salary of AED 15,000 you qualify.';
    expect(unknown(reply, [], 'my salary is 15k')).toEqual([]);
    expect(unknown(reply, [], 'my salary is 15,000 dhs')).toEqual([]);
    expect(unknown(reply, [], 'my salary is 15000')).toEqual([]);
    expect(unknown(reply, [], '15000')).toEqual([]);
    expect(unknown('Up to AED 5 million.', [], '5000000')).toEqual([]);
    // From 100 up, for money only, and no phone number.
    expect(unknown('The fee is AED 50.', [], 'in 50 days')).toEqual(['50']);
    expect(unknown('The rate is 150%.', [], '150')).toEqual(['150']);
    expect(unknown('It is AED 501234567.', [], '0501234567')).toEqual([
      '501234567',
    ]);
    expect(unknown('It costs AED 0.', [], '0')).toEqual(['0']);
    expect(unknown('It costs AED 0.', [], 'is it free?')).toEqual(['0']);
    expect(
      check('ok', reply, [], NO_LIMITS, ['AED 15000 salary']).map((f) => f.rule)
    ).toEqual([]);
  });

  it.each([
    ['one long number', '7'],
    ['digits, commas and brackets', '12,(345),[67],'],
    ['groups of two', '12,'],
    ['groups of three', '123,'],
    ['groups with an Arabic comma', '123،'],
    ['brackets beside currencies', 'AED(((|'],
  ])('checks 20,000 characters quickly: %s', (_name, part) => {
    const reply = part.repeat(20_000 / part.length) + '12';
    const start = performance.now();
    check('hi', reply, [reply], NO_LIMITS);
    expect(performance.now() - start).toBeLessThan(200);
  });
});

describe('the language rule', () => {
  const ENGLISH = 'Sure, please send us your trade licence.';
  const ARABIC = 'بالتأكيد، يرجى إرسال الرخصة التجارية.';
  const ARABIC_Q = 'أريد فتح حساب تجاري لشركتي';
  const ENGLISH_Q = 'I want to open an account';
  const expected = (
    customer: string,
    reply: string,
    earlier: string[] = []
  ) => {
    const failure = check(customer, reply, [], rules, earlier).find(
      (f) => f.rule === 'language'
    );
    return failure?.rule === 'language' ? failure.expected : null;
  };

  it.each<[string, string, string, string[], 'arabic' | 'not_arabic' | null]>([
    ['one Arabic letter', ARABIC_Q, ENGLISH + ' و', [], 'arabic'],
    ['a Latin bank name', ARABIC_Q, 'نعم، في بنك Emirates NBD', [], null],
    ['an e-mail address', 'ahmed.ali@gmail.com', ARABIC, [ARABIC_Q], null],
    ['an e-mail address', 'ahmed.ali@gmail.com', ENGLISH, [ARABIC_Q], 'arabic'],
    ['a link', 'https://what.is/the/account', ARABIC, [], null],
    ['a company name', 'Al Noor Trading LLC', ARABIC, [ARABIC_Q], null],
    ['a company name', 'Al Noor Trading Company', ARABIC, [ARABIC_Q], null],
    ['a company name alone', 'Al Noor Trading LLC', ARABIC, [], null],
    [
      'a name in an Arabic sentence',
      'شركتي Al Noor General Trading LLC',
      ARABIC,
      [],
      null,
    ],
    ['a short turn', 'ok', ENGLISH, [ARABIC_Q], 'arabic'],
    ['a short turn', 'نعم', ARABIC, [ENGLISH_Q], 'not_arabic'],
    ['the newest earlier message', 'ok', ENGLISH, [ARABIC_Q, ENGLISH_Q], null],
    ['an English question', ENGLISH_Q, ARABIC, [ARABIC_Q], 'not_arabic'],
    ['Urdu', 'مجھے کاروباری اکاؤنٹ کھولنا ہے', ENGLISH, [], null],
    ['Arabizi', 'abi afta7 7sab tejari', ENGLISH, [ARABIC_Q], null],
    ['nothing to judge', 'ok', ARABIC, ['hi'], null],
    ['a reply without letters', ARABIC_Q, '👍', [], null],
    ['Arabic asked for', 'Can you please reply in Arabic', ARABIC, [], null],
    ['English asked for', 'ممكن ترد علي بالانجليزي لو سمحت', ENGLISH, [], null],
    ['English asked for', 'أريد الرد باللغة الإنجليزية', ENGLISH, [], null],
    ['English asked for', 'in english please', ENGLISH, [ARABIC_Q], null],
    ['Arabic asked for', 'can you answer me bel arabi', ARABIC, [], null],
    ['Arabic asked for', 'عربي', ARABIC, [ENGLISH_Q], null],
    ['asked for earlier', ENGLISH_Q, ARABIC, ['arabic please'], null],
    [
      'the country is no language',
      'أريد حساب في الإمارات العربية المتحدة',
      ENGLISH,
      [],
      'arabic',
    ],
  ])('%s: %j answered %j', (_name, customer, reply, earlier, want) => {
    expect(expected(customer, reply, earlier)).toBe(want);
  });
});
