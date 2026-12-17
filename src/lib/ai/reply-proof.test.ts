import { describe, expect, it } from 'vitest';
import {
  checkReplyProof,
  moneyAmounts,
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
  r: ReplyProofRules = rules
) => checkReplyProof({ customerText, reply, sources, rules: r });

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
    expect(moneyAmounts('$20 or 30 AED or 2%')).toEqual(['20', '30', '2']);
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
