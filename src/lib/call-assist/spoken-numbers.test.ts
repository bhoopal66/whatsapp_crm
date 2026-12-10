import { describe, expect, it } from 'vitest';

import { maskSpokenNumbers } from './spoken-numbers';

// What the speech service really wrote for made-up numbers read out by
// test voices at phone quality, mishearings included.
describe('maskSpokenNumbers: numbers the speech service wrote down', () => {
  it.each([
    [
      'Hindi, English digits, one misheard',
      'सिर मेरा मोबाइल नंबर नोट कर लीजिए ज़ीरो फाइव ज़ीरो ओन टू थ्री फोर फाइव सिक्स सेवन ठीक है सिर धन्यवाद',
      'सिर मेरा मोबाइल नंबर नोट कर लीजिए [NUMBER] ठीक है सिर धन्यवाद',
    ],
    [
      'Hindi, double and triple, a digit lost',
      'नंबर है डबल नान सेवन न फाइव फाइव एट ट्रिपल सिक्स टू थ्री नान ठीक है',
      'नंबर है [NUMBER] ठीक है',
    ],
    [
      'Hindi, read in pairs',
      'नंबर है पचास बारह चौतीस छप्पन अठत्तर ठीक है',
      'नंबर है [NUMBER] ठीक है',
    ],
    [
      'Hindi, digits run together',
      'आपका नंबर कॉनफ्र्म कर दीजिए सेवमट फोर आइ फोर सिक्स टू तो फोर सिक्सटट तो आइट ठीक है सिर',
      'आपका नंबर कॉनफ्र्म कर दीजिए [NUMBER] ठीक है सिर',
    ],
    [
      'Hindi, the other side says yes over two lines',
      'आपका नंबर सात आठ चार ओकाय सिर दो दो चार आठ जी\nशून्य शून्य शून्य शून्य जी चार छः छ चार ठीक है सिर',
      'आपका नंबर [NUMBER] ठीक है सिर',
    ],
    [
      'Urdu, written in Devanagari',
      'मेरा मोबाइल नंबर है सिफर पाचफर एक दो तीन चार पांच छः सात ठकया',
      'मेरा मोबाइल नंबर है [NUMBER] ठकया',
    ],
    [
      'Malayalam',
      'എറെ മൊബൈൽ നമ്പർ പൂജ്യം അഞ്ച് പൂജ്യം ഒന്ന് രണ്ട് മൂന്ന് നാല് അഞ്ച് ആറ് ഏഴ് നന്ദി സ',
      'എറെ മൊബൈൽ നമ്പർ [NUMBER] നന്ദി സ',
    ],
    [
      'Malayalam, English digits',
      'നംബര് ജീരോ ഫീവ് ജീരോ ഒന്ന് ത്രീ ഫൂര് ഫീവ് സിക്സ് സേവന ഏറ്റ് നീന് നന്ദി',
      'നംബര് [NUMBER] നന്ദി',
    ],
    [
      'Tamil, English digits, two run together',
      'நம்பர் சொல்லுங்கள் செவன் ஏஐட் போர் போர்டூ போர் சிக்ஸ் டூ டூ ஜெரோ ஜெரோ ஜெரோ ஏட் சரி சர்',
      'நம்பர் சொல்லுங்கள் [NUMBER] சரி சர்',
    ],
    [
      'Arabic over four lines',
      'رقم هاتفي هو صفر خمسة سفر\nواحد اثنان ثلاثة\nاربعة خمسة ستة سبعة\nثمانية تسعة\nشكرا جزيلا',
      'رقم هاتفي هو [NUMBER]\nشكرا جزيلا',
    ],
    [
      'English, written with a stray dot',
      'my mobile number 055. The book is 736692. Thank you',
      'my mobile number [NUMBER]. Thank you',
    ],
    [
      'English, an Emirates ID in odd groups',
      'ID number is 784-1982-365-49172.',
      'ID number is [NUMBER].',
    ],
    [
      'Malayalam heard as Telugu',
      'నంబర పరయు 7 8 4 4 0 6 4 6 4 0 4 6 2 శరి సార',
      'నంబర పరయు [NUMBER] శరి సార',
    ],
    [
      'Malayalam in Telugu letters, read in twos and threes',
      'నమ్బర పరయు సిరో భాఇవ సిరో ఓకే సా పోర్ సిరో ఓకే సా సిక్సదు\nఓకే సా సిరో ఏటు త్రి సార్ న్యాన',
      'నమ్బర పరయు [NUMBER] సార్ న్యాన',
    ],
    [
      'Urdu, its zeros run into the word before',
      'आपका नंबर कर ल फफर पांच आठ चठफर नौ छ ठीक हैफर चार च ठीक है',
      'आपका नंबर कर ल [NUMBER] च ठीक है',
    ],
    [
      'Urdu, "okay" after every group, some digits lost',
      'नंबर कर दज पाच द ठीक है एक दो चार ठीक है और ठीक है एक ठीक है मैं आपको',
      'नंबर कर दज [NUMBER] ठीक है मैं आपको',
    ],
    [
      'Malayalam in Telugu letters, "okay sir" in the middle',
      'నంబర్ పరయు పూజి రండు రండు ఓకే సార నాలి రండు పూజి సిడి అంజి ఉన్న ఆరు\nशरीन',
      'నంబర్ పరయు [NUMBER]\nशरीन',
    ],
    [
      'Urdu, the start lost, six digits left',
      'नंबर कर दीजिए पपर पांच से फरी दीजिए ठीक है चार सात पपर ठीक है दो पांच दो ठीक है मैं',
      'नंबर कर दीजिए पपर पांच से फरी दीजिए ठीक है [NUMBER] ठीक है मैं',
    ],
    [
      'Malayalam, English digits in Telugu letters',
      'పరయు నాయేన్ సేవేన్ పళ్ ఓకే సార్ పైవు పోర్ ఓకే సార్ వన్ ఏట్ నాయేన్ సిట్సుతీ పైవు నాయేన్\nसेरीयान',
      'పరయు [NUMBER]\nसेरीयान',
    ],
    [
      'Tamil in Telugu letters',
      'నంబర్ సొల్లంగళ ఉన్పద ఏళు ఉన్డు ఆఇందు ఏట్టు ఇరందు ఏళు ఆఇందు ఏళు ఏళు సరి సార్ నాం',
      'నంబర్ సొల్లంగళ [NUMBER] సరి సార్ నాం',
    ],
  ])('%s', (_, heard, masked) => {
    expect(maskSpokenNumbers(heard)).toBe(masked);
  });
});

