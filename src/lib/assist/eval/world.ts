/**
 * A tiny in-memory stand-in for the database, just enough for the
 * assistant's read tools to run end to end in an evaluation: tables of
 * plain rows behind a Supabase-shaped query builder, plus the two RPCs
 * the tools call (`search_contacts`, `case_inbox`). It applies the same
 * filters the tools ask for (`eq`, `is`, `in`, order, limit), so a tool
 * that forgot a filter shows up as a wrong answer, not a lucky one.
 *
 * Not covered: `list_missing_documents` and `search_notes` (they go
 * through the case and memory stores), so the eval offers only the six
 * tools the world can serve.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

type Row = Record<string, unknown>;

export interface World {
  contacts: Row[];
  conversations: Row[];
  messages: Row[];
  tasks: Row[];
  kb_entries: Row[];
  /** Rows as `case_inbox` returns them (snake_case). */
  cases: Row[];
}

export const emptyWorld = (): World => ({
  contacts: [],
  conversations: [],
  messages: [],
  tasks: [],
  kb_entries: [],
  cases: [],
});

const TABLES = [
  'contacts',
  'conversations',
  'messages',
  'tasks',
  'kb_entries',
] as const;

function words(q: string): string[] {
  return q
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

export function worldClients(world: World): {
  rls: SupabaseClient;
  admin: SupabaseClient;
} {
  const from = (table: string) => {
    let rows: Row[] = [...(world[table as (typeof TABLES)[number]] ?? [])];
    let max = Infinity;
    const chain: Record<string, unknown> = {};
    const self = () => chain;
    chain.select = self;
    chain.eq = (col: string, v: unknown) => {
      rows = rows.filter((r) => r[col] === v);
      return chain;
    };
    chain.is = (col: string, v: unknown) => {
      rows = rows.filter((r) => (r[col] ?? null) === v);
      return chain;
    };
    chain.in = (col: string, vs: unknown[]) => {
      rows = rows.filter((r) => vs.includes(r[col]));
      return chain;
    };
    chain.textSearch = (_col: string, q: string) => {
      const ws = words(q);
      rows = rows.filter((r) => {
        const hay = JSON.stringify(r).toLowerCase();
        return ws.some((w) => hay.includes(w));
      });
      return chain;
    };
    chain.order = (col: string, o?: { ascending?: boolean }) => {
      const dir = o?.ascending === false ? -1 : 1;
      rows = [...rows].sort((a, b) =>
        String(a[col] ?? '') < String(b[col] ?? '') ? -dir : dir
      );
      return chain;
    };
    chain.limit = (n: number) => {
      max = n;
      return chain;
    };
    const result = () => ({ data: rows.slice(0, max), error: null });
    chain.maybeSingle = async () => ({
      data: rows.slice(0, max)[0] ?? null,
      error: null,
    });
    chain.then = (res: (v: unknown) => unknown) => res(result());
    return chain;
  };

  const rls = {
    from,
    // Close-match search: names containing every typed word, exact first.
    rpc: async (fn: string, args: Record<string, unknown>) => {
      if (fn !== 'search_contacts')
        return { data: null, error: { code: 'PGRST202' } };
      const ws = words(String(args.p_term ?? ''));
      const hits = world.contacts
        .filter((c) => {
          const name = String(c.name ?? '').toLowerCase();
          return ws.length > 0 && ws.every((w) => name.includes(w));
        })
        .map((c) => ({ contact_id: c.id, score: 1, exact: true }));
      return { data: hits, error: null };
    },
  } as unknown as SupabaseClient;

  const admin = {
    rpc: async (fn: string) =>
      fn === 'case_inbox'
        ? { data: world.cases, error: null }
        : { data: null, error: { code: '42883' } },
  } as unknown as SupabaseClient;

  return { rls, admin };
}
