/**
 * The `whatsapp_config` row a webhook secret belongs to (Whapi's
 * `?secret=`, Meta's `hub.verify_token`), through a per-process
 * SecretIndex so an anonymous flood of wrong secrets cannot make every
 * request read and decrypt every row (secret-index.ts says how).
 *
 * A hit re-reads that one row by id and compares the secret again in
 * constant time: what the route gets is always the row as it is now.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { decrypt } from '@/lib/whatsapp/encryption';
import { secretsMatch } from '@/lib/whatsapp/whapi-webhook-auth';
import { SecretIndex } from './secret-index';

type Provider = 'whapi' | 'meta';
type KeyRow = { id: string; verify_token: string | null };

// One per process, on globalThis: Next.js may bundle this module once per
// route, and a save on one route must reach the index of another.
const GLOBAL_KEY = '__wacrmWebhookSecretIndexes';

function indexes(): Map<Provider, SecretIndex<KeyRow>> {
  const g = globalThis as unknown as Record<
    string,
    Map<Provider, SecretIndex<KeyRow>> | undefined
  >;
  return (g[GLOBAL_KEY] ??= new Map());
}

/**
 * A number of this provider was saved: its secret may be new. `saved`
 * names the row and its secret, which then counts at once; without it the
 * next unknown secret reads afresh. Neither forgets any other row: any
 * workspace's admin can cause a save, so it must cost nobody else theirs.
 */
export function webhookSecretsChanged(
  provider: Provider,
  saved?: { id: string; secret: string }
): void {
  const index = indexes().get(provider);
  if (saved) index?.put(saved.id, saved.secret);
  else index?.invalidate();
}

/**
 * The read is over EVERY workspace's rows, and a workspace admin can write
 * rows of their own through PostgREST: pages, not one answer of any size
 * (which also outlives a PostgREST row cap), and never a row whose token
 * is not of a size our own encryption produces. Past MAX_PAGES the read
 * has failed (the rest is unread, so "unknown" would be a guess); what it
 * got through still counts. The lasting fix is a hash column (S02-04-1).
 */
const PAGE = 200;
const MAX_PAGES = 100;
/** Hex parts joined by colons, at most 1,020 characters. */
const STORED_TOKEN = '^([0-9a-f:]{1,255}){1,4}$';

function indexFor(provider: Provider, db: () => SupabaseClient) {
  let idx = indexes().get(provider);
  if (!idx) {
    idx = new SecretIndex<KeyRow>({
      loadAll: async (onPage, signal) => {
        const all: KeyRow[] = [];
        let after: string | null = null;
        for (let page = 0; page < MAX_PAGES; page++) {
          let query = db()
            .from('whatsapp_config')
            .select('id, verify_token')
            .eq('provider', provider)
            .filter('verify_token', 'match', STORED_TOKEN);
          if (after !== null) query = query.gt('id', after);
          const { data, error } = await query
            .order('id')
            .limit(PAGE)
            .abortSignal(signal);
          if (error || !data) {
            console.error(
              `[webhook-secret] could not load ${provider} configs:`,
              error?.code ?? 'no answer'
            );
            return null;
          }
          const rows = data as KeyRow[];
          // An empty page ends it, not a short one: PostgREST may cap a
          // page below PAGE.
          if (rows.length === 0) return all;
          all.push(...rows);
          onPage(rows);
          after = rows[rows.length - 1].id;
        }
        console.error(
          `[webhook-secret] more than ${PAGE * MAX_PAGES} ${provider} configs`
        );
        return null;
      },
      idOf: (r) => r.id,
      // A row encrypted under a rotated ENCRYPTION_KEY throws and is
      // skipped, as before.
      secretOf: (r) => (r.verify_token ? decrypt(r.verify_token) : null),
    });
    indexes().set(provider, idx);
  }
  return idx;
}

/** Tests: start each case from an empty index. */
export function resetWebhookSecretIndexes(): void {
  indexes().clear();
}

/** The whole row whose secret this is, or null; `failed` when the
 *  configs could not be read at all (the route answers 503). */
export async function findConfigBySecret(
  provider: Provider,
  secret: string,
  db: () => SupabaseClient
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<{ failed: boolean; row: any | null }> {
  const hit = await indexFor(provider, db).find(secret);
  if (hit.failed) return { failed: true, row: null };
  if (!hit.id) return { failed: false, row: null };
  const { data, error } = await db()
    .from('whatsapp_config')
    .select('*')
    .eq('id', hit.id)
    .eq('provider', provider)
    .maybeSingle();
  if (error) {
    console.error(
      `[webhook-secret] could not load the ${provider} config:`,
      error
    );
    return { failed: true, row: null };
  }
  if (!data?.verify_token) return { failed: false, row: null };
  try {
    return secretsMatch(secret, decrypt(data.verify_token))
      ? { failed: false, row: data }
      : { failed: false, row: null };
  } catch {
    return { failed: false, row: null };
  }
}
