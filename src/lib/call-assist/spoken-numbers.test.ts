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
