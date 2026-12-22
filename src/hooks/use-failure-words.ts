'use client';

import { useCallback } from 'react';
import { useTranslations } from 'next-intl';

import { formatPhoneDisplay } from '@/lib/contacts/phone-format';
import { failureWords } from '@/lib/http/failure';

/**
 * The words for a request that failed, in the person's language: what the
 * route answered (pass a `RequestError`), or a plain sentence when no
 * answer of ours came. For a `catch` too: it takes whatever was thrown,
 * and `otherwise` stands for anything that says nothing of its own.
 */
export function useFailureWords(): (
  failure: unknown,
  otherwise?: string
) => string {
  const t = useTranslations('Common.failure');
  return useCallback(
    (failure: unknown, otherwise?: string) =>
      failureWords(
        t,
        failure,
        (phone) =>
          formatPhoneDisplay(phone.startsWith('+') ? phone : `+${phone}`),
        otherwise
      ),
    [t]
  );
}