describe('maskSpokenNumbers: other ways a number arrives', () => {
  it.each([
    'zero five zero one two three four five six seven',
    'oh five oh, double two, triple four, one',
    '+971 50 123 4567',
    '050.234567',
    '05.02.34.56.78',
    // Commas given to a phone number, not an amount.
    '501,234,567',
    '1,234,567',
    '4567890',
    '٠٥٠١٢٣٤٥٦٧',
    '०५०१२३४५६७',
    'خمسة وخمسين سبعة وعشرين ثلاثة واربعين واحد',
    '我的电话是零五零一二三四五六七谢谢',
    'ноль пять ноль один два три четыре',
    'సున్నా ఐదు సున్నా ఒకటి రెండు మూడు నాలుగు',
    'শূন্য পাঁচ শূন্য এক দুই তিন চার',
  ])('masks %s', (said) => {
    expect(maskSpokenNumbers(said)).toContain('[NUMBER]');
    expect(maskSpokenNumbers(said)).not.toMatch(/\p{Nd}/u);
  });

  // "Three hundred" is 3 0 0 in a phone number; Arabic and Urdu have words
  // of their own for it and for the numbers up to 99.
  it.each([
    'zero five five, three hundred, forty five, sixty seven',
    'zero five five three hundred forty five sixty seven',
    'zero five zero, eight hundred, one two three four',
    'zero five zero, two thousand, four five six',
    'five zero, three four five, double six, one hundred',
    'ज़ीरो पाँच पाँच, तीन सौ, चार पाँच छह सात',
    'صفر خمسة خمسة مية وعشرين ثلاثمية خمسمية',
    'صفر خمسين مية وثلاثة وعشرين خمسة واربعين سبعة وستين',
    'زیرو پچپن بارہ چونتیس چھپن اٹھہتر',
    'زیرو ففٹی ٹوینٹی تھری فورٹی فائیو سکسٹی سیون',
    'സീറോ ഫിഫ്റ്റി ട്വന്റി ത്രീ ഫോർട്ടി ഫൈവ് സിക്സ്റ്റി സെവൻ',
    '055:1234567',
    '055, then 7300, then 450',
    '97155 and then 795 and then 2625',
    // Arabic's 345 is three-hundred-and-five-and-forty: these are groups.
    'خمسة وخمسين ثلاثمية خمسة وأربعين سبعة وستين',
    // "Then", "dash" and "and" between groups that look like years or sums.
    '4580 then 1200 then 3300 then 4571',
    'seven eight four dash nineteen ninety dash one two three four five six seven dash one',
    'seven eight four and nineteen ninety and one two three four five six seven and one',
    'fifty six, okay, next, eight zero two, after that, eighteen seventeen',
    // One digit several times, and looking the rest up.
    'zero five zero, three times five, one two three four',
    '050, 5 three times, 1234',
    'ज़ीरो फाइव ज़ीरो तीन बार पाँच वन टू थ्री फोर',
    'zero five zero one two, two minutes sir, three four five six seven',
    'zero five four, one minute, seven eight nine, one two three four',
  ])('masks all of %s', (said) => {
    expect(maskSpokenNumbers(said)).toBe('[NUMBER]');
  });

  // Without the words before them these could be amounts.
  it.each([
    ['my mobile is', 'fifty two, nine hundred, forty five sixty seven'],
    ["my number, it's", '56 and 420 and 7800'],
    [
      'your number please\nyes sir it is',
      'fifty five, two hundred, thirty four',
    ],
    ['call me on', 'fifty, five hundred, thirty four fifty six'],
    ['number is', '98450, one minute, 12345'],
    ['मेरा मोबाइल', 'पचपन, दो सौ, चौंतीस, छप्पन'],
    ['الموبايل', 'خمسين خمسمية خمسة وثلاثين ثمانية وستين'],
  ])('masks, after "%s", %s', (cue, said) => {
    expect(maskSpokenNumbers(`${cue} ${said}`)).toBe(`${cue} [NUMBER]`);
  });

  it.each([
    ['send the salary slip on ', '98450 12345', ''],
    ['for the loan ', '784 and 1936 and 9439649 and 0', ''],
    ['salary 15,000 dirhams. ', '4567890', ' is my office'],
    ['AED ', '557234561', ''],
  ])('takes no number for an amount: %s%s', (before, said, after) => {
    expect(maskSpokenNumbers(before + said + after)).toBe(
      `${before}[NUMBER]${after}`
    );
  });

  // Words that make an amount of a short number, right after a whole one.
  it.each([
    ['my number is 501234567', ' am I right'],
    ['my number is 50 123 4567', ' am I audible'],
    ['my number is 55 123, 4567', ' am I right'],
    ['my number is 55 1234567', ' day after tomorrow call me'],
    ['मेरा नंबर 501234567', ' दिन में कॉल करना'],
    ['my number is 87600, yes sir, 79335', ' days'],
    ['it is 546 907 293', ' two days'],
    ['it is 505, okay, 315, okay, 907', ' hundred percent'],
    ['it is 058 then 103 then 2246', ' day after tomorrow'],
    ['my number is 54 and 841 and 1964', ', okay'],
    ['my number is 0551234567', ' and my salary is 15000'],
    ['my number is 0551234567', ' and my salary is 13467'],
  ])('masks %s, then "%s"', (said, then) => {
    const start = said.slice(0, said.search(/\d/));
    expect(maskSpokenNumbers(said + then)).toBe(`${start}[NUMBER]${then}`);
  });

  it('masks a number with the next sentence starting on a unit', () => {
    expect(
      maskSpokenNumbers(
        'it is zero five zero one two three four five six seven. Day after tomorrow then'
      )
    ).toBe('it is [NUMBER]. Day after tomorrow then');
    expect(
      maskSpokenNumbers('zero five zero one two three four five six days')
    ).toBe('[NUMBER] days');
  });

  it('masks each of two numbers and keeps what is between them', () => {
    expect(
      maskSpokenNumbers(
        'my number is 050 123 4567 and for the documents please write to my colleague in accounts on 055 765 4321 ok'
      )
    ).toBe(
      'my number is [NUMBER] and for the documents please write to my colleague in accounts on [NUMBER] ok'
    );
  });
});

