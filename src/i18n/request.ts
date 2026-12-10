import { getRequestConfig } from 'next-intl/server';
import { mergeMessages } from './merge';

export default getRequestConfig(async () => {
  // Read the locale from the environment, defaulting to 'en'
  const locale = process.env.NEXT_PUBLIC_APP_LOCALE || 'en';

  const en = (await import(`../../messages/en.json`)).default;
  let messages = en;
  if (locale !== 'en') {
    try {
      const own = (await import(`../../messages/${locale}.json`)).default;
      // A locale file may hold only some namespaces (hi, ar and zh carry
      // just the Assistant panel): English fills every key it lacks.
      messages = mergeMessages(en, own);
    } catch {
      // No dictionary for this locale yet: English.
    }
  }

  return {
    locale,
    messages,
  };
});
