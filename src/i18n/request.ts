import { cookies } from 'next/headers';
import { getRequestConfig } from 'next-intl/server';

import { DEFAULT_TIME_ZONE } from '@/lib/pbx/call-status';

import { LOCALE_COOKIE, resolveLocale } from './locales';

/**
 * The person's language (cookie), else the workspace default
 * (NEXT_PUBLIC_APP_LOCALE), else English: see ./locales.ts.
 */
export default getRequestConfig(async () => {
  const store = await cookies();
  let locale = resolveLocale(store.get(LOCALE_COOKIE)?.value);

  let messages;
  try {
    messages = (await import(`../../messages/${locale}.json`)).default;
  } catch {
    // A supported locale whose catalogue is missing from this build:
    // render English rather than fail every page.
    messages = (await import(`../../messages/en.json`)).default;
    locale = 'en';
  }

  return {
    locale,
    messages,
    // The zone next-intl writes times in (`format.dateTime`, and
    // `{due, time, short}` in a message). Left out, it is the SERVER's:
    // UTC in production, so those times read four hours early.
    timeZone: DEFAULT_TIME_ZONE,
  };
});
