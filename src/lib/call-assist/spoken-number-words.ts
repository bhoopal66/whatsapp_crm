/**
 * The words `maskSpokenNumbers` knows (spoken-numbers.ts), in the languages
 * people speak on our calls. Each language's own words and the English ones
 * written in its script; spellings the recogniser really wrote are in here
 * too. The mask folds spellings together before it looks a word up, and the
 * Indian scripts into one, so a word that several languages share is listed
 * once.
 */
const words = (s: string) => s.trim().split(/\s+/);
const phrases = (s: string) => s.split(',').map(words);

/** A phone number starts with one of these more often than not. */
export const ZEROS = words(`
  zero o oh nought shunya sifar sifr sero zéro ноль нуль
  शून्य सिफर शफर पपर जीरो जेरो झीरो सेरो
  صفر سفر زيرو زیرو
  പൂജ്യം സീറോ பூஜ்ஜியம் பூஜ்யம் சைபர் சீரோ సున్నా పూజి పూజియం ಸೊನ್ನೆ
  බින්දුව බිංදුව
`);

/** 1 to 9: one digit each. */
export const ONE_DIGIT = words(`
  one two three four five six seven eight nine
  ek teen chaar char paanch panch chhe chah saat aath nau
  isa dalawa tatlo apat lima anim pito walo siyam
  un deux trois quatre cinq sept huit neuf
  один два три четыре пять шесть семь восемь девять
  एक दो तीन चार पांच पाच छह छः छ छे सात आठ आट नौ
  पच दोन सहा नऊ दुई वन ओन टू थ्री त्री फोर फौर फाइव सिक्स सेवन सेवम एट आइट एइट एयिट नाइन
  नयन नान नीन नन ओह
  واحد واحدة اثنان اثنين اتنين ثنين ثلاثة ثلاث تلاتة تلات اربعة
  اربع خمسة خمس ستة ست سبعة سبع ثمانية ثمان تمانية تمنية تسعة تسع
  ایک دو تین چار پانچ چھ چھے سات آٹھ نو ون ٹو تھری فور فائیو سکس سیون ایٹ نائن
  یک سه چهار پنج شش هفت هشت نه یو دوه درې څلور پنځه شپږ اووه اته نهه
  ഒന്ന് രണ്ട് മൂന്ന് നാല് അഞ്ച് ആറ് ഏഴ് എട്ട് ഒമ്പത് ഒൻപത്
  വൺ ഫൂർ ഫൈവ് ഫീവ് എയ്റ്റ് ഏറ്റ് നൈൻ
  ஒன்று ஒண்ணு இரண்டு ரெண்டு மூன்று மூணு நான்கு ஐந்து அஞ்சு
  ஆறு ஏழு ஒன்பது ஒம்பது ஒம்போது திரீ போர் பைவ் சிக்ஸ் செவன் எய்ட் ஏஐட்
  ఒకటి రెండు మూడు నాలుగు ఐదు ఏడు ఎనిమిది తొమ్మిది సెవెన్
  రండు నాలి అంజ అంజి ఉన్డు ఇరందు ఇరండు ఆఇందు ఉన్పదు నాయేన్
  ಒಂದು ಎರಡು ಮೂರು ನಾಲ್ಕು ಏಳು ಒಂಬತ್ತು
  দুই ছয় নয় ওয়ান ফাইভ সেভেন
  બે ત્રણ નવ
  ਇੱਕ ਪੰਜ ਸੱਤ ਅੱਠ ਨੌਂ ਸਿਕਸ
  එක දෙක තුන හතර පහ හය හත අට නවය
  ثري تري فايف سفن سيفن ايت ناين
`);

