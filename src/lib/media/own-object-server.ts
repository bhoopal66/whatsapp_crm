/**
 * Server side of `own-object.ts`: reading one of our objects with the
 * service role. It works whether the bucket is public or private, and
 * always on the INTERNAL Supabase origin, never on the host a row names.
 *
 * Server only (the service-role key). The caller has checked that the
 * object's `accountId` is one it may read.
 */
import { serverSupabaseUrl } from '@/lib/supabase/urls';

import { encodedObjectPath, type OwnObjectRef } from './own-object';

export interface OwnObjectFetchInit {
  method?: 'GET' | 'HEAD';
  /** Range, If-None-Match, …: only what the caller chose to pass on. */
  headers?: Record<string, string>;
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

/** Storage's answer, body unread. Redirects are not followed. */
export function fetchOwnObject(
  ref: OwnObjectRef,
  init: OwnObjectFetchInit = {}
): Promise<Response> {
  const base = serverSupabaseUrl().replace(/(?<!\/)\/+$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw new Error('SUPABASE_SERVICE_ROLE_KEY is not set');
  return (init.fetch ?? fetch)(
    `${base}/storage/v1/object/authenticated/${encodedObjectPath(ref)}`,
    {
      method: init.method ?? 'GET',
      headers: {
        ...init.headers,
        // fetch would undo a compressed body and leave its length wrong.
        'Accept-Encoding': 'identity',
        apikey: key,
        Authorization: `Bearer ${key}`,
      },
      redirect: 'manual',
      cache: 'no-store',
      signal: init.signal,
    }
  );
}
