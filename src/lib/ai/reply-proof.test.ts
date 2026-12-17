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
  ])('fails %j against %j', (reply, source, amounts) => {
    expect(unknown(reply, [source])).toEqual(amounts);
  });

  it('takes what the customer typed as an amount, never a bare number', () => {
    const reply = 'With a salary of AED 15,000 you qualify.';
    expect(unknown(reply, [], 'my salary is 15k')).toEqual([]);
    expect(unknown(reply, [], 'my salary is 15,000 dhs')).toEqual([]);
    expect(unknown(reply, [], 'my file is 15,000')).toEqual(['15,000']);
    expect(unknown('It costs AED 0.', [], 'is it free?')).toEqual(['0']);
    expect(
      check('ok', reply, [], NO_LIMITS, ['AED 15000 salary']).map((f) => f.rule)
    ).toEqual([]);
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
  ])('%s: %j answered %j', (_name, customer, reply, earlier, want) => {
    expect(expected(customer, reply, earlier)).toBe(want);
  });
});