describe('maskSpokenNumbers: what a report needs is kept', () => {
  it.each([
    'Your monthly turnover is 125,000 dirhams and the minimum balance is 50,000.',
    '1,250,000 or 12,500,000, maybe 1500000',
    'one million five hundred thousand dirhams, or twenty five thousand',
    'पचास हज़ार दिरहम और दो लाख, तीन महीने में',
    'مية وخمسين الف درهم خلال ثلاثة ايام',
    'The rate is 3.75, then 4.25 and later 4.99 percent',
    'between 10:30 and 11:45 on 12/10/2026',
    'from 2023 to 2024 and 2025',
    'between 150 and 200 clients',
    'one, two, three, four or five',
    'two or three days, four or five people',
    'एक काम कर दो, एक बार फिर भेज दो',
    'ठीक है सर, एक मिनट. हां जी, दो दिन में, ओके सर',
    'okay one second, yes sir, two or three documents, right sir, one more',
    'call me at 5, flat 1204',
    // Figures without their commas, as the speech service writes some.
    'My salary is 15000 and my rent is 5000.',
    'the salary is 15000 and the loan is 200000 over 48 months',
    'Your salary is 12500, right? Yes sir, 12500.',
    'मेरी सैलरी 15000 है और लोन 200000 चाहिए',
    'راتبي 15000 والقرض 200000',
    'Turnover in 2024 was 750000 and in 2025 it was 900000',
    'from 5000 to 10000, or 15000',
    'fees 1575 including vat and 525 yearly',
    'AED 1,275,500 or AED 1275500',
    'I am paying 5523 to one bank and 541 to another',
    // Exact ones, by the word before them.
    'outstanding is 63420 and emi is 2187',
    'salary 14350 score 742 age 38',
    'I am paying 1837 for the car and 2462 for the loan',
    'मेरी ईएमआई 3582 है और आउटस्टैंडिंग 63420 है',
    'راتبي 13467 والقسط 3582',
    'balance was 18234 in october, 22671 in november and 19876 in december',
    'first 500, then 1250',
    '6, 12, 24, 36 and 48 months, or 12 24 36 months',
    'we have 223 clients and 259 staff and 13 cars',
    'fifteen to twenty, twenty five people',
    // Dates, years and times, however they are written.
    'Meeting on 10 December 2026 at 11',
    '12-10-2026, 2026-12-10, 10.12.2026 and 10 12 2026',
    'twenty twenty three, twenty twenty four',
    'call me tomorrow between 11 and 12 or after 4 30',
    'थ्री पॉइंट सेवन फाइव से फोर पॉइंट टू फाइव परसेंट तक',
    '',
  ])('keeps %s', (said) => {
    expect(maskSpokenNumbers(said)).toBe(said);
  });
});

it('stays quick on a long transcript', () => {
  const long = 'एक दो ठीक है सर seven eight okay 12 '.repeat(20_000);
  const started = performance.now();
  maskSpokenNumbers(long);
  expect(performance.now() - started).toBeLessThan(5_000);
});