/** 10 to 99: two digits each. */
export const TWO_DIGITS = words(`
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

/** More of 10 to 99, found only as whole words, never inside another one.
 *  Not Urdu's 72: it is written like "better". */
export const TWO_DIGITS_APART = words(`
  گیارہ بارہ تیرہ چودہ پندرہ سولہ سترہ اٹھارہ انیس اکیس بائیس تئیس تیئیس چوبیس پچیس چھبیس
  ستائیس اٹھائیس انتیس اکتیس بتیس تینتیس چونتیس پینتیس چھتیس سینتیس اڑتیس انتالیس اکتالیس
  بیالیس تینتالیس چوالیس پینتالیس چھیالیس سینتالیس اڑتالیس انچاس اکیاون باون ترپن چون پچپن
  چھپن ستاون اٹھاون انسٹھ اکسٹھ باسٹھ تریسٹھ چونسٹھ پینسٹھ چھیاسٹھ سڑسٹھ ستاسٹھ اڑسٹھ انہتر
  اکہتر تہتر چوہتر پچھتر چھہتر ستتر اٹھہتر اناسی اکیاسی بیاسی تراسی چوراسی پچاسی چھیاسی ستاسی
  اٹھاسی نواسی اکیانوے بانوے ترانوے چورانوے پچانوے چھیانوے ستانوے اٹھانوے ننانوے
  ٹین الیون ٹویلو تھرٹین فورٹین ففٹین سکسٹین سیونٹین ایٹین نائنٹین
  ٹوینٹی تھرٹی فورٹی ففٹی سکسٹی سیونٹی ایٹی نائنٹی
  احدعش حداعش اثنعش ثنعش ثلطعش ثلاثطعش اربعطعش خمسطعش ستطعش سبعطعش ثمنطعش ثمانطعش تسعطعش
  حداشر اتناشر اطناشر تلتاشر اربعتاشر خمستاشر ستاشر سبعتاشر تمنتاشر تسعتاشر
  ടെൻ ഇലവൻ ട്വൽവ് ട്വെൽവ് തേർട്ടീൻ ഫോർട്ടീൻ ഫിഫ്റ്റീൻ സിക്സ്റ്റീൻ സെവന്റീൻ എയ്റ്റീൻ നൈന്റീൻ
  ട്വന്റി ട്വെന്റി തേർട്ടി തെർട്ടി ഫോർട്ടി ഫിഫ്റ്റി സിക്സ്റ്റി സെവന്റി എയ്റ്റി നൈന്റി
  டென் லெவன் ட்வெல்வ் ஃபிஃப்டீன் ட்வென்டி தேர்ட்டி தர்ட்டி ஃபோர்ட்டி ஃபார்ட்டி ஃபிஃப்டி
  சிக்ஸ்டி செவன்டி எய்ட்டி எய்டி நைன்டி
  ట్వంటీ థర్టీ ఫోర్టీ ఫార్టీ ఫిఫ్టీ సిక్స్టీ సెవెంటీ ఎయిటీ నైంటీ
`);

/** Malayalam and Tamil glue the tens to what follows ("ഇരുപത്തിയഞ്ച്"). */
export const TWO_DIGIT_STEMS = words(`
  ഇരുപത്തി മുപ്പത്തി നാൽപത്തി നാല്പത്തി അമ്പത്തി അൻപത്തി അറുപത്തി എഴുപത്തി എൺപത്തി തൊണ്ണൂറ്റി
  இருபத்தி முப்பத்தி நாற்பத்தி ஐம்பத்தி அறுபத்தி எழுபத்தி எண்பத்தி தொண்ணூற்றி
`);

/** "twenty twenty four" and "nineteen ninety" are years. */
export const CENTURIES = words(
  'nineteen twenty नाइनटीन ट्वेंटी ट्वेन्टी ٹوینٹی ട്വന്റി ட்வென்டி'
);

/** "double seven" is two digits: one here, one for the seven. */
export const DOUBLE = words(
  'double डबल ڈبل دبل ഡബിൾ டபுள் டபிள் డబుల్ ಡಬಲ್ ডাবল ડબલ ਡਬਲ'
);
export const TRIPLE = words(
  'triple treble ट्रिपल ट्रिबल तिबल ٹرپل ട്രിപ്പിൾ ட்ரிபிள்'
);

/** What either side says between two groups of digits. It does not end a
 *  number, however often it comes, and is no digit that was misheard. */
export const ASIDES = words(`
  yes yeah yep ok okay right correct sir madam maam hmm uh um
  हां जी ठीक है ओके ओकाय सर सिर अच्छा मैडम राइट
  نعم ايوه ايوا تمام طيب اوكي اوكيه صح
  ہاں ٹھیک ہے اوکے سر اچھا
  ശരി അതെ ഓക്കെ സാർ സർ
  சரி ஆமா ஆமாம் சார் சர்
  సరి సార్ సా
  да
`);

/** Said from one group to the next, or while looking the rest up. No part
 *  of either group, and no digit that was misheard. */
export const LINKS = phrases(`
  then, and then, next, after that, followed by, go ahead, dash, hyphen, space,
  one minute, one second, one moment,
  फिर, और फिर, उसके बाद, डैश, एक मिनट, एक सेकंड,
  بعدين, ثم, بعد ذلك, شرطة, لحظة, دقيقة وحدة, دقيقة واحدة,
  پھر, اور پھر, اس کے بعد, ایک منٹ,
  പിന്നെ, ഒരു മിനിറ്റ്, அப்புறம், ஒரு நிமிடம்
`);

/** 784 and 971, with which an Emirates ID and a UAE number start. */
export const OPENINGS = phrases(`
  seven eight four, seven eighty four, saat aath chaar, सात आठ चार, सेवन एट फोर,
  سبعة ثمانية اربعة, سات آٹھ چار, سیون ایٹ فور, ഏഴ് എട്ട് നാല്, സെവൻ എയ്റ്റ് ഫോർ, செவன் எய்ட் போர்,
  nine seven one, nine seventy one, nau saat ek, नौ सात एक, नाइन सेवन वन,
  تسعة سبعة واحد, نو سات ایک, نائن سیون ون, ഒമ്പത് ഏഴ് ഒന്ന്, നൈൻ സെവൻ വൺ, நைன் செவன் ஒன்
`);

/** "my number is …": what comes next is one, whatever it starts with. */
export const CUES = words(`
  number contact whatsapp mobile phone cell telephone landline id eid
  नंबर नम्बर व्हाट्सएप व्हाट्सऐप मोबाइल फोन टेलीफोन आईडी
  رقم رقمي رقمه الرقم واتساب الواتساب موبايل الموبايل موبايلي جوال الجوال جوالي
  تلفون التلفون تلفوني هاتف الهاتف هاتفي الهوية هويتي نمبر موبائل فون
  നമ്പർ നംബര് മൊബൈൽ ഫോൺ நம்பர் மொபைல் போன் నంబర్ నమ్బర్ మొబైల్ ఫోన్ ನಂಬರ್ ಫೋನ್
  নম্বর নাম্বার ফোন નંબર ફોન ਨੰਬਰ ਫੋਨ
`);

/** "my salary is …": a figure on its own right after it is an amount. */
export const MONEY = words(`
  salary income emi emis installment installments instalment instalments loan rent limit
  outstanding balance amount fee fees charges payment pay paying paid price cost interest profit
  turnover deposit savings total monthly
  सैलरी सेलरी तनख्वाह वेतन इनकम आमदनी ईएमआई किस्त किश्त लोन किराया रेंट लिमिट आउटस्टैंडिंग बैलेंस
  अमाउंट रकम फीस चार्ज ब्याज प्रॉफिट टोटल पेमेंट
  راتب راتبي راتبك الراتب دخل دخلي الدخل قسط القسط قرض القرض ايجار الايجار رصيد الرصيد
  مبلغ المبلغ رسوم الرسوم سعر السعر
  تنخواہ سیلری آمدنی کرایہ لون رقم بیلنس لمٹ
  ശമ്പളം സാലറി ലോൺ വാടക ലിമിറ്റ് சம்பளம் சேலரி லோன் வாடகை லிமிட்
`);

/** Between such a word and its figure: "my number, it's …". */
export const FILLERS = words(`
  is are was it its s the a my your me on about around approximately nearly almost only just like
  so please
  है हैं था मेरा मेरी आपका आपकी का की के यह ये करीब लगभग सिर्फ बस
  هو هي كان حوالي تقريبا بس
  ہے میرا میری کا کی کے یہ تقریبا صرف
`);

/** "12, 24, 36 or 48 months". */
export const OR = words('or and to या और او و یا اور');

/** "three point seven five": a rate. */
export const POINT = words(
  'point पॉइंट पॉइन्ट पाइंट प्वाइंट दशमलव پوائنٹ بوينت فاصلة പോയിന്റ് பாயிண்ட் పాయింట్'
);

// ---------- Right after a number, these make it an amount ----------

/** In a phone number they are its digits: "three hundred" is 3 0 0. */
export const HUNDRED = words(`
  hundred सौ हंड्रेड हन्ड्रेड مية مئة مائة سو ہنڈرڈ ہنڈریڈ നൂറ് ഹൺഡ്രഡ് ഹണ്ട്രഡ് நூறு ஹண்ட்ரட்
`);
/** Arabic has a word of its own for each of 200 to 900. */
export const HUNDREDS = words(`
  ميتين مئتين مائتين ثلاثمية ثلاثمائة تلتمية اربعمية اربعمائة ربعمية خمسمية خمسمائة ستمية ستمائة
  سبعمية سبعمائة ثمانمية ثمانمائة ثمنمية تمنمية تسعمية تسعمائة
`);
export const THOUSAND = words(`
  thousand हजार थाउजेंड थाउजंड थाउसंड الف الفين الاف ہزار تھاؤزنڈ ആയിരം തൗസൻഡ് ஆயிரம் தவுசண்ட்
`);

export const SCALES = words(`
  lakh lakhs lac crore million billion percent
  लाख करोड़ अरब मिलियन परसेंट प्रतिशत
  مليون مليار بالمية بالمئة لاکھ کروڑ فیصد
  ലക്ഷം കോടി ശതമാനം லட்சம் இலட்சம் கோடி சதவீதம்
`);

/** Before a figure as well: "AED 15000". */
export const CURRENCIES = words(`
  dirham dirhams aed dhs dh rupees rupee rs inr dollar dollars usd riyal riyals sar euro euros
  दिरहम दिरहाम दिरम रुपये रुपए रुपया
  درهم دراهم روپے ദിർഹം രൂപ திர்ஹாம் ரூபாய்
`);

/** Only after a time of day: "am I right?" follows a phone number too. */
export const CLOCK = words('oclock am pm बजे بجے മണി மணி');

/** These don't end a number under way: "three times five", "two minutes,
 *  sir". */
export const MIDWAY = words(`
  times minute minutes बार मिनट مرة مرات دقيقة دقايق دقائق منٹ മിനിറ്റ് நிமிடம்
`);

export const COUNTED = words(`
  minute minutes hour hours day days week weeks month months year years times th st nd rd
  people employees staff workers clients customers partners companies branches offices shops
  cars vehicles trucks bank banks accounts cards documents
  मिनट घंटे घंटा दिन दिनों हफ्ते महीने महीना महीनों मंथ साल इयर बार लोग
  دقيقة دقايق دقائق ساعة ساعات يوم ايام اسبوع شهر شهور اشهر سنة سنين سنوات
  منٹ گھنٹے دن مہینے سال
  മിനിറ്റ് മണിക്കൂർ ദിവസം മാസം വർഷം
  நிமிடம் நாள் நாட்கள் மாதம் வருடம்
`);
