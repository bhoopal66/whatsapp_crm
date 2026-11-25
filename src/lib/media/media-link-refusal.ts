import { publicSupabaseUrl, serverSupabaseUrl } from '@/lib/supabase/urls';

import { ownMediaUrlProblem } from './own-object';

/**
 * Why a link a client gave may not be stored or sent although it is a
 * valid URL, or null: worded to follow the field's name. Used wherever a
 * media link is accepted.
 */
export function mediaLinkRefusal(
  link: string,
  accountId: string | null | undefined,
  publicStorageBase: string | undefined = publicSupabaseUrl()
): string | null {
  switch (
    ownMediaUrlProblem(link.trim(), accountId, [
      publicStorageBase,
      serverSupabaseUrl(),
    ])
  ) {
    case 'signed':
      return 'must not be a temporary (signed) link to a stored file';
    case 'foreign':
      return "must not be another workspace's file";
    default:
      return null;
  }
}
